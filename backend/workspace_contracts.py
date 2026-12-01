from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field, StringConstraints

from .contracts import (
    Bounds,
    Contract,
    ErrorResponse,
    Kind,
    Port,
    RasterRegion,
    SourceRef,
    Version,
)

Name = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)
]
Text = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)
]
ProfileId = Literal["demo-1"]
JobKind = Literal["generate", "audit"]
JobStatus = Literal[
    "queued", "running", "needs_input", "completed", "partial", "failed", "canceled"
]


class ProjectInput(Contract):
    name: Name


class Project(ProjectInput):
    id: UUID
    created_at: datetime
    updated_at: datetime


class ChatInput(Contract):
    title: Name


class Chat(ChatInput):
    id: UUID
    project_id: UUID
    updated_at: datetime


class DocumentRename(Contract):
    name: Name


class Document(Contract):
    id: UUID
    project_id: UUID
    name: str
    current_version_id: UUID


class Ref(Contract):
    kind: Literal["version", "report", "job", "patch", "intent"]
    id: UUID
    revision: int | None = Field(None, ge=1)


class Message(Contract):
    id: UUID
    chat_id: UUID
    role: Literal["user", "assistant"]
    text: str
    created_at: datetime
    refs: list[Ref]


class ProjectDetail(Project):
    chats: list[Chat]
    documents: list[Document]


class ChatDetail(Chat):
    messages: list[Message]


class UploadResult(Contract):
    document: Document
    version: Version
    preview_href: str
    message_id: UUID


class GenerationInput(Contract):
    text: Text
    profile_id: ProfileId = "demo-1"
    synthetic: bool = False


class IntentRef(Contract):
    id: UUID
    revision: int = Field(ge=1)


class AuditInput(Contract):
    version_id: UUID
    profile_id: ProfileId = "demo-1"
    intent_ref: IntentRef | None = None
    context: Text | None = None
    synthetic: bool = False
    ocr_region: RasterRegion | None = Field(None, exclude_if=lambda value: value is None)


class AnswerInput(Contract):
    question_id: UUID
    answer: Text
    synthetic: bool = False


class Question(Contract):
    id: UUID
    prompt: str
    options: list[str]


class Job(Contract):
    id: UUID
    project_id: UUID
    chat_id: UUID
    kind: JobKind
    status: JobStatus
    stage: Literal[
        "queued", "interpreting", "auditing", "needs_input", "done", "failed", "canceled"
    ]
    question: Question | None = None
    result_refs: list[Ref] = Field(default_factory=list)
    error: ErrorResponse | None = None
    previous_job_id: UUID | None = None
    intent_ref: IntentRef | None = None
    created_at: datetime
    updated_at: datetime


class JobInput(Contract):
    generation: GenerationInput | None = None
    audit: AuditInput | None = None
    answers: list[str] = Field(default_factory=list)
    answers_synthetic: list[bool] = Field(default_factory=list)
    source_message_ids: list[UUID] = Field(default_factory=list)
    intent_id: UUID | None = None
    audit_context: str | None = None
    audit_context_synthetic: bool = False


class JobAccepted(Contract):
    job_id: UUID
    message_id: UUID


class Profile(Contract):
    id: ProfileId
    name: str
    catalog_version: str
    ruleset_version: str
    provenance: Literal["team_demo"] = "team_demo"


class RuntimeSettings(Contract):
    model_provider: Literal["demo_parser", "yandex", "polza"]
    cloud_mode: bool
    model_name: str | None
    model_available: bool
    synthetic_only: bool = True


class CatalogEntry(Contract):
    ugo_id: str
    kind: Kind
    element: Literal["rect", "circle"]
    role: str
    bounds: Bounds
    fill: str
    ports: list[Port]
    source: SourceRef


class SymbolCatalog(Contract):
    profile_id: ProfileId
    catalog_version: str
    entries: list[CatalogEntry]


class PatchCommand(Contract):
    expected_version_id: UUID
    operation_ids: list[UUID] | None = Field(None, min_length=1, max_length=20)
