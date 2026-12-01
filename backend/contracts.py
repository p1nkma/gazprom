from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

ObjectId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")]
Tag = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True,
        min_length=1,
        max_length=32,
        pattern=r"^[A-Za-zА-Яа-яЁё0-9_-]+$",
    ),
]
Kind = Literal["column", "vessel", "pump", "level_indicator", "pressure_indicator"]
MaterialType = Literal["image/svg+xml", "image/png", "image/jpeg"]
AuditMode = Literal["first_export", "upload", "manual"]
Bounds = tuple[float, float, float, float]
PixelOffset = Annotated[int, Field(strict=True, ge=0)]
PixelSize = Annotated[int, Field(strict=True, gt=0)]
RasterRegion = tuple[PixelOffset, PixelOffset, PixelSize, PixelSize]
Point = tuple[float, float]
Status = Literal["pass", "violation", "unknown", "not_applicable"]


class Contract(BaseModel):
    model_config = ConfigDict(
        extra="forbid", allow_inf_nan=False, populate_by_name=True
    )
    schema_version: Literal["1.0"] = "1.0"


class IntentObject(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: ObjectId
    kind: ObjectId
    tag: Tag


class IntentLink(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: ObjectId
    column_id: ObjectId
    instrument_id: ObjectId


class IntentFlow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: ObjectId
    from_id: ObjectId
    to_id: ObjectId
    kind: Literal["process_flow"] = "process_flow"


class IntentInput(Contract):
    source: Literal["structured_fixture"]
    text: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ]
    objects: Annotated[list[IntentObject], Field(min_length=2, max_length=2)]
    links: Annotated[list[IntentLink], Field(min_length=1, max_length=1)]

    @model_validator(mode="after")
    def validate_demo_pair(self):
        objects = {obj.kind: obj for obj in self.objects}
        if set(objects) != {"column", "level_indicator"}:
            raise ValueError("Нужна одна колонна и один датчик уровня")
        column, instrument = objects["column"], objects["level_indicator"]
        link = self.links[0]
        if (link.column_id, link.instrument_id) != (column.id, instrument.id):
            raise ValueError(
                "Связь должна идти от указанной колонны к указанному прибору"
            )
        if len({column.id, instrument.id, link.id}) != 3:
            raise ValueError("ID объектов и связи должны быть уникальными")
        if column.tag == instrument.tag:
            raise ValueError("Теги объектов должны быть уникальными")
        return self


class Intent(Contract):
    id: UUID
    revision: int = Field(1, ge=1)
    chat_id: UUID | None = None
    source_message_ids: list[UUID] = Field(default_factory=list)
    source: Literal["structured_fixture", "demo_parser", "yandex", "polza"]
    text: str
    objects: list[IntentObject] = Field(max_length=20)
    links: list[IntentLink | IntentFlow] = Field(max_length=40)
    requirements: list[str] = Field(default_factory=list)
    unresolved: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_references(self):
        objects = {obj.id: obj for obj in self.objects}
        ids = [*objects, *(link.id for link in self.links)]
        if len(objects) != len(self.objects) or len(ids) != len(set(ids)):
            raise ValueError("ID объектов и связей должны быть уникальными")
        if len({obj.tag for obj in self.objects}) != len(self.objects):
            raise ValueError("Теги объектов должны быть уникальными")
        for link in self.links:
            start, end = (
                (link.from_id, link.to_id)
                if isinstance(link, IntentFlow)
                else (link.column_id, link.instrument_id)
            )
            if start == end or start not in objects or end not in objects:
                raise ValueError("У связи должны быть два разных объекта из задания")
        return self


class Evidence(BaseModel):
    artifact_id: UUID
    coordinate_space: Literal["svg_viewbox", "raster_pixels"] = "svg_viewbox"
    svg_element_id: str | None
    bbox: Bounds | None
    reason: str | None = None
    confidence: float | None = Field(None, ge=0, le=1)


class Port(BaseModel):
    id: str
    point: Point


class Node(BaseModel):
    id: str
    kind: Kind
    ugo_id: str | None
    tag_raw: str | None
    body_bounds: Bounds | None
    body_size: Point | None = None
    fill: str | None = None
    label_font_family: str | None = None
    label_position: Point | None = None
    rendered_bounds: Bounds
    ports: list[Port]
    evidence: list[Evidence]


class Endpoint(BaseModel):
    node_id: str
    port_id: str


class Edge(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    id: str
    kind: Literal["instrument_attachment", "process_flow"] = "instrument_attachment"
    source: Endpoint | None = Field(alias="from")
    to: Endpoint | None
    direction: Literal["none", "forward", "backward", "both"] = "none"
    points: tuple[Point, Point]
    route: tuple[Point, ...] | None = None
    stroke_width: float | None = None
    line_style: Literal["solid", "dashed", "dotted"] | None = None
    evidence: list[Evidence]


class Scope(BaseModel):
    profile_id: Literal["demo-1"] = "demo-1"
    frame_complete: bool = False


class TextObservation(BaseModel):
    text: str
    evidence: Evidence


class Scene(Contract):
    viewport: Bounds
    scope: Scope = Field(default_factory=Scope)
    nodes: list[Node]
    edges: list[Edge]
    text_observations: list[TextObservation] = Field(default_factory=list)
    ocr_truncated: bool = Field(False, exclude_if=lambda value: not value)
    navigation_main: Evidence | None = None
    raster_candidates: list[Node] = Field(default_factory=list)


class Artifact(BaseModel):
    id: UUID
    media_type: Literal["image/svg+xml", "image/png", "image/jpeg", "application/json"]
    href: str
    sha256: str


class Version(Contract):
    id: UUID
    document_id: UUID
    parent_id: UUID | None = None
    origin: Literal["generated", "upload", "manual", "patch", "undo", "snapshot"]
    source_is_synthetic: bool = Field(True, exclude_if=lambda value: value)
    catalog_version: str
    source_artifact: Artifact
    scene_artifact: Artifact
    report_id: UUID | None
    created_at: datetime


class SourceRef(BaseModel):
    kind: Literal["case_slide", "team_demo"]
    document: str
    page: int | None = None
    clause: str | None = None
    href: str | None = None


class Finding(BaseModel):
    id: str
    rule_id: str
    status: Status
    severity: Literal["major"] | None
    severity_source: Literal["team_demo"] | None
    target_ids: list[str]
    evidence: list[Evidence]
    actual: dict[str, str | float | bool | None]
    expected: dict[str, str | float | bool]
    source_ref: SourceRef
    explanation: str


class Coverage(BaseModel):
    pass_: int = Field(0, alias="pass")
    violation: int = 0
    unknown: int = 0
    not_applicable: int = 0


class AuditReport(Contract):
    id: UUID
    version_id: UUID
    intent_id: UUID | None
    intent_revision: int | None
    profile_id: Literal["demo-1"] = "demo-1"
    catalog_version: str
    ruleset_version: str
    mode: AuditMode
    source_sha256: str
    coverage: Coverage
    verdict: Literal["pass", "violations", "incomplete"]
    findings: list[Finding]
    created_at: datetime
    unchecked: list[str] = Field(default_factory=list)


class RunResult(Contract):
    version: Version
    intent: Intent | None
    report: AuditReport


class ErrorResponse(BaseModel):
    code: str
    message: str
    details: list[dict[str, object]] | None = None
