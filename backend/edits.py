import hashlib
import math
from collections import defaultdict
from decimal import Decimal
from typing import Annotated, Literal, Self
from uuid import UUID, uuid4, uuid5
from xml.etree import ElementTree as ET

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .contracts import AuditReport, Bounds, Edge, Endpoint, Node, ObjectId, Point
from .errors import ApiError
from .profile import MIN_COLUMN_RATIO
from .svg import (
    COLOR,
    IDENTITY,
    NS,
    number,
    observe_svg,
    on_canvas,
    orthogonal_route,
    parse_root,
    serialize_route,
    shape_bounds,
    validate_element,
    visible,
)

EditField = Literal["label_position", "body_size", "body_position", "fill"]
FillToken = Literal["neutral", "muted_blue", "muted_green", "amber"]
Coordinate = Annotated[float, Field(strict=True, ge=-2_000_000, le=2_000_000)]
Pair = tuple[Coordinate, Coordinate]
OperationValue = Pair | str | None
EditKey = tuple[str, EditField]

FILL_PALETTE: dict[FillToken, str] = {
    "neutral": "#dedee2",
    "muted_blue": "#dbeafe",
    "muted_green": "#dcfce7",
    "amber": "#fef3c7",
}
LINE_ROLES = {"attachment", "process-flow"}


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, frozen=True)

    target_id: ObjectId
    field: EditField
    value: Pair | FillToken

    @model_validator(mode="after")
    def validate_value(self) -> Self:
        if self.field == "fill":
            if not isinstance(self.value, str):
                raise ValueError("Для заливки нужен токен учебной палитры")
        elif not isinstance(self.value, tuple):
            raise ValueError("Для геометрии нужна пара чисел")
        elif self.field == "body_size" and min(self.value) < 0.001:
            raise ValueError("Ширина и высота должны быть не меньше 0,001")
        return self


class Operation(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, frozen=True)

    id: UUID = Field(default_factory=uuid4)
    target_id: ObjectId
    field: EditField
    old: OperationValue
    new: OperationValue

    @model_validator(mode="after")
    def validate_values(self) -> Self:
        for value in (self.old, self.new):
            if self.field == "fill":
                if value is not None and (
                    not isinstance(value, str) or not COLOR.fullmatch(value)
                ):
                    raise ValueError("Ожидалось значение атрибута fill или null")
            elif not isinstance(value, tuple):
                raise ValueError("Для геометрии нужна пара чисел")
            elif self.field == "body_size" and min(value) < 0.001:
                raise ValueError("Ширина и высота должны быть не меньше 0,001")
        return self

    @property
    def key(self) -> EditKey:
        return self.target_id, self.field

    @classmethod
    def for_artifact(
        cls, artifact_id: UUID, key: EditKey, old: OperationValue, new: OperationValue
    ) -> Self:
        target_id, field = key
        return cls(
            id=uuid5(artifact_id, f"{target_id}/{field}/{old!r}/{new!r}"),
            target_id=target_id,
            field=field,
            old=old,
            new=new,
        )


def unsupported_edit(message: str) -> ApiError:
    return ApiError(400, "unsupported_edit", message)


def edit_key_check(keys: list[EditKey]) -> None:
    if len(set(keys)) != len(keys):
        raise ApiError(400, "duplicate_edit", "Поле объекта указано более одного раза")


def set_pair(element: ET.Element, keys: tuple[str, str], value: Pair) -> None:
    for key, coordinate in zip(keys, value, strict=True):
        if number(element.attrib[key]) != coordinate:
            element.set(
                key,
                str(int(coordinate)) if coordinate.is_integer() else str(coordinate),
            )


def endpoint_pairs(edge: Edge) -> tuple[tuple[Endpoint | None, Point], ...]:
    return (edge.source, edge.points[0]), (edge.to, edge.points[1])


def overlap(first: Bounds, second: Bounds) -> bool:
    x, y, w, h = first
    other_x, other_y, other_w, other_h = second
    return (
        x < other_x + other_w
        and x + w > other_x
        and y < other_y + other_h
        and y + h > other_y
    )


class EditableSvg:
    def __init__(self, svg: bytes, artifact_id: UUID):
        self.artifact_id = artifact_id
        self.root, self.viewport = parse_root(svg)
        if any(
            element.tag == f"{NS}g" or "transform" in element.attrib
            for element in self.root
        ):
            raise unsupported_edit(
                "Для правки требуется плоский SVG без преобразований"
            )
        scene = observe_svg(svg, artifact_id)
        self.bodies = {node.id: node for node in scene.nodes}
        self.edges = {edge.id: edge for edge in scene.edges}
        self.elements = {}
        self.lines = []
        self.labels: dict[str, list[ET.Element]] = defaultdict(list)
        for element in self.root:
            if element_id := element.get("id"):
                self.elements[element_id] = element
            if element.tag in {f"{NS}line", f"{NS}polyline"} and element.get("data-role") in LINE_ROLES:
                self.lines.append(element)
            if element.tag == f"{NS}text" and (target := element.get("data-for")):
                self.labels[target].append(element)

    def unmapped_line_targets(self) -> set[str]:
        missing = set()
        for element in self.lines:
            edge = self.edges.get(element.attrib["id"])
            endpoints = (edge.source, edge.to) if edge else (None, None)
            for attribute, endpoint in zip(
                ("data-from", "data-to"), endpoints, strict=True
            ):
                target = element.get(attribute)
                if target is not None and (
                    endpoint is None or endpoint.node_id != target
                ):
                    missing.add(target)
        return missing

    def target(self, target_id: str, field: EditField) -> ET.Element:
        if target_id not in self.bodies:
            raise unsupported_edit(
                f"В SVG не найден видимый учебный объект {target_id}"
            )
        if field == "label_position":
            labels = self.labels.get(target_id, [])
            if len(labels) != 1 or self.bodies[target_id].tag_raw is None:
                raise unsupported_edit(
                    f"Не найдена однозначная видимая подпись объекта {target_id}"
                )
            return labels[0]
        return self.elements[target_id]

    def read(self, target_id: str, field: EditField) -> OperationValue:
        element = self.target(target_id, field)
        attrs = element.attrib
        circle = element.tag == f"{NS}circle"
        if field == "fill":
            return attrs.get("fill")
        if field == "body_size":
            if circle:
                diameter = number(attrs["r"]) * 2
                return diameter, diameter
            return number(attrs["width"]), number(attrs["height"])
        x, y = ("cx", "cy") if circle else ("x", "y")
        return number(attrs[x]), number(attrs[y])

    def write(self, target_id: str, field: EditField, value: OperationValue) -> None:
        element = self.target(target_id, field)
        if field == "fill":
            if value is None:
                element.attrib.pop("fill", None)
            else:
                assert isinstance(value, str)
                element.set("fill", value)
            return
        assert isinstance(value, tuple)
        circle = element.tag == f"{NS}circle"
        if field == "body_size":
            if circle:
                if value[0] != value[1]:
                    raise unsupported_edit(
                        "Для круглого УГО ширина и высота должны совпадать"
                    )
                element.set("r", str(value[0] / 2))
            else:
                set_pair(element, ("width", "height"), value)
            return
        if field == "label_position" and not on_canvas(value, self.viewport):
            raise unsupported_edit("Якорь подписи должен находиться внутри viewBox")
        set_pair(element, ("cx", "cy") if circle else ("x", "y"), value)

    def move_lines(self, geometry_ids: set[str]) -> set[str]:
        stage = observe_svg(self.bytes(), self.artifact_id)
        bodies = {node.id: node for node in stage.nodes}
        if geometry_ids - bodies.keys():
            raise unsupported_edit("Корпус должен полностью находиться внутри viewBox")
        updated = set()
        for element in self.lines:
            target_ids = element.get("data-from"), element.get("data-to")
            touched = set(target_ids).intersection(geometry_ids)
            if not touched:
                continue
            line_id = element.attrib["id"]
            edge = self.edges.get(line_id)
            if edge is None:
                raise unsupported_edit(f"Не найдена видимая линия {line_id}")
            if element.tag == f"{NS}polyline":
                points = []
                for target_id, (endpoint, point) in zip(
                    target_ids, endpoint_pairs(edge), strict=True
                ):
                    if target_id in touched:
                        if endpoint is None or endpoint.node_id != target_id:
                            raise unsupported_edit(
                                f"Не удалось сопоставить конец линии {line_id} с портом"
                            )
                        point = next(
                            port.point for port in bodies[target_id].ports
                            if port.id == endpoint.port_id
                        )
                    points.append(point)
                element.set("points", serialize_route(orthogonal_route(*points)))
                updated.add(line_id)
                continue
            end_keys = {
                (number(element.attrib[x]), number(element.attrib[y])): (x, y)
                for x, y in (("x1", "y1"), ("x2", "y2"))
            }
            for target_id, (endpoint, point) in zip(
                target_ids, endpoint_pairs(edge), strict=True
            ):
                if target_id not in touched:
                    continue
                keys = end_keys.get(point)
                if endpoint is None or endpoint.node_id != target_id or keys is None:
                    raise unsupported_edit(
                        f"Не удалось сопоставить конец линии {line_id} с портом"
                    )
                self.move_endpoint(
                    element,
                    keys,
                    endpoint.port_id,
                    self.bodies[endpoint.node_id],
                    bodies[endpoint.node_id],
                )
            updated.add(line_id)
        return updated

    @staticmethod
    def move_endpoint(
        element: ET.Element,
        keys: tuple[str, str],
        port_id: str,
        before: Node,
        after: Node,
    ) -> None:
        old_port = next(item.point for item in before.ports if item.id == port_id)
        new_port = next(item.point for item in after.ports if item.id == port_id)
        for key, old, new in zip(keys, old_port, new_port, strict=True):
            if old != new:
                coordinate = Decimal(element.attrib[key]) + (
                    Decimal(str(new)) - Decimal(str(old))
                )
                element.set(key, str(coordinate.normalize()))

    def apply(self, values: dict[EditKey, OperationValue]) -> bytes:
        for (target_id, field), value in values.items():
            self.write(target_id, field, value)
        geometry_ids = {
            target_id
            for target_id, field in values
            if field in {"body_size", "body_position"}
        }
        moved_lines = self.move_lines(geometry_ids) if geometry_ids else set()
        result = self.bytes()
        observed = {
            edge.id: edge for edge in observe_svg(result, self.artifact_id).edges
        }
        for line_id in moved_lines:
            before, after = self.edges[line_id], observed.get(line_id)
            if after is None or (before.source, before.to) != (after.source, after.to):
                raise unsupported_edit(f"Правка нарушает привязку линии {line_id}")
        return result

    def bytes(self) -> bytes:
        return ET.tostring(self.root, encoding="utf-8")


def apply_changes(
    svg: bytes, changes: list[Change], artifact_id: UUID
) -> tuple[bytes, list[Operation]]:
    if not changes:
        return svg, []
    edit_key_check([(change.target_id, change.field) for change in changes])
    document = EditableSvg(svg, artifact_id)
    operations = []
    for change in changes:
        old = document.read(change.target_id, change.field)
        new = (
            FILL_PALETTE[change.value]
            if isinstance(change.value, str)
            else change.value
        )
        if old != new:
            operations.append(
                Operation.for_artifact(
                    artifact_id, (change.target_id, change.field), old, new
                )
            )
    if not operations:
        return svg, []
    return document.apply({op.key: op.new for op in operations}), operations


def apply_operations(
    svg: bytes, operations: list[Operation], artifact_id: UUID, *, reverse: bool = False
) -> bytes:
    if not operations:
        return svg
    edit_key_check([operation.key for operation in operations])
    document = EditableSvg(svg, artifact_id)
    values = {}
    for operation in operations:
        expected, value = (
            (operation.new, operation.old)
            if reverse
            else (operation.old, operation.new)
        )
        if document.read(*operation.key) != expected:
            raise ApiError(
                409,
                "operation_conflict",
                f"Поле {operation.field} объекта {operation.target_id} изменилось",
            )
        if expected != value:
            values[operation.key] = value
    return document.apply(values) if values else svg


def propose_operations(
    svg: bytes, report: AuditReport
) -> tuple[list[Operation], list[str]]:
    if hashlib.sha256(svg).hexdigest() != report.source_sha256:
        raise ApiError(
            409, "report_source_conflict", "Отчёт относится к другим байтам SVG"
        )
    findings = [
        (finding, evidence)
        for finding in report.findings
        if finding.rule_id == "demo.column.min_ratio"
        and finding.status == "violation"
        and len(finding.target_ids) == 1
        for evidence in finding.evidence[:1]
        if evidence.svg_element_id == finding.target_ids[0]
        and evidence.bbox is not None
    ]
    if not findings:
        return [], []
    artifact_id = findings[0][1].artifact_id
    try:
        document = EditableSvg(svg, artifact_id)
    except ApiError as error:
        if error.code == "unsupported_edit":
            return [], []
        raise
    obstacles: dict[ET.Element, Bounds] = {}
    for element in document.root:
        if element.tag in {f"{NS}rect", f"{NS}circle"} and visible(element.attrib):
            name, values = validate_element(element)
            obstacles[element] = shape_bounds(name, values, IDENTITY)[0]
    operations, finding_ids = [], []
    unmapped = document.unmapped_line_targets()
    for finding, evidence in findings:
        target_id = finding.target_ids[0]
        body = document.bodies.get(target_id)
        if (
            body is None
            or body.kind != "column"
            or target_id in unmapped
            or evidence.artifact_id != artifact_id
        ):
            continue
        element = document.elements[target_id]
        x, y, width, height = obstacles[element]
        minimum = Decimal(str(width)) * Decimal(str(MIN_COLUMN_RATIO))
        if Decimal(str(height)) >= minimum:
            continue
        new_height = float(minimum)
        if Decimal(str(new_height)) < minimum:
            new_height = math.nextafter(new_height, math.inf)
        extra = (x, y + height, width, new_height - height)
        if not on_canvas((x + width, y + new_height), document.viewport) or any(
            other is not element and overlap(extra, bounds)
            for other, bounds in obstacles.items()
        ):
            continue
        operation = Operation.for_artifact(
            artifact_id, (target_id, "body_size"), (width, height), (width, new_height)
        )
        operations.append(operation)
        finding_ids.append(finding.id)
        obstacles[element] = x, y, width, new_height
    try:
        apply_operations(svg, operations, artifact_id)
    except ApiError:
        safe_operations, safe_findings = [], []
        for operation, finding_id in zip(operations, finding_ids, strict=True):
            try:
                apply_operations(svg, [*safe_operations, operation], artifact_id)
            except ApiError:
                continue
            safe_operations.append(operation)
            safe_findings.append(finding_id)
        return safe_operations, safe_findings
    return operations, finding_ids
