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
    Scene,
    Tag,
    Version,
)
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


class GraphNode(GraphModel):
    id: ObjectId
    kind: Kind
    x: Coordinate
    y: Coordinate
    width: Size
    height: Size
    tag: Tag
    label: GraphPoint | None = None

    @property
    def bounds(self) -> Bounds:
        return self.x, self.y, self.width, self.height

    @model_validator(mode="after")
    def validate_circle(self) -> Self:
        if CATALOG[self.kind].element == "circle" and (
            self.width != self.height or self.width < 0.002
        ):
            raise ValueError("Для круглого УГО нужен одинаковый размер не менее 0,002")
        return self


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
            ports[node.id] = {
                port.id: port.point for port in ports_for(node.kind, node.bounds)
            }

        relations = set()
        for edge in self.edges:
            source, target = nodes.get(edge.source.node_id), nodes.get(edge.to.node_id)
            if source is None or target is None or source.id == target.id:
                raise ValueError(
                    f"Связь {edge.id} должна соединять два разных объекта с листа"
                )
            source_port, target_port = allowed_ports(edge, source, target)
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
            ugo_id=CATALOG[node.kind].ugo_id,
            tag_raw=node.tag,
            body_bounds=node.bounds if node.kind == "column" else None,
            rendered_bounds=node.bounds,
            fill=fills.get((node.id, node.kind)),
            label_position=node.label,
            ports=ports_for(node.kind, node.bounds),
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
        artifact_id = uuid4()
        with self.store.stage(export_svg(planned, orthogonal_edges=True), SVG) as (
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
