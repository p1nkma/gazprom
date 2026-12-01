from typing import Annotated, Literal
from uuid import UUID, uuid4

from pydantic import Field

from .contracts import AuditReport, Contract, Version
from .edits import (
    Change,
    Operation,
    apply_changes,
    apply_operations,
    propose_operations,
)
from .errors import ApiError
from .workspace_commands import observe
from .workspace_contracts import Document, PatchCommand
from .workspace_store import DB, WorkspaceStore, encode, fetch, idempotent, require


class ManualInput(Contract):
    expected_version_id: UUID
    operations: Annotated[list[Change], Field(min_length=1, max_length=20)]


class Patch(Contract):
    id: UUID
    document_id: UUID
    base_version_id: UUID
    finding_ids: list[str]
    operations: list[Operation]
    status: Literal["proposed", "stale", "applied", "undone", "rejected"] = "proposed"
    applied_version_id: UUID | None = None
    applied_operation_ids: list[UUID] = Field(default_factory=list)


def save_proposal(
    db: DB, version: Version, source: bytes, report: AuditReport
) -> Patch | None:
    operations, finding_ids = propose_operations(source, report)
    if not operations:
        return None
    patch = Patch(
        id=uuid4(),
        document_id=version.document_id,
        base_version_id=version.id,
        finding_ids=finding_ids,
        operations=operations,
    )
    db.execute(
        "INSERT INTO patches VALUES (?, ?, ?)",
        (str(patch.id), str(patch.document_id), encode(patch)),
    )
    return patch


def operations_for(
    patch: Patch, ids: list[UUID] | None, *, reverse: bool = False
) -> list[Operation]:
    allowed = (
        set(patch.applied_operation_ids)
        if reverse
        else {op.id for op in patch.operations}
    )
    selected = allowed if ids is None else set(ids)
    if (
        not selected
        or not selected.issubset(allowed)
        or (ids is not None and len(ids) != len(selected))
    ):
        raise ApiError(
            400, "invalid_operations", "Выберите уникальные доступные операции"
        )
    return [op for op in patch.operations if op.id in selected]


class WorkspaceEditing:
    def __init__(self, store: WorkspaceStore):
        self.store = store

    def patch(self, id: UUID) -> Patch:
        with self.store.connect() as db:
            result = require(db, "patches", id, Patch)
            document = require(db, "documents", result.document_id, Document)
            base = (
                fetch(db, "versions", result.base_version_id, Version)
                if result.status == "proposed"
                else None
            )
        if (
            result.status == "proposed"
            and result.base_version_id != document.current_version_id
            and not (
                base is not None
                and base.origin == "snapshot"
                and base.parent_id == document.current_version_id
            )
        ):
            return result.model_copy(update={"status": "stale"})
        return result

    def manual(self, id: UUID, body: ManualInput, key: str) -> Version:
        with self.store.write() as (db, published):
            document = require(db, "documents", id, Document)

            def edit():
                original = self.current(db, document, body.expected_version_id)
                source = self.store.source(original)
                updated, ops = apply_changes(
                    source, body.operations, original.source_artifact.id
                )
                return self.publish(
                    db, published, document, original, updated, ops, "manual"
                )

            return idempotent(
                db,
                f"{document.project_id}:manual:{id}",
                key,
                encode(body),
                Version,
                edit,
            )

    def command(
        self, id: UUID, body: PatchCommand, key: str, *, reverse: bool = False
    ) -> Version:
        with self.store.write() as (db, published):
            patch = require(db, "patches", id, Patch)
            document = require(db, "documents", patch.document_id, Document)

            def change():
                original = self.current(db, document, body.expected_version_id)
                ops = operations_for(patch, body.operation_ids, reverse=reverse)
                base_version = require(db, "versions", patch.base_version_id, Version)
                if reverse:
                    self.undo_preconditions(db, patch, original, ops)
                    source_version = original
                else:
                    matches_snapshot = (
                        base_version.origin == "snapshot"
                        and base_version.parent_id == original.id
                    )
                    if patch.status != "proposed" or (
                        original.id != patch.base_version_id and not matches_snapshot
                    ):
                        raise ApiError(
                            409,
                            "stale_patch",
                            "Предложение относится к предыдущей версии",
                        )
                    source_version = base_version if matches_snapshot else original
                source = self.store.source(source_version)
                updated = apply_operations(
                    source, ops, source_version.source_artifact.id, reverse=reverse
                )
                direction = "undo" if reverse else "patch"
                version = self.publish(
                    db, published, document, original, updated, ops, direction
                )
                updated_patch = self.update_patch(patch, version, ops, reverse)
                db.execute(
                    "UPDATE patches SET data = ? WHERE id = ?",
                    (encode(updated_patch), str(id)),
                )
                return version

            action = "undo" if reverse else "apply"
            return idempotent(
                db,
                f"{document.project_id}:patch:{id}:{action}",
                key,
                encode(body),
                Version,
                change,
            )

    def preview(self, id: UUID, selected: list[UUID] | None = None) -> bytes:
        with self.store.connect() as db:
            patch = require(db, "patches", id, Patch)
            version = require(db, "versions", patch.base_version_id, Version)
        return apply_operations(
            self.store.source(version),
            operations_for(patch, selected),
            version.source_artifact.id,
        )

    def reject(self, id: UUID, key: str) -> Patch:
        with self.store.write() as (db, _):
            patch = require(db, "patches", id, Patch)

            def reject_proposal() -> Patch:
                if patch.status not in {"proposed", "rejected"}:
                    raise ApiError(409, "patch_not_proposed", "Предложение уже обработано")
                rejected = patch.model_copy(update={"status": "rejected"})
                db.execute("UPDATE patches SET data = ? WHERE id = ?", (encode(rejected), str(id)))
                return rejected

            return idempotent(db, f"patch:{id}:reject", key, "", Patch, reject_proposal)

    def current(self, db: DB, document: Document, expected_version_id: UUID) -> Version:
        if document.current_version_id != expected_version_id:
            raise ApiError(
                409,
                "version_conflict",
                "У документа уже другая текущая версия",
                details=[{"current_version_id": str(document.current_version_id)}],
            )
        version = require(db, "versions", expected_version_id, Version)
        if version.source_artifact.media_type != "image/svg+xml":
            raise ApiError(
                400, "uneditable_source", "Правки доступны для поддерживаемых SVG"
            )
        return version

    def undo_preconditions(
        self, db: DB, patch: Patch, current: Version, ops: list[Operation]
    ) -> None:
        if patch.status != "applied" or patch.applied_version_id is None:
            raise ApiError(
                409, "undo_conflict", "В пакете нет применённых операций для отмены"
            )
        later = self.store.chronological_fields(db, current, patch.applied_version_id)
        conflicts = [
            {"target_id": op.target_id, "field": op.field}
            for op in ops
            if (op.target_id, op.field) in later
        ]
        if conflicts:
            raise ApiError(
                409,
                "undo_conflict",
                "Затронутые поля менялись после применения пакета",
                details=conflicts,
            )

    def publish(
        self,
        db: DB,
        published: list,
        document: Document,
        original: Version,
        source: bytes,
        ops: list[Operation],
        origin: Literal["manual", "patch", "undo"],
    ) -> Version:
        artifact_id = uuid4()
        with self.store.stage(source, "image/svg+xml") as (staging, saved):
            scene = observe(saved, "image/svg+xml", artifact_id)
            version, serialized = self.store.version_record(
                id=uuid4(),
                document_id=document.id,
                parent_id=original.id,
                origin=origin,
                artifact_id=artifact_id,
                source=saved,
                media="image/svg+xml",
                scene=scene,
            )
            self.store.publish(
                db,
                published,
                staging,
                version,
                serialized,
                project_id=document.project_id,
                name=None,
                fields=[(op.target_id, op.field) for op in ops],
            )
            return version

    @staticmethod
    def update_patch(
        patch: Patch, version: Version, ops: list[Operation], reverse: bool
    ) -> Patch:
        if not reverse:
            return patch.model_copy(
                update={
                    "status": "applied",
                    "applied_version_id": version.id,
                    "applied_operation_ids": [op.id for op in ops],
                }
            )
        undone = {op.id for op in ops}
        remaining = [
            op_id for op_id in patch.applied_operation_ids if op_id not in undone
        ]
        return patch.model_copy(
            update={
                "status": "applied" if remaining else "undone",
                "applied_operation_ids": remaining,
            }
        )
