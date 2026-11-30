import hashlib
import shutil
import sqlite3
from collections.abc import Callable
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID, uuid4

from .audit import build_report
from .contracts import Artifact, AuditReport, Intent, RunResult, SourceRef, Version
from .errors import ApiError, ArtifactMissing
from .profile import CATALOG_VERSION
from .svg import export_svg, make_scene, observe_svg

SVG_NAME = "source.svg"
SCENE_NAME = "scene.json"
REPORT_NAME = "report.json"


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def replay_run(
    connection: sqlite3.Connection, origin: str, key: str | None, fingerprint: str
) -> RunResult | None:
    if key is None:
        return None
    row = connection.execute(
        "SELECT fingerprint, result FROM runs WHERE origin = ? AND request_key = ?",
        (origin, key),
    ).fetchone()
    if row is None:
        return None
    if row[0] != fingerprint:
        raise ApiError(409, "idempotency_conflict", "Ключ уже занят другим запросом")
    return RunResult.model_validate_json(row[1])


class Store:
    def __init__(self, directory: Path):
        self.artifacts = directory / "artifacts"
        self.artifacts.mkdir(parents=True, exist_ok=True)
        self.database = directory / "case8.sqlite3"
        with closing(sqlite3.connect(self.database)) as connection, connection:
            connection.execute("""
                CREATE TABLE IF NOT EXISTS runs (
                    version_id TEXT PRIMARY KEY,
                    report_id TEXT NOT NULL UNIQUE,
                    intent_id TEXT,
                    origin TEXT NOT NULL,
                    request_key TEXT,
                    fingerprint TEXT,
                    result TEXT NOT NULL,
                    UNIQUE (origin, request_key)
                )
            """)
            connection.execute("""
                CREATE INDEX IF NOT EXISTS generated_intents ON runs (intent_id)
                WHERE origin = 'generated'
            """)

    def persist(
        self,
        origin: str,
        intent: Intent | None,
        svg: bytes | None,
        ratio_source: SourceRef,
        key: str | None,
        fingerprint: str,
    ) -> RunResult:
        with closing(sqlite3.connect(self.database)) as connection:
            if cached := replay_run(connection, origin, key, fingerprint):
                return cached
            with TemporaryDirectory(dir=self.artifacts, prefix=".pending-") as temp:
                staging = Path(temp)
                result = self.prepare(staging, origin, intent, svg, ratio_source)
                published = None
                try:
                    with connection:
                        connection.execute("BEGIN IMMEDIATE")
                        if cached := replay_run(connection, origin, key, fingerprint):
                            return cached
                        destination = self.artifacts / str(result.version.id)
                        staging.rename(destination)
                        published = destination
                        connection.execute(
                            """
                            INSERT INTO runs
                                (version_id, report_id, intent_id, origin, request_key, fingerprint, result)
                            VALUES (?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                str(result.version.id),
                                str(result.report.id),
                                str(intent.id) if intent else None,
                                origin,
                                key,
                                fingerprint,
                                result.model_dump_json(by_alias=True),
                            ),
                        )
                except BaseException:
                    if published is not None:
                        shutil.rmtree(published, ignore_errors=True)
                    raise
                return result

    def prepare(
        self,
        path: Path,
        origin: str,
        intent: Intent | None,
        svg: bytes | None,
        ratio_source: SourceRef,
    ) -> RunResult:
        version_id, svg_id = uuid4(), uuid4()
        prefix = f"/api/v1/versions/{version_id}/exports"
        planned = None
        if svg is None:
            if intent is None:
                raise ValueError("Генерация требует Intent")
            planned = make_scene(intent, svg_id)
            svg = export_svg(planned)
        stored_svg = path / SVG_NAME
        stored_svg.write_bytes(svg)
        observed_svg = stored_svg.read_bytes()
        observed = observe_svg(observed_svg, svg_id)
        scene = observed
        if planned is not None:
            positions = {node.id: node.label_position for node in observed.nodes}
            for node in planned.nodes:
                node.label_position = positions.get(node.id)
            scene = planned
        scene_json = scene.model_dump_json(by_alias=True, indent=2).encode("utf-8")
        version = Version(
            id=version_id,
            document_id=uuid4(),
            origin=origin,
            catalog_version=CATALOG_VERSION,
            source_artifact=Artifact(
                id=svg_id,
                media_type="image/svg+xml",
                href=f"{prefix}/svg",
                sha256=digest(observed_svg),
            ),
            scene_artifact=Artifact(
                id=uuid4(),
                media_type="application/json",
                href=f"{prefix}/json",
                sha256=digest(scene_json),
            ),
            report_id=uuid4(),
            created_at=datetime.now(UTC),
        )
        report = build_report(version, observed, intent, ratio_source)
        (path / SCENE_NAME).write_bytes(scene_json)
        (path / REPORT_NAME).write_text(
            report.model_dump_json(by_alias=True, indent=2), encoding="utf-8"
        )
        return RunResult(version=version, report=report, intent=intent)

    def fetch(
        self,
        select: str,
        identifier: UUID,
        extract: Callable[[RunResult], Version | Intent | AuditReport],
    ):
        with closing(sqlite3.connect(self.database)) as connection:
            row = connection.execute(select, (str(identifier),)).fetchone()
        if row is None:
            raise ApiError(404, "not_found", "Запрошенный ресурс не найден")
        return extract(RunResult.model_validate_json(row[0]))

    def intent(self, identifier: UUID) -> Intent:
        return self.fetch(
            "SELECT result FROM runs WHERE intent_id = ? AND origin = 'generated'",
            identifier,
            lambda result: result.intent,
        )

    def version(self, identifier: UUID) -> Version:
        return self.fetch(
            "SELECT result FROM runs WHERE version_id = ?",
            identifier,
            lambda result: result.version,
        )

    def report(self, identifier: UUID) -> AuditReport:
        report = self.fetch(
            "SELECT result FROM runs WHERE report_id = ?",
            identifier,
            lambda result: result.report,
        )
        path = self.artifacts / str(report.version_id) / REPORT_NAME
        try:
            content = path.read_bytes()
        except FileNotFoundError as error:
            raise ArtifactMissing() from error
        return AuditReport.model_validate_json(content)

    def svg_path(self, identifier: UUID) -> Path:
        version = self.version(identifier)
        return self.artifacts / str(version.id) / SVG_NAME

    def scene_path(self, identifier: UUID) -> Path:
        version = self.version(identifier)
        return self.artifacts / str(version.id) / SCENE_NAME
