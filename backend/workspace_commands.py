from pathlib import PurePosixPath
from uuid import UUID, uuid4

from .contracts import AuditReport, Intent, MaterialType, RasterRegion, Version
from .errors import ApiError
from .store import digest
from .workspace_contracts import (
    AnswerInput,
    AuditInput,
    Chat,
    ChatDetail,
    ChatInput,
    Document,
    DocumentRename,
    GenerationInput,
    Job,
    JobAccepted,
    JobInput,
    JobStatus,
    Message,
    Project,
    ProjectDetail,
    ProjectInput,
    Ref,
    UploadResult,
)
from .workspace_store import (
    DB,
    WorkspaceStore,
    append_message,
    encode,
    fetch,
    get_intent,
    idempotent,
    is_real_png,
    list_records,
    load_job_inputs,
    now,
    replay,
    require,
    store_job,
    touch_project,
    transition,
)


def new_job(chat: Chat, kind, previous_job_id: UUID | None = None) -> Job:
    at = now()
    return Job(
        id=uuid4(),
        project_id=chat.project_id,
        chat_id=chat.id,
        kind=kind,
        status="queued",
        stage="queued",
        created_at=at,
        updated_at=at,
        previous_job_id=previous_job_id,
    )


def enqueue(
    db: DB, chat: Chat, job: Job, inputs: JobInput, text: str, refs: list[Ref]
) -> JobAccepted:
    message = append_message(
        db, chat, "user", text, [*refs, Ref(kind="job", id=job.id)]
    )
    if job.kind == "generate" and not inputs.source_message_ids:
        inputs.source_message_ids = [message.id]
    store_job(db, job, inputs)
    return JobAccepted(job_id=job.id, message_id=message.id)


def ensure_project_version(db: DB, id: UUID, project_id: UUID) -> Version:
    version = require(db, "versions", id, Version)
    document = require(db, "documents", version.document_id, Document)
    if document.project_id != project_id:
        raise ApiError(404, "not_found", "Версия недоступна в этом проекте")
    return version


def normalize_media(media: str | None) -> MaterialType:
    if media not in {"image/svg+xml", "image/png", "image/jpeg"}:
        raise ApiError(
            415, "unsupported_media_type", "Поддерживаются только SVG, PNG и JPEG"
        )
    return media


def require_upload_attestation(
    synthetic: bool, media: str | None, *, allow_real_png: bool
) -> None:
    if not synthetic and not (allow_real_png and media == "image/png"):
        raise ApiError(
            400,
            "synthetic_required",
            "Текущий режим принимает только синтетические файлы этого формата",
        )


def require_ocr_region_source(synthetic: bool, region: RasterRegion | None) -> None:
    if region is not None and synthetic:
        raise ApiError(
            400,
            "ocr_region_unsupported",
            "Проверка области доступна для исходного PNG в локальном режиме",
        )


def observe(
    source: bytes,
    media: MaterialType,
    artifact_id: UUID,
    *,
    synthetic: bool = True,
    recognize_text: bool = True,
    ocr_region: RasterRegion | None = None,
):
    require_ocr_region_source(synthetic, ocr_region)
    if media == "image/svg+xml":
        from .svg import observe_svg

        return observe_svg(source, artifact_id)
    from .raster import load_raster

    return load_raster(
        source,
        media,
        artifact_id,
        synthetic=synthetic,
        recognize_text=recognize_text,
        ocr_region=ocr_region,
    )


class WorkspaceCommands:
    def __init__(
        self, store: WorkspaceStore, *, cloud_mode: bool, allow_real_png: bool = False
    ):
        self.store = store
        self.cloud_mode = cloud_mode
        self.allow_real_png = allow_real_png and not cloud_mode

    def audit_source_is_synthetic(
        self, db: DB, body: AuditInput, project_id: UUID
    ) -> bool:
        version = ensure_project_version(db, body.version_id, project_id)
        synthetic = not is_real_png(db, version.id)
        require_upload_attestation(
            synthetic,
            version.source_artifact.media_type,
            allow_real_png=self.allow_real_png,
        )
        require_ocr_region_source(synthetic, body.ocr_region)
        if body.ocr_region is not None:
            from .raster import validate_ocr_region

            _, _, width, height = self.store.scene(version).viewport
            validate_ocr_region(body.ocr_region, width, height)
        return synthetic

    def document(self, document_id: UUID) -> Document:
        with self.store.connect() as db:
            return require(db, "documents", document_id, Document)

    def rename_document(
        self, document_id: UUID, body: DocumentRename, key: str
    ) -> Document:
        with self.store.write() as (db, _):
            document = require(db, "documents", document_id, Document)

            def rename():
                if body.name == document.name:
                    return document
                updated = document.model_copy(update={"name": body.name})
                db.execute(
                    "UPDATE documents SET data = ? WHERE id = ?",
                    (encode(updated), str(document_id)),
                )
                touch_project(db, document.project_id, now())
                return updated

            return idempotent(
                db, f"{document.project_id}:document:rename:{document_id}",
                key, encode(body), Document, rename,
            )

    def create_project(self, body: ProjectInput, key: str) -> Project:
        with self.store.write() as (db, _):

            def create():
                at = now()
                project = Project(
                    id=uuid4(), name=body.name, created_at=at, updated_at=at
                )
                db.execute(
                    "INSERT INTO projects VALUES (?, ?)",
                    (str(project.id), encode(project)),
                )
                return project

            return idempotent(db, "projects:create", key, encode(body), Project, create)

    def projects(self) -> list[Project]:
        with self.store.connect() as db:
            return list_records(
                db, "SELECT data FROM projects ORDER BY rowid", (), Project
            )

    def project(self, id: UUID) -> ProjectDetail:
        with self.store.connect() as db, db:
            db.execute("BEGIN")
            project = require(db, "projects", id, Project)
            chats = list_records(
                db,
                "SELECT data FROM chats WHERE project_id = ? ORDER BY rowid",
                (str(id),),
                Chat,
            )
            documents = list_records(
                db,
                "SELECT data FROM documents WHERE project_id = ? ORDER BY rowid",
                (str(id),),
                Document,
            )
        return ProjectDetail(**project.model_dump(), chats=chats, documents=documents)

    def versions(
        self,
        document_id: UUID,
        limit: int,
        before: UUID | None,
        *,
        include_snapshots: bool = False,
    ) -> list[Version]:
        with self.store.connect() as db, db:
            db.execute("BEGIN")
            require(db, "documents", document_id, Document)
            query = "SELECT data FROM versions WHERE document_id = ?"
            args: list[str | int] = [str(document_id)]
            if not include_snapshots:
                query += " AND json_extract(data, '$.origin') != 'snapshot'"
            if before is not None:
                cursor = db.execute(
                    "SELECT rowid FROM versions WHERE document_id = ? AND id = ?",
                    (str(document_id), str(before)),
                ).fetchone()
                if cursor is None:
                    raise ApiError(
                        404, "not_found", "Версия не найдена в истории документа"
                    )
                query += " AND rowid < ?"
                args.append(cursor[0])
            return list_records(
                db, query + " ORDER BY rowid DESC LIMIT ?", (*args, limit), Version
            )

    def create_chat(self, project_id: UUID, body: ChatInput, key: str) -> Chat:
        with self.store.write() as (db, _):
            require(db, "projects", project_id, Project)

            def create():
                at = now()
                chat = Chat(
                    id=uuid4(), project_id=project_id, title=body.title, updated_at=at
                )
                db.execute(
                    "INSERT INTO chats VALUES (?, ?, ?)",
                    (str(chat.id), str(project_id), encode(chat)),
                )
                touch_project(db, project_id, at)
                return chat

            return idempotent(
                db, f"{project_id}:chats:create", key, encode(body), Chat, create
            )

    def chat(self, id: UUID) -> ChatDetail:
        with self.store.connect() as db, db:
            db.execute("BEGIN")
            chat = require(db, "chats", id, Chat)
            messages = list_records(
                db,
                "SELECT data FROM messages WHERE chat_id = ? ORDER BY rowid",
                (str(id),),
                Message,
            )
        return ChatDetail(**chat.model_dump(), messages=messages)

    def upload(
        self,
        chat_id: UUID,
        source: bytes,
        media: MaterialType,
        filename: str | None,
        text: str | None,
        key: str,
        *,
        synthetic: bool = True,
    ) -> UploadResult:
        require_upload_attestation(synthetic, media, allow_real_png=self.allow_real_png)
        name = (
            PurePosixPath((filename or "Мнемосхема").replace(chr(92), "/")).name[:120]
            or "Мнемосхема"
        )
        fingerprint = (media, name, text, digest(source))
        input_hash = digest(
            repr(fingerprint if synthetic else (*fingerprint, False)).encode()
        )
        with self.store.connect() as db:
            chat = require(db, "chats", chat_id, Chat)
            scope = f"{chat.project_id}:uploads:{chat.id}"
            if cached := replay(db, scope, key, input_hash, UploadResult):
                return cached
        artifact_id = uuid4()
        with self.store.stage(source, media) as (staging, saved):
            scene = observe(
                saved, media, artifact_id, synthetic=synthetic, recognize_text=synthetic
            )
            version, scene_json = self.store.version_record(
                id=uuid4(),
                document_id=uuid4(),
                parent_id=None,
                origin="upload",
                source_is_synthetic=synthetic,
                artifact_id=artifact_id,
                source=saved,
                media=media,
                scene=scene,
            )
            with self.store.write() as (db, published):
                chat = require(db, "chats", chat_id, Chat)

                def publish():
                    document = self.store.publish(
                        db,
                        published,
                        staging,
                        version,
                        scene_json,
                        project_id=chat.project_id,
                        name=name,
                    )
                    if not synthetic:
                        db.execute(
                            "INSERT INTO real_png_uploads VALUES (?)",
                            (str(version.id),),
                        )
                    if text:
                        db.execute(
                            "INSERT INTO upload_notes VALUES (?, ?)",
                            (str(version.id), text),
                        )
                    message = append_message(
                        db,
                        chat,
                        "user",
                        text or name,
                        [Ref(kind="version", id=version.id)],
                    )
                    return UploadResult(
                        document=document,
                        version=version,
                        preview_href=version.source_artifact.href,
                        message_id=message.id,
                    )

                return idempotent(
                    db,
                    scope,
                    key,
                    input_hash,
                    UploadResult,
                    publish,
                )

    def start_generation(
        self, chat_id: UUID, body: GenerationInput, key: str, *, assistant_fingerprint: str | None = None
    ) -> JobAccepted:
        if self.cloud_mode and not body.synthetic:
            raise ApiError(
                400,
                "synthetic_required",
                "Подтвердите синтетическое происхождение запроса",
            )
        with self.store.write() as (db, _):
            chat = require(db, "chats", chat_id, Chat)
            return idempotent(
                db,
                f"{chat.project_id}:{'generate' if assistant_fingerprint is None else 'commands'}:{chat_id}",
                key,
                encode(body) if assistant_fingerprint is None else assistant_fingerprint,
                JobAccepted,
                lambda: enqueue(
                    db,
                    chat,
                    new_job(chat, "generate"),
                    JobInput(generation=body, intent_id=uuid4()),
                    body.text,
                    [],
                ),
            )

    def start_audit(
        self, chat_id: UUID, body: AuditInput, key: str, *, assistant_fingerprint: str | None = None
    ) -> JobAccepted:
        if self.cloud_mode and body.context and not body.synthetic:
            raise ApiError(
                400,
                "synthetic_required",
                "Подтвердите синтетическое происхождение пояснения",
            )
        with self.store.write() as (db, _):
            chat = require(db, "chats", chat_id, Chat)
            synthetic_source = self.audit_source_is_synthetic(
                db, body, chat.project_id
            )

            def start():
                if body.intent_ref:
                    get_intent(db, body.intent_ref, chat.project_id)
                note_row = db.execute(
                    "SELECT text FROM upload_notes WHERE version_id = ?",
                    (str(body.version_id),),
                ).fetchone()
                context = body.context or (note_row[0] if note_row else None)
                attestation = (
                    body.synthetic
                    if body.context
                    else note_row is not None and synthetic_source
                )
                job = new_job(chat, "audit").model_copy(
                    update={"intent_ref": body.intent_ref}
                )
                return enqueue(
                    db,
                    chat,
                    job,
                    JobInput(
                        audit=body,
                        audit_context=context,
                        audit_context_synthetic=attestation,
                    ),
                    body.context or "Проверить версию",
                    [Ref(kind="version", id=body.version_id)],
                )

            return idempotent(
                db,
                f"{chat.project_id}:{'audit' if assistant_fingerprint is None else 'commands'}:{chat_id}",
                key,
                encode(body) if assistant_fingerprint is None else assistant_fingerprint,
                JobAccepted,
                start,
            )

    def jobs(
        self, chat_id: UUID, limit: int, status: JobStatus | None
    ) -> list[Job]:
        with self.store.connect() as db:
            require(db, "chats", chat_id, Chat)
            query = "SELECT data FROM jobs WHERE chat_id = ?"
            args: tuple[str, ...] = (str(chat_id),)
            if status is not None:
                query += " AND status = ?"
                args += (status,)
            return list_records(
                db, query + " ORDER BY rowid DESC LIMIT ?", (*args, limit), Job
            )

    def job(self, id: UUID) -> Job:
        with self.store.connect() as db:
            return require(db, "jobs", id, Job)

    def answer(self, id: UUID, body: AnswerInput, key: str) -> JobAccepted:
        if self.cloud_mode and not body.synthetic:
            raise ApiError(
                400,
                "synthetic_required",
                "Подтвердите синтетическое происхождение ответа",
            )
        with self.store.write() as (db, _):
            job = require(db, "jobs", id, Job)

            def resume():
                if (
                    job.status != "needs_input"
                    or job.question is None
                    or job.question.id != body.question_id
                ):
                    raise ApiError(
                        409, "question_conflict", "Вопрос больше не ожидает ответа"
                    )
                inputs = load_job_inputs(db, job)
                if len(inputs.answers) >= 3:
                    raise ApiError(
                        409,
                        "answer_limit",
                        "Начните новое задание с уточнённым запросом",
                    )
                chat = require(db, "chats", job.chat_id, Chat)
                message = append_message(
                    db, chat, "user", body.answer, [Ref(kind="job", id=id)]
                )
                inputs.answers.append(body.answer)
                inputs.answers_synthetic.append(body.synthetic)
                inputs.source_message_ids.append(message.id)
                db.execute(
                    "UPDATE jobs SET inputs = ? WHERE id = ?", (encode(inputs), str(id))
                )
                transition(db, job, status="queued", stage="queued", question=None)
                return JobAccepted(job_id=id, message_id=message.id)

            return idempotent(
                db,
                f"{job.project_id}:answer:{id}",
                key,
                encode(body),
                JobAccepted,
                resume,
            )

    def cancel(self, id: UUID, key: str) -> Job:
        with self.store.write() as (db, _):
            job = require(db, "jobs", id, Job)

            def cancel_pending():
                if job.status == "canceled":
                    return job
                if job.status not in {"queued", "needs_input"}:
                    raise ApiError(
                        409, "cancel_conflict", "Отменить можно только ожидающее задание"
                    )
                chat = require(db, "chats", job.chat_id, Chat)
                canceled = transition(
                    db, job, status="canceled", stage="canceled", question=None
                )
                append_message(
                    db, chat, "assistant", "Задание отменено", [Ref(kind="job", id=id)]
                )
                return canceled

            return idempotent(
                db, f"{job.project_id}:cancel:{id}", key, "", Job, cancel_pending
            )

    def retry(self, id: UUID, key: str) -> JobAccepted:
        with self.store.write() as (db, _):
            source = require(db, "jobs", id, Job)
            inputs = load_job_inputs(db, source)
            if inputs.audit:
                self.audit_source_is_synthetic(
                    db, inputs.audit, source.project_id
                )

            def start():
                if source.status not in {"failed", "partial"}:
                    raise ApiError(
                        409,
                        "retry_conflict",
                        "Повтор доступен для частичного или неуспешного задания",
                    )
                chat = require(db, "chats", source.chat_id, Chat)
                retained = (
                    [ref for ref in source.result_refs if ref.kind == "version"]
                    if source.kind == "generate" and source.status == "failed"
                    else []
                )
                job = new_job(chat, source.kind, source.id).model_copy(
                    update={"intent_ref": source.intent_ref, "result_refs": retained}
                )
                return enqueue(
                    db,
                    chat,
                    job,
                    inputs,
                    "Повторить задание",
                    [Ref(kind="job", id=source.id)],
                )

            return idempotent(
                db,
                f"{source.project_id}:retry:{source.id}",
                key,
                "",
                JobAccepted,
                start,
            )

    def reports(self, version_id: UUID) -> list[AuditReport]:
        with self.store.connect() as db:
            if fetch(db, "versions", version_id, Version) is not None:
                return list_records(
                    db,
                    "SELECT data FROM reports WHERE version_id = ? ORDER BY rowid",
                    (str(version_id),),
                    AuditReport,
                )
        version = self.store.legacy.version(version_id)
        return [self.store.legacy.report(version.report_id)] if version.report_id else []

    def get_job_intent(self, job: Job) -> Intent | None:
        if job.intent_ref is None:
            return None
        with self.store.connect() as db:
            return get_intent(db, job.intent_ref, job.project_id)
