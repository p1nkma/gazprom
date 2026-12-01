import errno
import logging
import os
import sqlite3
from threading import Event, Thread
from typing import BinaryIO
from uuid import uuid4

if os.name == "nt":
    import msvcrt
else:
    import fcntl

from .archive_context import load_archive_context
from .contracts import AuditReport, ErrorResponse, Intent, SourceRef, Version
from .errors import ApiError
from .workspace_commands import (
    ensure_project_version,
    observe,
    require_upload_attestation,
)
from .workspace_contracts import Chat, Job, JobInput, Question, Ref
from .workspace_store import (
    WorkspaceStore,
    append_message,
    encode,
    get_intent,
    is_real_png,
    list_records,
    now,
    require,
    save_intent,
    save_report,
    transition,
)

log = logging.getLogger(__name__)


def try_worker_lock(lock: BinaryIO) -> bool:
    if os.name == "nt":
        lock.seek(0)
        try:
            # The lock file may be empty. The byte range can extend beyond EOF.
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN):
                raise
            return False
    else:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
    return True


class WorkspaceWorker:
    def __init__(self, store: WorkspaceStore, settings, source: SourceRef):
        self.store = store
        self.settings = settings
        self.source = source
        self.archive, self.archive_hashes = load_archive_context()
        self.stopping = Event()
        self.wake = Event()
        self.thread = Thread(target=self.loop, name="case8-jobs", daemon=True)

    def start(self) -> None:
        self.thread.start()

    def stop(self) -> None:
        self.stopping.set()
        self.wake.set()
        self.thread.join(timeout=45)

    def loop(self) -> None:
        lockfile = self.store.legacy.database.with_suffix(".worker.lock")
        with lockfile.open("a+b") as lock:
            while not self.stopping.is_set():
                if try_worker_lock(lock):
                    break
                self.stopping.wait(0.5)
            else:
                return
            self.recover()
            while not self.stopping.is_set():
                try:
                    claimed = self.store.claim_job()
                    if claimed:
                        self.run(*claimed)
                        continue
                except sqlite3.OperationalError:
                    log.warning("SQLite недоступна обработчику заданий")
                self.wake.wait(0.25)
                self.wake.clear()

    def recover(self) -> None:
        while not self.stopping.is_set():
            try:
                with self.store.write() as (db, _):
                    for job in list_records(
                        db, "SELECT data FROM jobs WHERE status = 'running'", (), Job
                    ):
                        chat = require(db, "chats", job.chat_id, Chat)
                        text = "Сервер перезапущен. Задание можно повторить."
                        transition(
                            db,
                            job,
                            status="failed",
                            stage="failed",
                            error=ErrorResponse(
                                code="worker_interrupted", message=text
                            ),
                        )
                        append_message(
                            db, chat, "assistant", text, [Ref(kind="job", id=job.id)]
                        )
                return
            except sqlite3.OperationalError:
                self.stopping.wait(0.25)

    def run(self, job: Job, payload: JobInput) -> None:
        try:
            if job.kind == "generate":
                self.generate(job, payload)
            else:
                self.audit(job, payload)
        except ApiError as exc:
            self.fail(job, exc.code, exc.message)
        except Exception as exc:
            log.exception("Задание %s: %s", job.id, type(exc).__name__, exc_info=False)
            self.fail(
                job, "job_failed", "Не удалось завершить задание. Доступен повтор."
            )

    def fail(self, job: Job, code: str, text: str) -> None:
        while not self.stopping.is_set():
            try:
                with self.store.write() as (db, _):
                    current = require(db, "jobs", job.id, Job)
                    if current.status != "running":
                        return
                    chat = require(db, "chats", current.chat_id, Chat)
                    transition(
                        db,
                        current,
                        status="failed",
                        stage="failed",
                        question=None,
                        error=ErrorResponse(code=code, message=text),
                    )
                    append_message(
                        db,
                        chat,
                        "assistant",
                        text,
                        [*current.result_refs, Ref(kind="job", id=job.id)],
                    )
                return
            except sqlite3.OperationalError:
                log.warning("Не удалось зафиксировать состояние задания %s", job.id)
                self.stopping.wait(0.25)

    def generate(self, job: Job, payload: JobInput) -> None:
        from .audit import build_report
        from .generation import Clarification, extract_intent, make_generation_scene
        from .svg import export_svg
        from .workspace_editing import save_proposal

        assert payload.generation is not None and payload.intent_id is not None
        intent = None
        if job.intent_ref:
            with self.store.connect() as db:
                intent = get_intent(db, job.intent_ref, job.project_id)
        if intent is None:
            if self.settings.cloud_mode and (
                not payload.generation.synthetic
                or len(payload.answers_synthetic) != len(payload.answers)
                or not all(payload.answers_synthetic)
            ):
                raise ApiError(
                    400,
                    "synthetic_required",
                    "Подтвердите синтетическое происхождение запроса и ответов",
                )
            intent = extract_intent(
                payload.generation.text,
                intent_id=payload.intent_id,
                chat_id=job.chat_id,
                messages=payload.source_message_ids,
                answers=payload.answers,
                settings=self.settings,
            )
        if isinstance(intent, Clarification):
            question = Question(
                id=uuid4(), prompt=intent.prompt, options=intent.options
            )
            with self.store.write() as (db, _):
                chat = require(db, "chats", job.chat_id, Chat)
                transition(
                    db,
                    job,
                    status="needs_input",
                    stage="needs_input",
                    question=question,
                )
                append_message(
                    db, chat, "assistant", question.prompt, [Ref(kind="job", id=job.id)]
                )
            return

        with self.store.write() as (db, _):
            ref = job.intent_ref or save_intent(db, job.project_id, intent)
            job = transition(db, job, stage="auditing", intent_ref=ref)

        existing_export = next(
            (ref.id for ref in job.result_refs if ref.kind == "version"), None
        )
        if existing_export:
            with self.store.connect() as db:
                version = ensure_project_version(db, existing_export, job.project_id)
            source = self.store.source(version)
            actual = observe(source, "image/svg+xml", version.source_artifact.id)
        else:
            artifact_id = uuid4()
            planned = make_generation_scene(intent, artifact_id)
            if not planned.nodes:
                with self.store.write() as (db, _):
                    self.finish(
                        db, job, intent=intent, report=None, refs=[], partial=True
                    )
                return

            observation_error = None
            with self.store.stage(export_svg(planned), "image/svg+xml") as (
                staging,
                source,
            ):
                try:
                    actual = observe(source, "image/svg+xml", artifact_id)
                except ApiError as exc:
                    observation_error = exc
                    actual = planned
                version, scene_json = self.store.version_record(
                    id=uuid4(),
                    document_id=uuid4(),
                    parent_id=None,
                    origin="generated",
                    artifact_id=artifact_id,
                    source=source,
                    media="image/svg+xml",
                    scene=actual,
                )
                with self.store.write() as (db, published):
                    self.store.publish(
                        db,
                        published,
                        staging,
                        version,
                        scene_json,
                        project_id=job.project_id,
                        name=payload.generation.text[:120],
                    )
                    job = transition(
                        db, job, result_refs=[Ref(kind="version", id=version.id)]
                    )
            if observation_error is not None:
                raise observation_error

        stamped = version.model_copy(update={"report_id": uuid4(), "created_at": now()})
        report = build_report(stamped, actual, intent, self.source, mode="first_export")
        with self.store.write() as (db, _):
            save_report(db, report)
            current = require(db, "versions", version.id, Version)
            if current.report_id is None:
                current = current.model_copy(update={"report_id": report.id})
                db.execute(
                    "UPDATE versions SET data = ? WHERE id = ?",
                    (encode(current), str(current.id)),
                )
            refs = [
                Ref(kind="version", id=version.id),
                Ref(kind="report", id=report.id),
            ]
            if patch := save_proposal(db, version, source, report):
                refs.append(Ref(kind="patch", id=patch.id))
            self.finish(
                db,
                job,
                intent=intent,
                report=report,
                refs=refs,
                partial=bool(intent.unresolved) or report.verdict == "incomplete",
            )

    def audit(self, job: Job, payload: JobInput) -> None:
        from .audit import build_report
        from .workspace_editing import save_proposal

        assert payload.audit is not None
        with self.store.connect() as db:
            version = ensure_project_version(
                db, payload.audit.version_id, job.project_id
            )
            media = version.source_artifact.media_type
            archived = media == "image/png" and version.source_artifact.sha256 in self.archive_hashes
            synthetic = not archived and not is_real_png(db, version.id)
            require_upload_attestation(
                synthetic, media, allow_real_png=self.settings.real_png_allowed
            )
            intent = (
                get_intent(db, payload.audit.intent_ref, job.project_id)
                if payload.audit.intent_ref
                else None
            )
            original = version
            if intent is not None and media == "image/svg+xml":
                while original.parent_id is not None:
                    original = require(db, "versions", original.parent_id, Version)
        source = self.store.source(version)
        scene = observe(
            source,
            media,
            version.source_artifact.id,
            synthetic=synthetic,
            ocr_region=payload.audit.ocr_region,
        )
        observed_version = version.model_copy(
            update={"report_id": uuid4(), "created_at": now()}
        )
        unchecked = None
        if media == "image/svg+xml":
            report = build_report(
                observed_version,
                scene,
                intent,
                self.source,
                mode="manual",
                match_imported_tags=original.origin == "upload",
            )
        else:
            from .raster import build_raster_report

            if synthetic:
                scene, unchecked = self.enrich_raster(
                    source,
                    media,
                    scene,
                    version,
                    payload.audit_context if payload.audit_context_synthetic else None,
                )
            report = build_raster_report(
                observed_version,
                scene,
                intent,
                self.source,
                mode="manual",
                model_issue=unchecked,
                synthetic=synthetic,
                ocr_region=payload.audit.ocr_region,
            )

        with self.store.write() as (db, _):
            save_report(db, report)
            refs = [
                Ref(kind="version", id=version.id),
                Ref(kind="report", id=report.id),
            ]
            if media == "image/svg+xml" and (
                patch := save_proposal(db, version, source, report)
            ):
                refs.append(Ref(kind="patch", id=patch.id))
            self.finish(
                db,
                job,
                intent=None,
                report=report,
                refs=refs,
                partial=report.verdict == "incomplete" or unchecked is not None,
            )

    def enrich_raster(
        self, source, media, scene, version: Version, context: str | None
    ):
        if not self.settings.cloud_mode:
            return scene, None
        if not self.settings.available:
            return scene, f"{self.settings.model_name} не настроена. Доступны локальные наблюдения."
        from .model import infer_image
        from .raster import (
            apply_model_observations,
            confirm_rounded_columns,
            decode_image,
        )

        try:
            width, height = map(int, scene.viewport[2:])
            normalized_context = (context or "").strip().casefold().rstrip(".!?")
            meaningful_context = (
                None
                if normalized_context in {
                    "",
                    "проверь схему",
                    "проверь лист",
                    "проверь версию",
                    "проверить версию",
                    "проверь схему и предложи исправления",
                    "проверь лист после отмены",
                }
                else context
            )
            candidates = infer_image(
                self.settings, source, media, width, height, context=meaningful_context
            )
            artifact_id = version.source_artifact.id
            scene = apply_model_observations(scene, candidates, artifact_id)
            if self.settings.cloud_mode and media == "image/png" and any(
                candidate.kind == "column" for candidate in candidates
            ):
                scene = confirm_rounded_columns(scene, decode_image(source, media), artifact_id)
            return scene, None
        except ApiError as exc:
            return scene, exc.message

    def finish(
        self,
        db,
        job: Job,
        *,
        intent: Intent | None,
        report: AuditReport | None,
        refs: list[Ref],
        partial: bool,
    ) -> None:
        intent_ref = job.intent_ref
        if intent is not None:
            intent_ref = intent_ref or save_intent(db, job.project_id, intent)
            refs.append(Ref(kind="intent", id=intent.id, revision=intent.revision))
        if partial:
            text = "Сохранён частичный результат."
            if intent is not None and intent.unresolved:
                text += "\n" + "\n".join(intent.unresolved[:3])
        elif job.kind == "generate" and report and report.verdict == "pass":
            text = "Первый экспорт прошёл проверку."
        elif job.kind == "generate":
            text = "Схема создана. Откройте отчёт первого экспорта."
        else:
            text = "Проверка завершена."
        if job.kind == "audit" and report and (screen := self.archive.get(report.source_sha256)):
            text = f"{text}\n{screen.description()}"
            if report.verdict == "incomplete":
                text += "\nПо изображению получены частичные наблюдения. Соответствие нормам в целом не установлено."
        chat = require(db, "chats", job.chat_id, Chat)
        transition(
            db,
            job,
            status="partial" if partial else "completed",
            stage="done",
            question=None,
            result_refs=refs,
            intent_ref=intent_ref,
        )
        append_message(db, chat, "assistant", text, [*refs, Ref(kind="job", id=job.id)])
