import json
import re
from pathlib import Path
from typing import Annotated, Literal, Self
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from .contracts import (
    Bounds,
    Contract,
    Edge,
    Endpoint,
    Kind,
    Node,
    ObjectId,
    Port,
    Scene,
    Tag,
    Version,
)
from .custom_components import sanitize_svg_import
from .errors import ApiError
from .profile import CATALOG, INSTRUMENT_KINDS, PROCESS_KINDS, VIEWPORT, ports_for
from .svg import (
    attachment_port,
    export_svg,
    observe_svg,
    on_canvas,
    orthogonal_route,
)
from .workspace_contracts import Document, Name, Project
from .workspace_store import DB, WorkspaceStore, encode, idempotent, require

SVG = "image/svg+xml"
COORDINATE_LIMIT = 1_000_000
Coordinate = Annotated[
    float, Field(strict=True, ge=-COORDINATE_LIMIT, le=COORDINATE_LIMIT)
]
Size = Annotated[float, Field(strict=True, ge=0.001, le=COORDINATE_LIMIT)]
GraphPoint = tuple[Coordinate, Coordinate]
GraphBounds = tuple[Coordinate, Coordinate, Size, Size]
EdgeKind = Literal["instrument_attachment", "process_flow"]
EdgeRouting = Literal["auto", "manual"]
EdgeDirection = Literal["none", "forward", "backward", "both"]
LineStyle = Literal["solid", "dashed", "dotted"]
StrokeWidth = Literal[1, 2, 3, 4]


class GraphModel(BaseModel):
    model_config = ConfigDict(
        extra="forbid", allow_inf_nan=False, populate_by_name=True
    )


class GraphPortSpec(GraphModel):
    """Нормализованный порт кастомного УГО в координатах [0..1] относительно границ объекта."""

    id: ObjectId
    rx: Annotated[float, Field(strict=True, ge=0.0, le=1.0)]
    ry: Annotated[float, Field(strict=True, ge=0.0, le=1.0)]
    kind: Literal["process", "instrument"] = "process"


class GraphNode(GraphModel):
    id: ObjectId
    kind: Kind
    x: Coordinate
    y: Coordinate
    width: Size
    height: Size
    tag: Tag
    label: GraphPoint | None = None
    component_id: str | None = Field(default=None, max_length=64)
    custom_ports: list[GraphPortSpec] | None = Field(default=None, max_length=24)
    svg_markup: str | None = Field(default=None, max_length=65536)

    @property
    def bounds(self) -> Bounds:
        return self.x, self.y, self.width, self.height

    @property
    def is_custom(self) -> bool:
        return (
            self.component_id is not None
            or self.custom_ports is not None
            or self.svg_markup is not None
        )

    @model_validator(mode="after")
    def validate_circle(self) -> Self:
        if not self.is_custom and CATALOG[self.kind].element == "circle" and (
            self.width != self.height or self.width < 0.002
        ):
            raise ValueError("Для круглого УГО нужен одинаковый размер не менее 0,002")
        if self.custom_ports is not None:
            port_ids = [port.id for port in self.custom_ports]
            if len(set(port_ids)) != len(port_ids):
                raise ValueError(f"Повторяющиеся идентификаторы портов у объекта {self.id}")
        if self.svg_markup is not None:
            self.svg_markup = sanitize_svg_import(self.svg_markup, allow_fragment=True)
        return self


def node_ports(node: GraphNode) -> list[Port]:
    """Вычисляет абсолютные координаты портов объекта (кастомных или профильных)."""
    if node.custom_ports is not None:
        return [
            Port(
                id=port.id,
                point=(node.x + port.rx * node.width, node.y + port.ry * node.height),
            )
            for port in node.custom_ports
        ]
    return ports_for(node.kind, node.bounds)


class GraphEndpoint(GraphModel):
    node_id: ObjectId
    port_id: ObjectId


class GraphEdge(GraphModel):
    id: ObjectId
    kind: EdgeKind
    source: GraphEndpoint = Field(alias="from")
    to: GraphEndpoint
    routing: EdgeRouting = "auto"
    waypoints: list[GraphPoint] = Field(default_factory=list, max_length=30)
    direction: EdgeDirection | None = None
    stroke_width: StrokeWidth = 2
    line_style: LineStyle = "solid"


def allowed_ports(
    edge: GraphEdge, source: GraphNode, target: GraphNode
) -> tuple[str, str]:
    if (
        edge.kind == "process_flow"
        and source.kind in PROCESS_KINDS
        and target.kind in PROCESS_KINDS
    ):
        return "out", "in"
    if (
        edge.kind == "instrument_attachment"
        and source.kind in PROCESS_KINDS
        and target.kind in INSTRUMENT_KINDS
    ):
        return attachment_port(source.kind), attachment_port(target.kind)
    raise ValueError(f"Типы объектов несовместимы со связью {edge.id}")


def validate_edge_ports(
    edge: GraphEdge, source: GraphNode, target: GraphNode
) -> tuple[str, str]:
    """Проверяет совместимость портов связи для профильных и кастомных УГО."""
    if source.custom_ports is None and target.custom_ports is None:
        return allowed_ports(edge, source, target)

    if source.custom_ports is not None:
        src_spec = next(
            (p for p in source.custom_ports if p.id == edge.source.port_id), None
        )
        if src_spec is None:
            raise ValueError(
                f"Порт {edge.source.port_id} отсутствует у объекта {source.id}"
            )
        if edge.kind == "process_flow" and src_spec.kind != "process":
            raise ValueError(
                f"Порт {edge.source.port_id} не является технологическим для связи {edge.id}"
            )
        src_port = src_spec.id
    else:
        if source.kind not in PROCESS_KINDS:
            raise ValueError(f"Типы объектов несовместимы со связью {edge.id}")
        src_port = "out" if edge.kind == "process_flow" else attachment_port(source.kind)

    if target.custom_ports is not None:
        dst_spec = next(
            (p for p in target.custom_ports if p.id == edge.to.port_id), None
        )
        if dst_spec is None:
            raise ValueError(
                f"Порт {edge.to.port_id} отсутствует у объекта {target.id}"
            )
        if edge.kind == "process_flow" and dst_spec.kind != "process":
            raise ValueError(
                f"Порт {edge.to.port_id} не является технологическим для связи {edge.id}"
            )
        dst_port = dst_spec.id
    else:
        if edge.kind == "process_flow":
            if target.kind not in PROCESS_KINDS:
                raise ValueError(f"Типы объектов несовместимы со связью {edge.id}")
            dst_port = "in"
        else:
            if target.kind not in INSTRUMENT_KINDS:
                raise ValueError(f"Типы объектов несовместимы со связью {edge.id}")
            dst_port = attachment_port(target.kind)

    return src_port, dst_port


class EditorGraph(GraphModel):
    viewport: GraphBounds
    nodes: list[GraphNode] = Field(max_length=200)
    edges: list[GraphEdge] = Field(max_length=400)

    @model_validator(mode="after")
    def validate_graph(self) -> Self:
        x, y, width, height = self.viewport
        if x + width > COORDINATE_LIMIT or y + height > COORDINATE_LIMIT:
            raise ValueError("Границы листа выходят за допустимый диапазон")
        ids = [node.id for node in self.nodes] + [edge.id for edge in self.edges]
        if len(set(ids)) != len(ids):
            raise ValueError("ID объектов и связей должны быть уникальными")

        nodes = {node.id: node for node in self.nodes}
        ports = {}
        for node in self.nodes:
            left, top, node_width, node_height = node.bounds
            if not (
                on_canvas((left, top), self.viewport)
                and on_canvas((left + node_width, top + node_height), self.viewport)
                and (node.label is None or on_canvas(node.label, self.viewport))
            ):
                raise ValueError(
                    f"Объект и подпись {node.id} должны находиться внутри листа"
                )
            ports[node.id] = {port.id: port.point for port in node_ports(node)}

        relations = set()
        for edge in self.edges:
            source, target = nodes.get(edge.source.node_id), nodes.get(edge.to.node_id)
            if source is None or target is None or source.id == target.id:
                raise ValueError(
                    f"Связь {edge.id} должна соединять два разных объекта с листа"
                )
            source_port, target_port = validate_edge_ports(edge, source, target)
            if (edge.source.port_id, edge.to.port_id) != (source_port, target_port):
                raise ValueError(
                    f"Порт связи {edge.id} несовместим с выбранными объектами"
                )
            if ports[source.id][source_port] == ports[target.id][target_port]:
                raise ValueError(f"Концы связи {edge.id} не должны совпадать")
            relation = (edge.kind, source.id, target.id)
            if relation in relations:
                raise ValueError(f"Связь {edge.id} дублирует уже указанную связь")
            if any(not on_canvas(pt, self.viewport) for pt in edge.waypoints):
                raise ValueError(f"Точки маршрута связи {edge.id} должны находиться внутри листа")
            relations.add(relation)
        return self


class GraphCreate(Contract):
    name: Name


class GraphConvert(Contract):
    name: Name | None = None


class GraphSave(Contract):
    expected_version_id: UUID
    graph: EditorGraph


def unsupported_editor() -> ApiError:
    return ApiError(
        409, "editor_unsupported", "Эта версия недоступна для редактирования на полотне"
    )


def build_edge_route(
    start: GraphPoint, waypoints: list[GraphPoint], end: GraphPoint
) -> tuple[GraphPoint, ...]:
    if not waypoints:
        return orthogonal_route(start, end)
    chain = [start, *waypoints, end]
    routed: list[GraphPoint] = [chain[0]]
    for current in chain[1:]:
        prev = routed[-1]
        if abs(prev[0] - current[0]) <= 1e-6 and abs(prev[1] - current[1]) <= 1e-6:
            continue
        if abs(prev[0] - current[0]) > 1e-6 and abs(prev[1] - current[1]) > 1e-6:
            routed.append((current[0], prev[1]))
        routed.append(current)
    if len(routed) == 1:
        routed.append(end)
    return tuple(routed[:64])


def graph_from_scene(scene: Scene) -> EditorGraph:
    if any(edge.source is None or edge.to is None for edge in scene.edges):
        raise unsupported_editor()
    try:
        edges_data = []
        for edge in scene.edges:
            waypoints = list(edge.route[1:-1]) if edge.route and len(edge.route) > 2 else []
            is_manual = bool(
                edge.route
                and len(edge.route) > 2
                and edge.route != orthogonal_route(*edge.points)
            )
            edges_data.append(
                {
                    "id": edge.id,
                    "kind": edge.kind,
                    "from": edge.source.model_dump(),
                    "to": edge.to.model_dump(),
                    "routing": "manual" if is_manual else "auto",
                    "waypoints": waypoints if is_manual else [],
                    "direction": edge.direction,
                    "stroke_width": int(edge.stroke_width)
                    if edge.stroke_width in {1, 2, 3, 4}
                    else 2,
                    "line_style": edge.line_style or "solid",
                }
            )
        return EditorGraph.model_validate(
            {
                "viewport": scene.viewport,
                "nodes": [
                    dict(
                        zip(
                            ("x", "y", "width", "height"),
                            node.rendered_bounds,
                            strict=True,
                        )
                    )
                    | {
                        "id": node.id,
                        "kind": node.kind,
                        "tag": node.tag_raw,
                        "label": node.label_position,
                    }
                    for node in scene.nodes
                ],
                "edges": edges_data,
            }
        )
    except ValidationError as error:
        raise unsupported_editor() from error


def scene_for_graph(graph: EditorGraph, previous: Scene | None) -> Scene:
    fills = (
        {(node.id, node.kind): node.fill for node in previous.nodes} if previous else {}
    )
    nodes = [
        Node(
            id=node.id,
            kind=node.kind,
            ugo_id=node.component_id or CATALOG[node.kind].ugo_id,
            tag_raw=node.tag,
            body_bounds=(
                node.bounds
                if node.kind == "column"
                and (node.component_id in {None, CATALOG["column"].ugo_id})
                and not node.is_custom
                else None
            ),
            rendered_bounds=node.bounds,
            fill=fills.get((node.id, node.kind)),
            label_position=node.label,
            ports=node_ports(node),
            evidence=[],
        )
        for node in graph.nodes
    ]
    ports = {(node.id, port.id): port.point for node in nodes for port in node.ports}
    edges = []
    for edge in graph.edges:
        start_pt = ports[edge.source.node_id, edge.source.port_id]
        end_pt = ports[edge.to.node_id, edge.to.port_id]
        direction = edge.direction or ("forward" if edge.kind == "process_flow" else "none")
        route = build_edge_route(
            start_pt, edge.waypoints if edge.routing == "manual" else [], end_pt
        )
        edges.append(
            Edge(
                id=edge.id,
                kind=edge.kind,
                source=Endpoint(**edge.source.model_dump()),
                to=Endpoint(**edge.to.model_dump()),
                direction=direction,
                points=(start_pt, end_pt),
                route=route,
                stroke_width=edge.stroke_width,
                line_style=edge.line_style,
                evidence=[],
            )
        )
    scene = Scene(viewport=graph.viewport, nodes=nodes, edges=edges)
    if previous:
        scene.scope = previous.scope
    return scene


def changed_fields(before: Scene | None, after: Scene) -> list[tuple[str, str]]:
    if before is None:
        return []
    current = {node.id: node for node in after.nodes}
    fields = []
    for node in before.nodes:
        new = current.get(node.id)
        if new is None or new.kind != node.kind:
            fields.extend(
                (node.id, field)
                for field in ("body_position", "body_size", "label_position", "fill")
            )
            continue
        if node.rendered_bounds[:2] != new.rendered_bounds[:2]:
            fields.append((node.id, "body_position"))
        if node.rendered_bounds[2:] != new.rendered_bounds[2:]:
            fields.append((node.id, "body_size"))
        if node.label_position != new.label_position:
            fields.append((node.id, "label_position"))
        if node.fill != new.fill:
            fields.append((node.id, "fill"))
    return fields


_OBJECT_ID_CLEAN = re.compile(r"[^A-Za-z0-9_-]+")
_TAG_CLEAN = re.compile(r"[^A-Za-zА-Яа-яЁё0-9_-]+")
_OBJECT_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
_TAG_RE = re.compile(r"^[A-Za-zА-Яа-яЁё0-9_-]{1,32}$")


def _unique_object_id(raw: str, prefix: str, used: set[str]) -> str:
    base = raw if _OBJECT_ID_RE.fullmatch(raw) else _OBJECT_ID_CLEAN.sub("-", raw).strip("-")
    if not base or not base[0].isascii() or not base[0].isalpha():
        base = f"{prefix}{base}" if base else prefix
    candidate = base[:64]
    index = 2
    while candidate in used:
        suffix = f"_{index}"
        candidate = f"{base[: 64 - len(suffix)]}{suffix}"
        index += 1
    used.add(candidate)
    return candidate


def _valid_tag(raw: str | None, fallback: str) -> str:
    if raw is not None:
        stripped = raw.strip()
        if _TAG_RE.fullmatch(stripped):
            return stripped
        cleaned = _TAG_CLEAN.sub("-", stripped).strip("-")
        if cleaned:
            return cleaned[:32]
    cleaned_fallback = _TAG_CLEAN.sub("-", fallback).strip("-")
    return (cleaned_fallback or "OBJ")[:32]


def _lookup_component(db: DB, ugo_id: str | None):
    if not ugo_id:
        return None
    from .custom_components import BUILTIN_MAP, ComponentDefinition

    if ugo_id in BUILTIN_MAP:
        return BUILTIN_MAP[ugo_id]
    row = db.execute(
        "SELECT data FROM custom_components WHERE id = ?", (ugo_id,)
    ).fetchone()
    return ComponentDefinition.model_validate_json(row[0]) if row else None


def _editor_graph_from_uploaded_scene(db: DB, scene: Scene) -> EditorGraph:
    vx, vy, vw, vh = scene.viewport
    vw = max(vw, 0.004)
    vh = max(vh, 0.004)
    viewport: GraphBounds = (vx, vy, vw, vh)

    used_ids: set[str] = set()
    node_id_map: dict[str, str] = {}
    graph_nodes: list[GraphNode] = []

    for index, node in enumerate(scene.nodes, 1):
        nid = _unique_object_id(node.id, "n", used_ids)
        node_id_map[node.id] = nid

        bx, by, bw, bh = node.rendered_bounds
        nx = min(max(bx, vx), vx + vw - 0.002)
        ny = min(max(by, vy), vy + vh - 0.002)
        nw = min(max(bw, 0.002), vx + vw - nx)
        nh = min(max(bh, 0.002), vy + vh - ny)

        comp = _lookup_component(db, node.ugo_id)
        is_custom_ugo = (
            node.ugo_id is not None and node.ugo_id != CATALOG[node.kind].ugo_id
        )
        custom_ports: list[GraphPortSpec] | None = None
        svg_markup: str | None = None
        component_id: str | None = None

        if is_custom_ugo:
            component_id = node.ugo_id
            svg_markup = comp.svg_markup if comp else None
            port_kinds = (
                {p.id: p.kind for p in comp.ports} if comp is not None else {}
            )
            if node.ports:
                custom_ports = [
                    GraphPortSpec(
                        id=p.id,
                        rx=min(max((p.point[0] - bx) / max(bw, 1e-6), 0.0), 1.0),
                        ry=min(max((p.point[1] - by) / max(bh, 1e-6), 0.0), 1.0),
                        kind=port_kinds.get(p.id, "process"),
                    )
                    for p in node.ports
                ]
        elif CATALOG[node.kind].element == "circle" and abs(nw - nh) > 1e-6:
            size = max(min(nw, nh), 0.002)
            cx = nx + nw / 2.0
            cy = ny + nh / 2.0
            nx = min(max(cx - size / 2.0, vx), vx + vw - size)
            ny = min(max(cy - size / 2.0, vy), vy + vh - size)
            nw = size
            nh = size

        label = (
            node.label_position
            if node.label_position is not None and on_canvas(node.label_position, viewport)
            else None
        )
        graph_nodes.append(
            GraphNode(
                id=nid,
                kind=node.kind,
                x=nx,
                y=ny,
                width=nw,
                height=nh,
                tag=_valid_tag(node.tag_raw, node.id or f"OBJ-{index}"),
                label=label,
                component_id=component_id,
                custom_ports=custom_ports,
                svg_markup=svg_markup,
            )
        )

    node_map = {node.id: node for node in graph_nodes}
    port_points = {
        node.id: {port.id: port.point for port in node_ports(node)}
        for node in graph_nodes
    }
    graph_edges: list[GraphEdge] = []
    relations: set[tuple[str, str, str]] = set()

    for edge in scene.edges:
        if edge.source is None or edge.to is None:
            continue
        src_id = node_id_map.get(edge.source.node_id)
        dst_id = node_id_map.get(edge.to.node_id)
        if src_id is None or dst_id is None or src_id == dst_id:
            continue
        relation = (edge.kind, src_id, dst_id)
        if relation in relations:
            continue

        waypoints = (
            list(edge.route[1:-1]) if edge.route and len(edge.route) > 2 else []
        )
        is_manual = bool(
            waypoints
            and len(waypoints) <= 30
            and edge.route != orthogonal_route(*edge.points)
            and all(on_canvas(pt, viewport) for pt in waypoints)
        )
        candidate = GraphEdge(
            id=_unique_object_id(edge.id, "e", used_ids),
            kind=edge.kind,
            source=GraphEndpoint(node_id=src_id, port_id=edge.source.port_id),
            to=GraphEndpoint(node_id=dst_id, port_id=edge.to.port_id),
            routing="manual" if is_manual else "auto",
            waypoints=waypoints if is_manual else [],
            direction=edge.direction,
            stroke_width=(
                int(edge.stroke_width) if edge.stroke_width in {1, 2, 3, 4} else 2
            ),
            line_style=edge.line_style or "solid",
        )
        try:
            src_port, dst_port = validate_edge_ports(
                candidate, node_map[src_id], node_map[dst_id]
            )
        except ValueError:
            continue
        if (candidate.source.port_id, candidate.to.port_id) != (src_port, dst_port):
            continue
        if port_points[src_id][src_port] == port_points[dst_id][dst_port]:
            continue
        relations.add(relation)
        graph_edges.append(candidate)

    return EditorGraph(viewport=viewport, nodes=graph_nodes, edges=graph_edges)


class GraphEditing:
    def __init__(self, store: WorkspaceStore):
        self.store = store
        with self.store.connect() as db, db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS editor_graphs(
                    version_id TEXT PRIMARY KEY REFERENCES versions(id),
                    data TEXT NOT NULL
                )
            """)

    def get(self, version_id: UUID) -> EditorGraph:
        with self.store.connect() as db:
            version = require(db, "versions", version_id, Version)
            self.require_editable(db, version)
            row = self.stored_graph(db, version.id)
        self.store.source(version)
        if row is not None:
            return EditorGraph.model_validate_json(row[0])
        return graph_from_scene(self.store.scene(version))

    def create(self, project_id: UUID, body: GraphCreate, key: str) -> Version:
        with self.store.write() as (db, published):
            require(db, "projects", project_id, Project)

            def create() -> Version:
                return self.publish(
                    db,
                    published,
                    EditorGraph(viewport=VIEWPORT, nodes=[], edges=[]),
                    project_id=project_id,
                    document_id=uuid4(),
                    name=body.name,
                )

            return idempotent(
                db, f"{project_id}:editor:create", key, encode(body), Version, create
            )

    def save(self, document_id: UUID, body: GraphSave, key: str) -> Version:
        with self.store.write() as (db, published):
            document = require(db, "documents", document_id, Document)

            def save() -> Version:
                if body.expected_version_id != document.current_version_id:
                    raise ApiError(
                        409,
                        "version_conflict",
                        "У документа уже другая текущая версия",
                        details=[
                            {"current_version_id": str(document.current_version_id)}
                        ],
                    )
                current = require(db, "versions", body.expected_version_id, Version)
                self.require_editable(db, current)
                self.store.source(current)
                return self.publish(
                    db,
                    published,
                    body.graph,
                    project_id=document.project_id,
                    document_id=document.id,
                    parent=current,
                )

            return idempotent(
                db, f"{document_id}:editor:save", key, encode(body), Version, save
            )

    def snapshot(self, document_id: UUID, body: GraphSave, key: str) -> Version:
        with self.store.write() as (db, published):
            document = require(db, "documents", document_id, Document)
            return self._create_snapshot(db, published, document, body, key)

    def snapshot_for_version(
        self,
        base_version_id: UUID,
        graph: EditorGraph,
        key: str,
        *,
        project_id: UUID | None = None,
    ) -> Version:
        with self.store.write() as (db, published):
            base = require(db, "versions", base_version_id, Version)
            document = require(db, "documents", base.document_id, Document)
            if project_id is not None and document.project_id != project_id:
                raise ApiError(404, "not_found", "Версия недоступна в этом проекте")
            return self._create_snapshot(
                db,
                published,
                document,
                GraphSave(expected_version_id=base_version_id, graph=graph),
                key,
            )

    def _create_snapshot(
        self,
        db: DB,
        published: list[Path],
        document: Document,
        body: GraphSave,
        key: str,
    ) -> Version:
        def create() -> Version:
            base = require(db, "versions", body.expected_version_id, Version)
            if base.document_id != document.id:
                raise ApiError(
                    404, "not_found", "Исходная версия не принадлежит этому листу"
                )
            self.require_editable(db, base)
            self.store.source(base)
            return self.publish(
                db,
                published,
                body.graph,
                project_id=document.project_id,
                document_id=document.id,
                parent=base,
                origin="snapshot",
                advance_current=False,
            )

        return idempotent(
            db, f"{document.id}:editor:snapshot", key, encode(body), Version, create
        )

    @staticmethod
    def stored_graph(db: DB, version_id: UUID) -> tuple[str] | None:
        return db.execute(
            "SELECT data FROM editor_graphs WHERE version_id = ?", (str(version_id),)
        ).fetchone()

    def require_editable(self, db: DB, version: Version) -> None:
        if version.source_artifact.media_type != SVG:
            raise unsupported_editor()
        root = version
        while root.parent_id is not None:
            root = require(db, "versions", root.parent_id, Version)
        if root.origin != "generated" and self.stored_graph(db, root.id) is None:
            raise unsupported_editor()

    def convert_to_editor(
        self, version_id: UUID, key: str, *, name: str | None = None
    ) -> Version:
        """Преобразует загруженный SVG-документ в новый редактируемый документ."""
        with self.store.write() as (db, published):
            source_version = require(db, "versions", version_id, Version)
            if source_version.source_artifact.media_type != SVG:
                raise unsupported_editor()
            source_doc = require(db, "documents", source_version.document_id, Document)
            self.store.source(source_version)
            target_name = name or (
                source_doc.name
                if source_doc.name.endswith("(редактор)")
                else f"{source_doc.name[:109]} (редактор)"
            )

            def convert() -> Version:
                scene = self.store.scene(source_version)
                graph = _editor_graph_from_uploaded_scene(db, scene)
                return self.publish(
                    db,
                    published,
                    graph,
                    project_id=source_doc.project_id,
                    document_id=uuid4(),
                    name=target_name,
                    origin="manual",
                )

            return idempotent(
                db,
                f"{version_id}:editor:to-editor",
                key,
                json.dumps({"name": name}),
                Version,
                convert,
            )

    def publish(
        self,
        db: DB,
        published: list[Path],
        graph: EditorGraph,
        *,
        project_id: UUID,
        document_id: UUID,
        name: str | None = None,
        parent: Version | None = None,
        origin: Literal["manual", "snapshot"] = "manual",
        advance_current: bool = True,
    ) -> Version:
        previous = self.store.scene(parent) if parent else None
        planned = scene_for_graph(graph, previous)
        custom_markups = {
            node.id: node.svg_markup
            for node in graph.nodes
            if node.svg_markup is not None
        }
        artifact_id = uuid4()
        with self.store.stage(
            export_svg(
                planned,
                orthogonal_edges=True,
                custom_markups=custom_markups or None,
            ),
            SVG,
        ) as (
            staging,
            saved,
        ):
            actual = observe_svg(saved, artifact_id)
            if [(node.id, node.tag_raw) for node in actual.nodes] != [
                (node.id, node.tag) for node in graph.nodes
            ] or [(edge.id, edge.source, edge.to) for edge in actual.edges] != [
                (edge.id, edge.source, edge.to) for edge in planned.edges
            ]:
                raise ApiError(
                    422,
                    "editor_geometry",
                    "Геометрия листа не сохраняет все объекты и привязки",
                )
            version, serialized = self.store.version_record(
                id=uuid4(),
                document_id=document_id,
                parent_id=parent.id if parent else None,
                origin=origin,
                artifact_id=artifact_id,
                source=saved,
                media=SVG,
                scene=actual,
            )
            self.store.publish(
                db,
                published,
                staging,
                version,
                serialized,
                project_id=project_id,
                name=name,
                fields=changed_fields(previous, actual),
                advance_current=advance_current,
            )
            db.execute(
                "INSERT INTO editor_graphs VALUES (?, ?)",
                (str(version.id), encode(graph)),
            )
            return version
