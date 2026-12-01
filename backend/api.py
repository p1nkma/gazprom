import os
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, FastAPI, Header, Query, Request, Security
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from starlette.exceptions import HTTPException
from starlette.middleware.cors import CORSMiddleware

from .contracts import (
    AuditReport,
    ErrorResponse,
    Intent,
    IntentInput,
    RunResult,
    Scene,
    Version,
)
from .errors import ApiError, ArtifactMissing
from .http_limits import RequestLimit
from .model import ModelSettings
from .profile import SLIDE_HREF, slide_source
from .store import Store, digest
from .version_comparison import VersionComparison, compare_versions
from .workspace_api import REQUEST_LIMIT, workspace_router
from .workspace_commands import WorkspaceCommands
from .workspace_editing import WorkspaceEditing
from .workspace_store import WorkspaceStore
from .workspace_worker import WorkspaceWorker

SVG_MEDIA_TYPE = "image/svg+xml"
MAX_SVG_BYTES = 1024 * 1024
IdempotencyKey = Annotated[str | None, Header(min_length=1, max_length=128)]
ASSET_HEADERS = {
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "X-Content-Type-Options": "nosniff",
}


def error_content(code: str, message: str, details: list[dict] | None = None) -> dict:
    return ErrorResponse(code=code, message=message, details=details).model_dump()


def export_file(
    path: Path, media_type: str, headers: dict[str, str] | None = None
) -> FileResponse:
    if not path.is_file():
        raise ArtifactMissing()
    return FileResponse(path, media_type=media_type, headers=headers)


async def read_svg(request: Request) -> bytes:
    content_type = (
        request.headers.get("content-type", "").partition(";")[0].strip().lower()
    )
    if content_type != SVG_MEDIA_TYPE:
        raise ApiError(
            415, "unsupported_media_type", "Ожидался Content-Type: image/svg+xml"
        )
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > MAX_SVG_BYTES:
            raise ApiError(413, "file_too_large", "Максимальный размер SVG - 1 МиБ")
        data.extend(chunk)
    return bytes(data)


def create_app() -> FastAPI:
    frontend_origins = [
        origin.strip()
        for origin in os.environ.get("CASE8_CORS_ORIGINS", "").split(",")
        if origin.strip()
    ]
    if any(not origin.startswith(("http://", "https://")) for origin in frontend_origins):
        raise ValueError("CASE8_CORS_ORIGINS: укажите конкретные HTTP(S)-адреса")

    store = Store(Path(os.environ.get("CASE8_DATA_DIR", ".demo-data")))
    workspace = WorkspaceStore(store)
    configured_slide = os.environ.get("CASE8_SLIDE_PATH")
    slide = Path(configured_slide) if configured_slide else None
    source = slide_source(slide is not None and slide.is_file())
    config = ModelSettings.from_env()
    worker = WorkspaceWorker(workspace, config, source)
    auth = HTTPBasic(auto_error=False, realm="Case 8")
    password = os.environ.get("CASE8_HTTP_PASSWORD")
    username = os.environ.get("CASE8_HTTP_USER", "demo")

    def authenticate(
        credentials: Annotated[HTTPBasicCredentials | None, Security(auth)],
    ):
        if not password:
            return
        supplied_user = credentials.username if credentials else ""
        supplied_password = credentials.password if credentials else ""
        valid_user = secrets.compare_digest(supplied_user.encode(), username.encode())
        valid_password = secrets.compare_digest(
            supplied_password.encode(), password.encode()
        )
        if not (credentials and valid_user and valid_password):
            raise HTTPException(
                401,
                "Требуется вход на стенд",
                headers={"WWW-Authenticate": 'Basic realm="Case 8"'},
            )

    async def authenticate_early(request: Request) -> JSONResponse | None:
        try:
            authenticate(await auth(request))
        except HTTPException as error:
            return JSONResponse(
                error_content("authentication_required", str(error.detail)),
                status_code=error.status_code,
                headers=error.headers,
            )
        return None

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        worker.start()
        try:
            yield
        finally:
            await run_in_threadpool(worker.stop)

    app = FastAPI(
        title="Кейс №8 ОмГТУ",
        version="1.0",
        lifespan=lifespan,
        dependencies=[Depends(authenticate)] if password else [],
    )
    app.add_middleware(
        RequestLimit,
        limit=REQUEST_LIMIT,
        authenticate=authenticate_early if password else None,
    )
    if frontend_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=frontend_origins,
            allow_methods=["GET", "POST", "PATCH", "DELETE"],
            allow_headers=["Authorization", "Content-Type", "Idempotency-Key"],
            allow_credentials=bool(password),
            expose_headers=["Content-Disposition"],
        )
    api = APIRouter(
        prefix="/api/v1",
        responses={
            400: {"model": ErrorResponse},
            404: {"model": ErrorResponse},
            "4XX": {"model": ErrorResponse, "description": "Ошибка запроса"},
        },
    )

    @app.exception_handler(ApiError)
    async def api_error(_request: Request, error: ApiError):
        return JSONResponse(
            error_content(error.code, error.message, error.details),
            status_code=error.status,
        )

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, error: RequestValidationError):
        details = [
            {"path": list(item["loc"]), "message": item["msg"]}
            for item in error.errors()
        ]
        return JSONResponse(
            error_content("invalid_request", "Некорректный запрос", details),
            status_code=400,
        )

    @app.exception_handler(HTTPException)
    async def http_error(_request: Request, error: HTTPException):
        code = "not_found" if error.status_code == 404 else "http_error"
        return JSONResponse(
            error_content(code, str(error.detail)),
            status_code=error.status_code,
            headers=error.headers,
        )

    @api.post(
        "/generations", status_code=201, responses={409: {"model": ErrorResponse}}
    )
    def generate(
        intent_input: IntentInput, idempotency_key: IdempotencyKey = None
    ) -> RunResult:
        intent = Intent(id=uuid4(), **intent_input.model_dump())
        fingerprint = digest(intent_input.model_dump_json().encode("utf-8"))
        return store.persist(
            "generated", intent, None, source, idempotency_key, fingerprint
        )

    @api.post(
        "/audits/svg",
        status_code=201,
        responses={
            409: {"model": ErrorResponse},
            413: {"model": ErrorResponse},
            415: {"model": ErrorResponse},
        },
        openapi_extra={
            "requestBody": {
                "required": True,
                "content": {
                    SVG_MEDIA_TYPE: {"schema": {"type": "string", "format": "binary"}},
                },
            }
        },
    )
    async def audit_svg(
        request: Request,
        intent_id: UUID | None = None,
        intent_revision: Annotated[int | None, Query(ge=1)] = None,
        idempotency_key: IdempotencyKey = None,
    ) -> RunResult:
        if (intent_id is None) != (intent_revision is None):
            raise ApiError(
                400,
                "invalid_intent_ref",
                "Передайте intent_id и intent_revision вместе",
            )
        svg = await read_svg(request)
        return await run_in_threadpool(
            audit_upload, svg, intent_id, intent_revision, idempotency_key
        )

    def audit_upload(
        svg: bytes,
        intent_id: UUID | None,
        intent_revision: int | None,
        idempotency_key: str | None,
    ) -> RunResult:
        intent = store.intent(intent_id) if intent_id is not None else None
        if intent is not None and intent.revision != intent_revision:
            raise ApiError(
                404, "intent_revision_not_found", "Редакция задания не найдена"
            )
        fingerprint = digest(f"{intent_id}/{intent_revision}/{digest(svg)}".encode())
        return store.persist(
            "upload", intent, svg, source, idempotency_key, fingerprint
        )

    @api.get("/intents/{intent_id}")
    def get_intent(
        intent_id: UUID, revision: Annotated[int | None, Query(ge=1)] = None
    ) -> Intent:
        if intent := workspace.intent(intent_id, revision):
            return intent
        intent = store.intent(intent_id)
        if revision is not None and revision != intent.revision:
            raise ApiError(
                404, "intent_revision_not_found", "Редакция задания не найдена"
            )
        return intent

    @api.get("/versions/{version_id}")
    def get_version(version_id: UUID) -> Version:
        return workspace.current(version_id) or store.version(version_id)

    @api.get("/reports/{report_id}")
    def get_report(report_id: UUID) -> AuditReport:
        return workspace.report(report_id) or store.report(report_id)

    @api.get("/versions/{version_id}/comparison")
    def get_version_comparison(
        version_id: UUID,
        base_version_id: UUID,
        before_report_id: UUID | None = None,
        after_report_id: UUID | None = None,
    ) -> VersionComparison:
        return compare_versions(
            workspace, base_version_id, version_id, before_report_id, after_report_id
        )

    @api.get("/reports/{report_id}/exports/json", response_model=AuditReport)
    def export_report_json(report_id: UUID, response: Response, download: bool = False):
        if download:
            response.headers["Content-Disposition"] = f'attachment; filename="audit-{report_id}.json"'
        return get_report(report_id)

    @api.get("/reports/{report_id}/exports/html", response_class=HTMLResponse)
    def export_report_html(report_id: UUID, download: bool = False):
        from .report_html import render_report

        headers = {
            **ASSET_HEADERS,
            "Content-Security-Policy": "sandbox allow-popups; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
        }
        if download:
            headers["Content-Disposition"] = f'attachment; filename="audit-{report_id}.html"'
        return HTMLResponse(render_report(get_report(report_id)), headers=headers)

    @api.get(
        "/versions/{version_id}/exports/svg",
        response_class=FileResponse,
        responses={
            200: {
                "content": {
                    SVG_MEDIA_TYPE: {"schema": {"type": "string", "format": "binary"}}
                }
            }
        },
    )
    def get_svg(version_id: UUID):
        version = workspace.current(version_id)
        if version is not None and version.source_artifact.media_type != SVG_MEDIA_TYPE:
            raise ApiError(404, "export_not_found", "Этот формат недоступен для версии")
        source_path = (
            workspace.source_path(version) if version else store.svg_path(version_id)
        )
        return export_file(
            source_path, media_type=SVG_MEDIA_TYPE, headers=ASSET_HEADERS
        )

    @api.get("/versions/{version_id}/exports/json", response_model=Scene)
    def get_scene(version_id: UUID):
        version = workspace.current(version_id)
        source_path = (
            workspace.scene_path(version) if version else store.scene_path(version_id)
        )
        return export_file(source_path, media_type="application/json")

    @api.get(
        "/versions/{version_id}/exports/{image_format}",
        response_class=Response,
        responses={
            200: {
                "content": {
                    "image/png": {"schema": {"type": "string", "format": "binary"}},
                    "image/jpeg": {"schema": {"type": "string", "format": "binary"}},
                }
            }
        },
    )
    def get_raster(version_id: UUID, image_format: Literal["png", "jpeg"]):
        version = workspace.current(version_id)
        media = f"image/{image_format}"
        if version is None or version.source_artifact.media_type != media:
            raise ApiError(404, "export_not_found", "Этот формат недоступен для версии")
        return export_file(
            workspace.source_path(version), media_type=media, headers=ASSET_HEADERS
        )

    @app.get(
        SLIDE_HREF,
        response_class=FileResponse,
        responses={
            200: {
                "content": {
                    "image/jpeg": {"schema": {"type": "string", "format": "binary"}}
                }
            }
        },
    )
    def get_slide():
        if slide is None or not slide.is_file():
            raise ApiError(
                404, "source_unavailable", "Слайд отсутствует в настройках стенда"
            )
        return FileResponse(slide, media_type="image/jpeg", headers=ASSET_HEADERS)

    app.include_router(api)
    app.include_router(
        workspace_router(
            WorkspaceCommands(
                workspace,
                cloud_mode=config.cloud_mode,
                allow_real_png=config.real_png_allowed,
            ),
            WorkspaceEditing(workspace),
            worker,
            ASSET_HEADERS,
        )
    )
    return app
