from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, File, Form, Header, Query, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response

from .assistant_commands import AssistantAccepted, AssistantInput, command
from .contracts import AuditReport, ErrorResponse, Version
from .custom_components import (
    ComponentCloneInput,
    ComponentCreate,
    ComponentDefinition,
    ComponentDeleteResult,
    ComponentRegistry,
    ComponentUpdate,
)
from .errors import ApiError
from .profile import CATALOG, CATALOG_VERSION, DEMO_SOURCE, RULESET_VERSION, ports_for
from .workspace_commands import (
    WorkspaceCommands,
    normalize_media,
    require_upload_attestation,
)
from .workspace_contracts import (
    AnswerInput,
    AuditInput,
    CatalogEntry,
    Chat,
    ChatDetail,
    ChatInput,
    Document,
    DocumentRename,
    GenerationInput,
    Job,
    JobAccepted,
    JobStatus,
    PatchCommand,
    Profile,
    Project,
    ProjectDetail,
    ProjectInput,
    RuntimeSettings,
    SymbolCatalog,
    UploadResult,
)
from .workspace_editing import ManualInput, Patch, WorkspaceEditing
from .workspace_folders import (
    Folder,
    FolderCreate,
    FolderEditing,
    FolderMove,
    FolderPlacement,
    FolderRename,
    FolderTree,
)
from .workspace_graph import (
    EditorGraph,
    GraphConvert,
    GraphCreate,
    GraphEditing,
    GraphSave,
)
from .workspace_worker import WorkspaceWorker

FILE_LIMIT = 10 * 1024 * 1024
REQUEST_LIMIT = FILE_LIMIT + 65536
Key = Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=128)]
OptionalKey = Annotated[
    str | None, Header(alias="Idempotency-Key", min_length=1, max_length=128)
]


def workspace_router(
    commands: WorkspaceCommands,
    edits: WorkspaceEditing,
    worker: WorkspaceWorker,
    asset_headers: dict[str, str],
) -> APIRouter:
    router = APIRouter(
        prefix="/api/v1",
        responses={
            400: {"model": ErrorResponse},
            404: {"model": ErrorResponse},
            409: {"model": ErrorResponse},
            "4XX": {"model": ErrorResponse, "description": "Ошибка запроса"},
        },
    )
    graph = GraphEditing(commands.store)
    folders = FolderEditing(commands.store)
    components = ComponentRegistry(commands.store)

    @router.get("/projects")
    def list_projects() -> list[Project]:
        return commands.projects()

    @router.post("/projects", status_code=201)
    def create_project(body: ProjectInput, key: Key) -> Project:
        return commands.create_project(body, key)

    @router.get("/projects/{project_id}")
    def get_project(project_id: UUID) -> ProjectDetail:
        return commands.project(project_id)

    @router.get("/projects/{project_id}/folders")
    def get_folders(project_id: UUID) -> FolderTree:
        return folders.get(project_id)

    @router.post("/projects/{project_id}/folders", status_code=201)
    def create_folder(project_id: UUID, body: FolderCreate, key: Key) -> Folder:
        return folders.create(project_id, body, key)

    @router.post("/folders/{folder_id}/rename")
    def rename_folder(folder_id: UUID, body: FolderRename, key: Key) -> Folder:
        return folders.rename(folder_id, body, key)

    @router.post("/folders/{folder_id}/move")
    def move_folder(folder_id: UUID, body: FolderMove, key: Key) -> Folder:
        return folders.move(folder_id, body, key)

    @router.post("/documents/{document_id}/folder")
    def place_document(document_id: UUID, body: FolderPlacement, key: Key) -> FolderPlacement:
        return folders.place(document_id, body, key)

    @router.get("/documents/{document_id}")
    def get_document(document_id: UUID) -> Document:
        return commands.document(document_id)

    @router.post("/documents/{document_id}/rename")
    def rename_document(document_id: UUID, body: DocumentRename, key: Key) -> Document:
        return commands.rename_document(document_id, body, key)

    @router.get("/projects/{project_id}/chats")
    def list_chats(project_id: UUID) -> list[Chat]:
        return commands.project(project_id).chats

    @router.post("/projects/{project_id}/chats", status_code=201)
    def create_chat(project_id: UUID, body: ChatInput, key: Key) -> Chat:
        return commands.create_chat(project_id, body, key)

    @router.get("/chats/{chat_id}")
    def get_chat(chat_id: UUID) -> ChatDetail:
        return commands.chat(chat_id)

    @router.post(
        "/chats/{chat_id}/uploads",
        status_code=201,
        responses={413: {"model": ErrorResponse}, 415: {"model": ErrorResponse}},
    )
    async def upload(
        chat_id: UUID,
        key: Key,
        file: Annotated[UploadFile, File()],
        synthetic: Annotated[bool, Form()],
        text: Annotated[str | None, Form(max_length=4000)] = None,
    ) -> UploadResult:
        require_upload_attestation(
            synthetic, file.content_type, allow_real_png=commands.allow_real_png
        )
        media = normalize_media(file.content_type)
        content = await file.read(FILE_LIMIT + 1)
        if len(content) > FILE_LIMIT:
            raise ApiError(413, "file_too_large", "Максимальный размер файла - 10 МиБ")
        return await run_in_threadpool(
            commands.upload,
            chat_id,
            content,
            media,
            file.filename,
            text,
            key,
            synthetic=synthetic,
        )

    @router.post("/chats/{chat_id}/generate", status_code=202)
    def generate(chat_id: UUID, body: GenerationInput, key: Key) -> JobAccepted:
        result = commands.start_generation(chat_id, body, key)
        worker.wake.set()
        return result

    @router.post("/chats/{chat_id}/commands", status_code=202)
    def assistant_command(chat_id: UUID, body: AssistantInput, key: Key) -> AssistantAccepted:
        result = command(commands, chat_id, body, key, worker.archive, graph=graph)
        if result.job_id is not None:
            worker.wake.set()
        return result

    @router.post("/chats/{chat_id}/audits", status_code=202)
    def audit(chat_id: UUID, body: AuditInput, key: Key) -> JobAccepted:
        result = commands.start_audit(chat_id, body, key)
        worker.wake.set()
        return result

    @router.get("/chats/{chat_id}/jobs")
    def list_jobs(
        chat_id: UUID,
        limit: Annotated[int, Query(ge=1, le=100)] = 25,
        status: JobStatus | None = None,
    ) -> list[Job]:
        return commands.jobs(chat_id, limit, status)

    @router.get("/jobs/{job_id}")
    def get_job(job_id: UUID) -> Job:
        return commands.job(job_id)

    @router.post("/jobs/{job_id}/answer", status_code=202)
    def answer(job_id: UUID, body: AnswerInput, key: Key) -> JobAccepted:
        result = commands.answer(job_id, body, key)
        worker.wake.set()
        return result

    @router.post("/jobs/{job_id}/cancel")
    def cancel(job_id: UUID, key: Key) -> Job:
        return commands.cancel(job_id, key)

    @router.post("/jobs/{job_id}/retry", status_code=202)
    def retry(job_id: UUID, key: Key) -> JobAccepted:
        result = commands.retry(job_id, key)
        worker.wake.set()
        return result

    @router.get("/versions/{version_id}/reports")
    def list_reports(version_id: UUID) -> list[AuditReport]:
        return commands.reports(version_id)

    @router.get("/documents/{document_id}/versions")
    def list_versions(
        document_id: UUID,
        limit: Annotated[int, Query(ge=1, le=100)] = 25,
        before: UUID | None = None,
        include_snapshots: bool = False,
    ) -> list[Version]:
        return commands.versions(
            document_id, limit, before, include_snapshots=include_snapshots
        )

    @router.post("/documents/{document_id}/versions", status_code=201)
    def create_version(document_id: UUID, body: ManualInput, key: Key) -> Version:
        return edits.manual(document_id, body, key)

    @router.get("/versions/{version_id}/editor")
    def get_editor_graph(version_id: UUID) -> EditorGraph:
        return graph.get(version_id)

    @router.post("/projects/{project_id}/editor", status_code=201)
    def create_editor_graph(project_id: UUID, body: GraphCreate, key: Key) -> Version:
        return graph.create(project_id, body, key)

    @router.post("/documents/{document_id}/editor", status_code=201)
    def save_editor_graph(document_id: UUID, body: GraphSave, key: Key) -> Version:
        return graph.save(document_id, body, key)

    @router.post("/documents/{document_id}/editor/snapshots", status_code=201)
    def create_editor_snapshot(document_id: UUID, body: GraphSave, key: Key) -> Version:
        return graph.snapshot(document_id, body, key)

    @router.post("/versions/{version_id}/to-editor", status_code=201)
    def convert_to_editor(
        version_id: UUID,
        key: OptionalKey = None,
        body: GraphConvert | None = None,
    ) -> Version:
        return graph.convert_to_editor(
            version_id,
            key or str(uuid4()),
            name=body.name if body else None,
        )

    @router.get("/components")
    def list_components(
        origin: Literal["corporate", "library", "user"] | None = None,
        category: str | None = None,
    ) -> list[ComponentDefinition]:
        return components.list(origin=origin, category=category)

    @router.post("/components", status_code=201)
    def create_component(
        body: ComponentCreate,
        key: OptionalKey = None,
    ) -> ComponentDefinition:
        return components.create(body, key)

    @router.post("/components/{component_id}/clone", status_code=201)
    def clone_component(
        component_id: str,
        body: ComponentCloneInput | None = None,
        key: OptionalKey = None,
    ) -> ComponentDefinition:
        return components.clone(component_id, body, key)

    @router.patch("/components/{component_id}")
    def update_component(
        component_id: str,
        body: ComponentUpdate,
    ) -> ComponentDefinition:
        return components.update(component_id, body)

    @router.delete("/components/{component_id}")
    def delete_component(component_id: str) -> ComponentDeleteResult:
        return components.delete(component_id)

    @router.get("/patches/{patch_id}")
    def get_patch(patch_id: UUID) -> Patch:
        return edits.patch(patch_id)

    @router.get(
        "/patches/{patch_id}/preview",
        responses={
            200: {
                "content": {
                    "image/svg+xml": {"schema": {"type": "string", "format": "binary"}}
                }
            }
        },
        response_class=Response,
    )
    def preview(
        patch_id: UUID,
        operation_ids: Annotated[list[UUID] | None, Query(max_length=20)] = None,
    ):
        return Response(
            edits.preview(patch_id, operation_ids),
            media_type="image/svg+xml",
            headers=asset_headers,
        )

    @router.post("/patches/{patch_id}/apply", status_code=201)
    def apply(patch_id: UUID, body: PatchCommand, key: Key) -> Version:
        return edits.command(patch_id, body, key)

    @router.post("/patches/{patch_id}/undo", status_code=201)
    def undo(patch_id: UUID, body: PatchCommand, key: Key) -> Version:
        return edits.command(patch_id, body, key, reverse=True)

    @router.post("/patches/{patch_id}/reject")
    def reject(patch_id: UUID, key: Key) -> Patch:
        return edits.reject(patch_id, key)

    @router.get("/profiles")
    def profiles() -> list[Profile]:
        return [
            Profile(
                id="demo-1",
                name="Учебный",
                catalog_version=CATALOG_VERSION,
                ruleset_version=RULESET_VERSION,
            )
        ]

    @router.get("/profiles/demo-1/catalog")
    def catalog() -> SymbolCatalog:
        return SymbolCatalog(
            profile_id="demo-1",
            catalog_version=CATALOG_VERSION,
            entries=[
                CatalogEntry(
                    ugo_id=template.ugo_id, kind=kind, element=template.element,
                    role=template.role, bounds=template.bounds, fill=template.fill,
                    ports=ports_for(kind, template.bounds), source=DEMO_SOURCE,
                )
                for kind, template in CATALOG.items()
            ],
        )

    @router.get("/settings")
    def settings() -> RuntimeSettings:
        cfg = worker.settings
        return RuntimeSettings(
            model_provider=cfg.provider,
            cloud_mode=cfg.cloud_mode,
            model_name=cfg.model_name,
            model_available=cfg.available,
            synthetic_only=not cfg.real_png_allowed,
        )

    return router
