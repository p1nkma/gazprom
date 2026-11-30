from collections.abc import Iterable
from uuid import UUID

from pydantic import BaseModel, JsonValue

from .contracts import (
    AuditReport,
    Contract,
    Edge,
    Evidence,
    Finding,
    Node,
    Scene,
    Version,
)
from .errors import ApiError
from .svg import observe_svg
from .workspace_store import WorkspaceStore, require


class FieldDelta(BaseModel):
    field: str
    before: JsonValue
    after: JsonValue


class ItemDelta(BaseModel):
    id: str
    fields: list[FieldDelta]


class SceneChanges(BaseModel):
    added: list[str]
    removed: list[str]
    changed: list[ItemDelta]


class FindingDelta(BaseModel):
    id: str
    occurrence: int
    before: Finding | None
    after: Finding | None


class AuditComparison(BaseModel):
    before_report_id: UUID
    after_report_id: UUID
    changes: list[FindingDelta]


class VersionComparison(Contract):
    base_version_id: UUID
    target_version_id: UUID
    source_changed: bool
    frame: list[FieldDelta]
    objects: SceneChanges
    links: SceneChanges
    audit: AuditComparison | None


def fields(before: dict[str, JsonValue], after: dict[str, JsonValue]) -> list[FieldDelta]:
    return [
        FieldDelta(field=key, before=before[key], after=after[key])
        for key in before
        if before[key] != after[key]
    ]


def scene_changes(before: list[Node] | list[Edge], after: list[Node] | list[Edge]) -> SceneChanges:
    old = {
        item.id: item.model_dump(mode="json", by_alias=True, exclude={"evidence"})
        for item in before
    }
    new = {
        item.id: item.model_dump(mode="json", by_alias=True, exclude={"evidence"})
        for item in after
    }
    changed = []
    for identifier in sorted(old.keys() & new.keys()):
        if differences := fields(old[identifier], new[identifier]):
            changed.append(ItemDelta(id=identifier, fields=differences))
    return SceneChanges(
        added=sorted(new.keys() - old.keys()),
        removed=sorted(old.keys() - new.keys()),
        changed=changed,
    )


def navigation_bounds(evidence: Evidence | None) -> list[float] | None:
    return list(evidence.bbox) if evidence and evidence.bbox is not None else None


def frame_fields(scene: Scene) -> dict[str, JsonValue]:
    return {
        "viewport": list(scene.viewport),
        "frame_complete": scene.scope.frame_complete,
        "navigation_main": navigation_bounds(scene.navigation_main),
    }


def findings_by_occurrence(findings: Iterable[Finding]) -> dict[tuple[str, int], Finding]:
    counts: dict[str, int] = {}
    result = {}
    for finding in findings:
        occurrence = counts.get(finding.id, 0) + 1
        counts[finding.id] = occurrence
        result[finding.id, occurrence] = finding
    return result


def compare_audits(before: AuditReport, after: AuditReport) -> AuditComparison:
    context = {"profile_id", "catalog_version", "ruleset_version", "intent_id", "intent_revision"}
    if before.model_dump(include=context) != after.model_dump(include=context):
        raise ApiError(
            409, "comparison_context_mismatch",
            "Для сравнения нужны отчёты с одинаковыми настройками проверки",
        )
    old = findings_by_occurrence(before.findings)
    new = findings_by_occurrence(after.findings)
    ignore = {"evidence": True, "explanation": True, "source_ref": {"href"}}
    return AuditComparison(
        before_report_id=before.id,
        after_report_id=after.id,
        changes=[
            FindingDelta(id=key[0], occurrence=key[1], before=old.get(key), after=new.get(key))
            for key in sorted(old.keys() | new.keys())
            if (
                key not in old or key not in new
                or old[key].model_dump(exclude=ignore) != new[key].model_dump(exclude=ignore)
            )
        ],
    )


def compare_versions(
    store: WorkspaceStore,
    base_id: UUID,
    target_id: UUID,
    before_report_id: UUID | None,
    after_report_id: UUID | None,
) -> VersionComparison:
    if (before_report_id is None) != (after_report_id is None):
        raise ApiError(400, "invalid_report_pair", "Для сравнения аудита передайте два отчёта")
    with store.connect() as db:
        base = require(db, "versions", base_id, Version)
        target = require(db, "versions", target_id, Version)
        if base.document_id != target.document_id:
            raise ApiError(
                409, "comparison_document_mismatch",
                "Версии должны принадлежать одной мнемосхеме",
            )
        audit = None
        if before_report_id is not None and after_report_id is not None:
            before_report = require(db, "reports", before_report_id, AuditReport)
            after_report = require(db, "reports", after_report_id, AuditReport)
            if (before_report.version_id, after_report.version_id) != (base_id, target_id):
                raise ApiError(
                    409, "comparison_report_mismatch",
                    "Отчёты должны соответствовать выбранным версиям",
                )
            audit = compare_audits(before_report, after_report)

    if any(version.source_artifact.media_type != "image/svg+xml" for version in (base, target)):
        raise ApiError(400, "unsupported_comparison", "Сравнение доступно для версий SVG")
    try:
        before_scene = observe_svg(store.source(base), base.source_artifact.id)
        after_scene = before_scene if base.id == target.id else observe_svg(
            store.source(target), target.source_artifact.id
        )
    except FileNotFoundError as error:
        raise ApiError(404, "artifact_missing", "Сохранённый файл недоступен") from error
    return VersionComparison(
        base_version_id=base_id,
        target_version_id=target_id,
        source_changed=base.source_artifact.sha256 != target.source_artifact.sha256,
        frame=fields(frame_fields(before_scene), frame_fields(after_scene)),
        objects=scene_changes(before_scene.nodes, after_scene.nodes),
        links=scene_changes(before_scene.edges, after_scene.edges),
        audit=audit,
    )
