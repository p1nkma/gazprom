import json
import shutil
import sqlite3
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal, TypeVar
from uuid import UUID, uuid4

from pydantic import BaseModel

from .contracts import Artifact, AuditReport, Intent, MaterialType, Scene, Version
from .errors import ApiError, ArtifactMissing
from .profile import CATALOG_VERSION
from .store import SCENE_NAME, SVG_NAME, Store, digest
from .workspace_contracts import (
    Chat,
    Document,
    IntentRef,
    Job,
    JobInput,
    Message,
    Project,
    Ref,
)

DB = sqlite3.Connection
Model = TypeVar("Model", bound=BaseModel)
Table = Literal[
    "projects", "chats", "documents", "versions", "reports", "jobs", "patches"
]
MEDIA_FILES = {
    "image/svg+xml": SVG_NAME,
    "image/png": "source.png",
    "image/jpeg": "source.jpeg",
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chats(
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents(
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS versions(
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id),
    data TEXT NOT NULL, fields TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reports(
    id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES versions(id), data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS real_png_uploads(
    version_id TEXT PRIMARY KEY REFERENCES versions(id)
);
CREATE TABLE IF NOT EXISTS upload_notes(
    version_id TEXT PRIMARY KEY REFERENCES versions(id), text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages(
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs(
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id),
    status TEXT NOT NULL, data TEXT NOT NULL, inputs TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS intents(
    id TEXT NOT NULL, revision INTEGER NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
    data TEXT NOT NULL, PRIMARY KEY(id, revision)
);
CREATE TABLE IF NOT EXISTS patches(
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id), data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_replays(
    scope TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL,
    PRIMARY KEY(scope, key)
);
CREATE TABLE IF NOT EXISTS custom_components(
    id TEXT PRIMARY KEY, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ws_chats_project ON chats(project_id);
CREATE INDEX IF NOT EXISTS ws_documents_project ON documents(project_id);
CREATE INDEX IF NOT EXISTS ws_versions_document ON versions(document_id);
CREATE INDEX IF NOT EXISTS ws_messages_chat ON messages(chat_id);
CREATE INDEX IF NOT EXISTS ws_reports_version ON reports(version_id);
CREATE INDEX IF NOT EXISTS ws_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS ws_jobs_chat ON jobs(chat_id);
"""


def now() -> datetime:
    return datetime.now(UTC)


def encode(model: BaseModel) -> str:
    return model.model_dump_json(by_alias=True)


def fetch(db: DB, table: Table, id: UUID, model: type[Model]) -> Model | None:
    row = db.execute(f"SELECT data FROM {table} WHERE id = ?", (str(id),)).fetchone()
    return model.model_validate_json(row[0]) if row else None


def require(db: DB, table: Table, id: UUID, model: type[Model]) -> Model:
    value = fetch(db, table, id, model)
    if value is None:
        raise ApiError(404, "not_found", "Запрошенный ресурс не найден")
    return value


def list_records(db: DB, query: str, args: tuple, model: type[Model]) -> list[Model]:
    return [model.model_validate_json(row[0]) for row in db.execute(query, args)]


def replay(
    db: DB, scope: str, key: str, fingerprint: str, model: type[Model]
) -> Model | None:
    row = db.execute(
        "SELECT fingerprint, response FROM workspace_replays WHERE scope = ? AND key = ?",
        (scope, key),
    ).fetchone()
    if row:
        if row[0] != fingerprint:
            raise ApiError(
                409, "idempotency_conflict", "Ключ уже занят другим запросом"
            )
        return model.model_validate_json(row[1])
    return None


def idempotent(
    db: DB,
    scope: str,
    key: str,
    fingerprint: str,
    model: type[Model],
    action: Callable[[], Model],
) -> Model:
    if cached := replay(db, scope, key, fingerprint, model):
        return cached
    result = action()
    db.execute(
        "INSERT INTO workspace_replays VALUES (?, ?, ?, ?)",
        (scope, key, fingerprint, encode(result)),
    )
    return result


def append_message(
    db: DB, chat: Chat, role: Literal["user", "assistant"], text: str, refs: list[Ref]
) -> Message:
    at = now()
    message = Message(
        id=uuid4(), chat_id=chat.id, role=role, text=text, refs=refs, created_at=at
    )
    db.execute(
        "INSERT INTO messages VALUES (?, ?, ?)",
        (str(message.id), str(chat.id), encode(message)),
    )
    db.execute(
        "UPDATE chats SET data = ? WHERE id = ?",
        (encode(chat.model_copy(update={"updated_at": at})), str(chat.id)),
    )
    touch_project(db, chat.project_id, at)
    return message


def touch_project(db: DB, project_id: UUID, at: datetime) -> None:
    project = require(db, "projects", project_id, Project)
    db.execute(
        "UPDATE projects SET data = ? WHERE id = ?",
        (encode(project.model_copy(update={"updated_at": at})), str(project_id)),
    )


def store_job(db: DB, job: Job, inputs: JobInput) -> None:
    db.execute(
        "INSERT INTO jobs VALUES (?, ?, ?, ?, ?)",
        (str(job.id), str(job.chat_id), job.status, encode(job), encode(inputs)),
    )


def transition(db: DB, job: Job, **updates) -> Job:
    current = job.model_copy(update={**updates, "updated_at": now()})
    db.execute(
        "UPDATE jobs SET status = ?, data = ? WHERE id = ?",
        (current.status, encode(current), str(job.id)),
    )
    return current


def load_job_inputs(db: DB, job: Job) -> JobInput:
    row = db.execute("SELECT inputs FROM jobs WHERE id = ?", (str(job.id),)).fetchone()
    return JobInput.model_validate_json(row[0])


def save_intent(db: DB, project_id: UUID, intent: Intent) -> IntentRef:
    db.execute(
        "INSERT INTO intents VALUES (?, ?, ?, ?)",
        (str(intent.id), intent.revision, str(project_id), encode(intent)),
    )
    return IntentRef(id=intent.id, revision=intent.revision)


def get_intent(db: DB, ref: IntentRef, project_id: UUID | None = None) -> Intent:
    row = db.execute(
        "SELECT project_id, data FROM intents WHERE id = ? AND revision = ?",
        (str(ref.id), ref.revision),
    ).fetchone()
    if row is None or (project_id is not None and row[0] != str(project_id)):
        raise ApiError(
            404, "intent_revision_not_found", "Редакция задания недоступна в проекте"
        )
    return Intent.model_validate_json(row[1])


def is_real_png(db: DB, version_id: UUID) -> bool:
    row = db.execute(
        "SELECT 1 FROM real_png_uploads WHERE version_id = ?", (str(version_id),)
    ).fetchone()
    return row is not None


def save_report(db: DB, report: AuditReport) -> None:
    db.execute(
        "INSERT INTO reports VALUES (?, ?, ?)",
        (str(report.id), str(report.version_id), encode(report)),
    )


class WorkspaceStore:
    def __init__(self, legacy: Store):
        self.legacy = legacy
        self.artifacts = legacy.artifacts
        with self.connect() as db:
            db.executescript(SCHEMA)

    @contextmanager
    def connect(self) -> Iterator[DB]:
        with closing(sqlite3.connect(self.legacy.database)) as db:
            db.execute("PRAGMA foreign_keys = ON")
            yield db

    @contextmanager
    def write(self) -> Iterator[tuple[DB, list[Path]]]:
        published: list[Path] = []
        try:
            with self.connect() as db, db:
                db.execute("BEGIN IMMEDIATE")
                yield db, published
        except BaseException:
            for path in published:
                shutil.rmtree(path, ignore_errors=True)
            raise

    def current(self, id: UUID) -> Version | None:
        with self.connect() as db:
            version = fetch(db, "versions", id, Version)
            if version and version.source_artifact.media_type == "image/png":
                return version.model_copy(
                    update={"source_is_synthetic": not is_real_png(db, id)}
                )
            return version

    def report(self, id: UUID) -> AuditReport | None:
        with self.connect() as db:
            return fetch(db, "reports", id, AuditReport)

    def intent(self, id: UUID, revision: int | None) -> Intent | None:
        with self.connect() as db:
            if revision is None:
                row = db.execute(
                    "SELECT data FROM intents WHERE id = ? ORDER BY revision DESC LIMIT 1",
                    (str(id),),
                ).fetchone()
            else:
                row = db.execute(
                    "SELECT data FROM intents WHERE id = ? AND revision = ?",
                    (str(id), revision),
                ).fetchone()
        return Intent.model_validate_json(row[0]) if row else None

    def source_path(self, version: Version) -> Path:
        return (
            self.artifacts
            / str(version.id)
            / MEDIA_FILES[version.source_artifact.media_type]
        )

    def scene_path(self, version: Version) -> Path:
        return self.artifacts / str(version.id) / SCENE_NAME

    def source(self, version: Version) -> bytes:
        return self.read_artifact(self.source_path(version), version.source_artifact.sha256)

    def scene(self, version: Version) -> Scene:
        return Scene.model_validate_json(
            self.read_artifact(self.scene_path(version), version.scene_artifact.sha256)
        )

    @staticmethod
    def read_artifact(path: Path, expected_sha256: str) -> bytes:
        try:
            data = path.read_bytes()
        except FileNotFoundError as error:
            raise ArtifactMissing() from error
        if digest(data) != expected_sha256:
            raise ApiError(
                409, "artifact_mismatch", "Байты файла отличаются от сохранённой версии"
            )
        return data

    @contextmanager
    def stage(self, source: bytes, media: MaterialType) -> Iterator[tuple[Path, bytes]]:
        with TemporaryDirectory(dir=self.artifacts, prefix=".pending-") as temp:
            path = Path(temp)
            entry = path / MEDIA_FILES[media]
            entry.write_bytes(source)
            yield path, entry.read_bytes()

    def version_record(
        self,
        *,
        id: UUID,
        document_id: UUID,
        parent_id: UUID | None,
        origin: str,
        artifact_id: UUID,
        source: bytes,
        media: MaterialType,
        scene: Scene,
        report_id: UUID | None = None,
        source_is_synthetic: bool = True,
    ) -> tuple[Version, bytes]:
        base = f"/api/v1/versions/{id}"
        serialized = encode(scene).encode()
        source_extension = {
            "image/svg+xml": "svg",
            "image/png": "png",
            "image/jpeg": "jpeg",
        }[media]
        version = Version(
            id=id,
            document_id=document_id,
            parent_id=parent_id,
            origin=origin,
            source_is_synthetic=source_is_synthetic,
            catalog_version=CATALOG_VERSION,
            source_artifact=Artifact(
                id=artifact_id,
                media_type=media,
                href=f"{base}/exports/{source_extension}",
                sha256=digest(source),
            ),
            scene_artifact=Artifact(
                id=uuid4(),
                media_type="application/json",
                href=f"{base}/exports/json",
                sha256=digest(serialized),
            ),
            report_id=report_id,
            created_at=now(),
        )
        return version, serialized

    def publish(
        self,
        db: DB,
        published: list[Path],
        staging: Path,
        version: Version,
        scene: bytes,
        *,
        project_id: UUID,
        name: str | None,
        fields: list[tuple[str, str]] | None = None,
        advance_current: bool = True,
    ) -> Document:
        document_id = str(version.document_id)
        if version.parent_id is None:
            if name is None:
                raise ValueError("A new document needs a name")
            document = Document(
                id=version.document_id,
                project_id=project_id,
                name=name,
                current_version_id=version.id,
            )
            db.execute(
                "INSERT INTO documents VALUES (?, ?, ?)",
                (document_id, str(project_id), encode(document)),
            )
        else:
            document = require(db, "documents", version.document_id, Document)
            assert document.project_id == project_id
            if advance_current:
                if document.current_version_id != version.parent_id:
                    raise ApiError(
                        409,
                        "version_conflict",
                        "У документа уже есть другая текущая версия",
                    )
                document = document.model_copy(update={"current_version_id": version.id})
                db.execute(
                    "UPDATE documents SET data = ? WHERE id = ?",
                    (encode(document), document_id),
                )
            else:
                parent = require(db, "versions", version.parent_id, Version)
                if parent.document_id != version.document_id:
                    raise ApiError(
                        404, "not_found", "Версия не принадлежит этому документу"
                    )
        (staging / SCENE_NAME).write_bytes(scene)
        path = self.artifacts / str(version.id)
        staging.rename(path)
        published.append(path)
        db.execute(
            "INSERT INTO versions VALUES (?, ?, ?, ?)",
            (str(version.id), document_id, encode(version), json.dumps(fields or [])),
        )
        touch_project(db, project_id, version.created_at)
        return document

    def chronological_fields(
        self, db: DB, current: Version, ancestor: UUID
    ) -> set[tuple[str, str]]:
        modified = set()
        while current.id != ancestor:
            row = db.execute(
                "SELECT fields FROM versions WHERE id = ?", (str(current.id),)
            ).fetchone()
            modified.update(map(tuple, json.loads(row[0])))
            if current.parent_id is None:
                raise ApiError(
                    409, "version_conflict", "Базовая версия не в истории документа"
                )
            current = require(db, "versions", current.parent_id, Version)
        return modified

    def claim_job(self) -> tuple[Job, JobInput] | None:
        with self.write() as (db, _):
            row = db.execute(
                "SELECT data, inputs FROM jobs WHERE status = 'queued' ORDER BY rowid LIMIT 1"
            ).fetchone()
            if row is None:
                return None
            job = Job.model_validate_json(row[0])
            job = transition(
                db,
                job,
                status="running",
                stage="interpreting" if job.kind == "generate" else "auditing",
            )
            return job, JobInput.model_validate_json(row[1])
