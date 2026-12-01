from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from uuid import uuid4
from xml.etree import ElementTree as ET

from pydantic import ValidationError

from backend.errors import ApiError
from backend.store import Store
from backend.workspace_commands import WorkspaceCommands
from backend.workspace_contracts import ChatInput, ProjectInput
from backend.workspace_editing import ManualInput, WorkspaceEditing
from backend.workspace_store import WorkspaceStore

DEMO = Path(__file__).resolve().parents[1] / "fixtures/demo-1/column-100x40.svg"
NODES = [
    {
        "id": "col",
        "kind": "column",
        "x": 80,
        "y": 90,
        "width": 50,
        "height": 150,
        "tag": "K-101",
    },
    {
        "id": "pump",
        "kind": "pump",
        "x": 300,
        "y": 240,
        "width": 60,
        "height": 60,
        "tag": "P-101",
        "label": [350, 220],
    },
    {
        "id": "sensor",
        "kind": "level_indicator",
        "x": 300,
        "y": 110,
        "width": 60,
        "height": 60,
        "tag": "L-101",
    },
]
EDGES = [
    {
        "id": "flow",
        "kind": "process_flow",
        "from": {"node_id": "col", "port_id": "out"},
        "to": {"node_id": "pump", "port_id": "in"},
    },
    {
        "id": "sensor-link",
        "kind": "instrument_attachment",
        "from": {"node_id": "col", "port_id": "level-tap"},
        "to": {"node_id": "sensor", "port_id": "signal"},
    },
]


def graph_data():
    return deepcopy({"viewport": [0, 0, 960, 600], "nodes": NODES, "edges": EDGES})


class WorkspaceGraphTests(TestCase):
    def setUp(self):
        from backend.workspace_graph import GraphCreate, GraphEditing

        self.directory = Path(self.enterContext(TemporaryDirectory()))
        self.store = WorkspaceStore(Store(self.directory))
        self.commands = WorkspaceCommands(self.store, cloud_mode=False)
        self.editing = GraphEditing(self.store)
        self.project = self.commands.create_project(
            ProjectInput(name="Участок"), "project"
        )
        self.create = GraphCreate(name="Контур")

    def test_graph_round_trip_publishes_auditable_svg_and_preserves_earlier_version(
        self,
    ):
        from backend.workspace_graph import GraphEditing, GraphSave

        first = self.editing.create(self.project.id, self.create, "create")
        before = self.store.source(first)
        request = GraphSave(expected_version_id=first.id, graph=graph_data())
        saved = self.editing.save(first.document_id, request, "save")
        reopened = GraphEditing(WorkspaceStore(Store(self.directory)))
        self.assertEqual(reopened.get(saved.id), request.graph)
        self.assertEqual(reopened.get(first.id).nodes, [])
        self.assertEqual(self.store.source(first), before)
        self.assertEqual(saved.parent_id, first.id)
        self.assertEqual(saved.document_id, first.document_id)
        self.assertEqual(
            self.commands.document(first.document_id).current_version_id, saved.id
        )

        scene = self.store.scene(saved)
        self.assertEqual(
            [node.label_position for node in scene.nodes],
            [(105, 165), (350, 220), (330, 140)],
        )
        flow, link = scene.edges
        self.assertEqual(
            (flow.source.port_id, flow.to.port_id, flow.direction),
            ("out", "in", "forward"),
        )
        self.assertEqual(
            (link.source.port_id, link.to.port_id), ("level-tap", "signal")
        )
        self.assertEqual(flow.points, ((130, 165), (300, 270)))
        self.assertEqual(flow.evidence[0].bbox, (130, 165, 170, 105))
        drawing = ET.fromstring(self.store.source(saved))
        plotted = next(element for element in drawing if element.get("id") == "flow")
        points = [
            tuple(map(float, pair.split(",")))
            for pair in plotted.attrib["points"].split()
        ]
        self.assertEqual(points, [(130, 165), (215, 165), (215, 270), (300, 270)])

    def test_save_replays_an_idempotent_request_and_rejects_stale_version(self):
        from backend.workspace_graph import GraphSave

        first = self.editing.create(self.project.id, self.create, "create")
        self.assertEqual(
            self.editing.create(self.project.id, self.create, "create"), first
        )
        request = GraphSave(expected_version_id=first.id, graph=graph_data())
        saved = self.editing.save(first.document_id, request, "save")
        self.assertEqual(self.editing.save(first.document_id, request, "save"), saved)
        with self.assertRaises(ApiError) as raised:
            self.editing.save(first.document_id, request, "another-save")
        self.assertEqual(
            (raised.exception.status, raised.exception.code), (409, "version_conflict")
        )
        self.assertEqual(
            raised.exception.details, [{"current_version_id": str(saved.id)}]
        )

    def test_backend_validates_graph_topology_and_bounds(self):
        from backend.workspace_graph import EditorGraph

        def rewire(data):
            data["edges"][0]["from"]["port_id"] = "in"

        def change_instrument(data):
            data["edges"][1]["to"] = {"node_id": "pump", "port_id": "attachment"}

        def duplicate_id(data):
            data["edges"][0]["id"] = "col"

        def leave_canvas(data):
            data["nodes"][1]["x"] = 950

        def distort_circle(data):
            data["nodes"][1]["width"] = 61

        for mutation in (
            rewire,
            change_instrument,
            duplicate_id,
            leave_canvas,
            distort_circle,
        ):
            with self.subTest(mutation=mutation.__name__):
                data = graph_data()
                mutation(data)
                with self.assertRaises(ValidationError):
                    EditorGraph.model_validate(data)

    def test_generated_and_native_descendants_remain_editable_after_manual_changes(
        self,
    ):
        from backend.contracts import Intent
        from backend.generation import make_generation_scene
        from backend.svg import export_svg, observe_svg
        from backend.workspace_graph import GraphSave

        artifact_id = uuid4()
        intent = Intent(
            id=uuid4(),
            source="demo_parser",
            text="Колонна и насос",
            objects=[{"id": "col", "kind": "column", "tag": "K-101"}],
            links=[],
        )
        source_bytes = export_svg(make_generation_scene(intent, artifact_id))
        with self.store.stage(source_bytes, "image/svg+xml") as (staging, source):
            scene = observe_svg(source, artifact_id)
            first, serialized = self.store.version_record(
                id=uuid4(),
                document_id=uuid4(),
                parent_id=None,
                origin="generated",
                media="image/svg+xml",
                artifact_id=artifact_id,
                source=source,
                scene=scene,
            )
            with self.store.write() as (db, published):
                self.store.publish(
                    db,
                    published,
                    staging,
                    first,
                    serialized,
                    project_id=self.project.id,
                    name="Генерация",
                )
        graph = self.editing.get(first.id)
        self.assertGreater(len(graph.nodes), 0)
        node_id = graph.nodes[0].id
        changed = WorkspaceEditing(self.store).manual(
            first.document_id,
            ManualInput(
                expected_version_id=first.id,
                operations=[
                    {"target_id": node_id, "field": "fill", "value": "muted_blue"}
                ],
            ),
            "manual",
        )
        saved = self.editing.save(
            first.document_id,
            GraphSave(
                expected_version_id=changed.id,
                graph=self.editing.get(changed.id),
            ),
            "graph",
        )
        self.assertEqual(self.store.scene(saved).nodes[0].fill, "#dbeafe")

        native = self.editing.create(self.project.id, self.create, "create-native")
        saved = self.editing.save(
            native.document_id,
            GraphSave(expected_version_id=native.id, graph=graph_data()),
            "layout",
        )
        moved = WorkspaceEditing(self.store).manual(
            native.document_id,
            ManualInput(
                expected_version_id=saved.id,
                operations=[
                    {"target_id": "col", "field": "body_position", "value": [100, 100]}
                ],
            ),
            "move",
        )
        self.assertEqual(self.editing.get(moved.id).edges[0].source.port_id, "out")
        self.assertEqual(self.store.scene(moved).edges[0].points[0], (150, 175))

    def test_uploaded_svg_is_unsupported_even_after_low_level_edit(self):
        chat = self.commands.create_chat(
            self.project.id, ChatInput(title="Исходник"), "chat"
        )
        upload = self.commands.upload(
            chat.id, DEMO.read_bytes(), "image/svg+xml", "input.svg", None, "upload"
        )
        node_id = self.store.scene(upload.version).nodes[0].id
        changed = WorkspaceEditing(self.store).manual(
            upload.document.id,
            ManualInput(
                expected_version_id=upload.version.id,
                operations=[
                    {"target_id": node_id, "field": "fill", "value": "muted_blue"}
                ],
            ),
            "manual",
        )
        for version in (upload.version, changed):
            with (
                self.subTest(origin=version.origin),
                self.assertRaises(ApiError) as raised,
            ):
                self.editing.get(version.id)
            self.assertEqual(
                (raised.exception.status, raised.exception.code),
                (409, "editor_unsupported"),
            )

    def test_manual_waypoints_branching_crossing_and_styles_round_trip(self):
        from backend.svg import SVG_NS, observe_svg
        from backend.workspace_graph import GraphEditing, GraphSave

        first = self.editing.create(self.project.id, self.create, "create-style")
        data = {
            "viewport": [0, 0, 960, 600],
            "nodes": [
                {"id": "col", "kind": "column", "x": 80, "y": 100, "width": 40, "height": 120, "tag": "K-1"},
                {"id": "v1", "kind": "vessel", "x": 320, "y": 80, "width": 100, "height": 80, "tag": "V-1"},
                {"id": "v2", "kind": "vessel", "x": 320, "y": 240, "width": 100, "height": 80, "tag": "V-2"},
                {"id": "p1", "kind": "pump", "x": 200, "y": 260, "width": 60, "height": 60, "tag": "P-1"},
            ],
            "edges": [
                {
                    "id": "branch_1",
                    "kind": "process_flow",
                    "from": {"node_id": "col", "port_id": "out"},
                    "to": {"node_id": "v1", "port_id": "in"},
                    "routing": "manual",
                    "waypoints": [[210, 160], [210, 120]],
                    "direction": "both",
                    "stroke_width": 3,
                    "line_style": "dashed",
                },
                {
                    "id": "branch_2",
                    "kind": "process_flow",
                    "from": {"node_id": "col", "port_id": "out"},
                    "to": {"node_id": "v2", "port_id": "in"},
                    "routing": "manual",
                    "waypoints": [[210, 160], [210, 280]],
                    "direction": "backward",
                    "stroke_width": 1,
                    "line_style": "dotted",
                },
                {
                    "id": "cross_edge",
                    "kind": "process_flow",
                    "from": {"node_id": "p1", "port_id": "out"},
                    "to": {"node_id": "v1", "port_id": "in"},
                    "routing": "manual",
                    "waypoints": [[280, 290], [280, 120]],
                    "direction": "none",
                    "stroke_width": 4,
                    "line_style": "solid",
                },
            ],
        }
        request = GraphSave(expected_version_id=first.id, graph=data)
        saved = self.editing.save(first.document_id, request, "save-style")
        reopened = GraphEditing(WorkspaceStore(Store(self.directory))).get(saved.id)
        self.assertEqual(reopened, request.graph)

        svg_bytes = self.store.source(saved)
        observed = observe_svg(svg_bytes, uuid4())
        b1 = next(e for e in observed.edges if e.id == "branch_1")
        b2 = next(e for e in observed.edges if e.id == "branch_2")
        self.assertEqual(b1.route, ((120.0, 160.0), (210.0, 160.0), (210.0, 120.0), (320.0, 120.0)))
        self.assertEqual((b1.direction, b1.stroke_width, b1.line_style), ("both", 3.0, "dashed"))
        self.assertEqual((b2.direction, b2.stroke_width, b2.line_style), ("backward", 1.0, "dotted"))

        root = ET.fromstring(svg_bytes)
        junction_circles = [
            el for el in root.findall(f"{{{SVG_NS}}}circle") if "data-role" not in el.attrib
        ]
        self.assertTrue(
            any((float(el.attrib["cx"]), float(el.attrib["cy"])) == (210.0, 160.0) for el in junction_circles)
        )
        plotted = next(el for el in root if el.get("id") == "branch_1")
        self.assertEqual(plotted.attrib["stroke-dasharray"], "6 4")
        self.assertEqual(plotted.attrib["stroke-width"], "3")

    def test_snapshot_preserves_current_version_and_history(self):
        from backend.workspace_contracts import Document
        from backend.workspace_graph import GraphSave
        from backend.workspace_store import require

        created = self.editing.create(self.project.id, self.create, "create-snap")
        v1 = self.editing.save(
            created.document_id,
            GraphSave(expected_version_id=created.id, graph=graph_data()),
            "save-v1",
        )
        modified = graph_data()
        modified["nodes"][0]["width"] = 80
        snap = self.editing.snapshot(
            created.document_id,
            GraphSave(expected_version_id=v1.id, graph=modified),
            "snap-1",
        )
        self.assertEqual(snap.origin, "snapshot")
        self.assertEqual(snap.parent_id, v1.id)
        with self.store.connect() as db:
            doc = require(db, "documents", created.document_id, Document)
        self.assertEqual(doc.current_version_id, v1.id)
        user_versions = self.commands.versions(created.document_id, 25, None)
        self.assertEqual([item.id for item in user_versions], [v1.id, created.id])
        all_versions = self.commands.versions(
            created.document_id, 25, None, include_snapshots=True
        )
        self.assertEqual(
            [item.id for item in all_versions], [snap.id, v1.id, created.id]
        )
        self.assertEqual(self.editing.get(v1.id).nodes[0].width, 50)
        self.assertEqual(self.editing.get(snap.id).nodes[0].width, 80)
