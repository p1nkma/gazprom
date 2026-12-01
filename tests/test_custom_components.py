import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4
from xml.etree import ElementTree as ET

from fastapi.testclient import TestClient

from backend.api import create_app
from backend.svg import SVG_NS, observe_svg

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


class CustomComponentsAndToEditorTests(TestCase):
    def setUp(self):
        self.directory = self.enterContext(TemporaryDirectory())

    def client(self) -> TestClient:
        env = {
            "CASE8_DATA_DIR": self.directory,
            "CASE8_HTTP_PASSWORD": "",
            "CASE8_MODEL_PROVIDER": "demo_parser",
        }
        with patch.dict(os.environ, env):
            return TestClient(create_app(), base_url="http://testserver/api/v1/")

    def post(self, client: TestClient, path: str, expected: int, *, key: str | None = None, **kwargs):
        headers = {"Idempotency-Key": key} if key else {"Idempotency-Key": str(uuid4())}
        response = client.post(path, headers=headers, **kwargs)
        self.assertEqual(response.status_code, expected, response.text)
        return response.json()

    def open_workspace(self, client: TestClient) -> tuple[str, str]:
        project = self.post(client, "projects", 201, json={"name": "Цех ЭЛОУ-АВТ"})["id"]
        chat = self.post(client, f"projects/{project}/chats", 201, json={"title": "Схема"})["id"]
        return project, chat

    def test_builtin_components_include_corporate_and_extended_library_without_changing_demo_catalog(self):
        with self.client() as client:
            demo_catalog = client.get("profiles/demo-1/catalog").json()
            self.assertEqual(
                {entry["kind"] for entry in demo_catalog["entries"]},
                {"column", "vessel", "pump", "level_indicator", "pressure_indicator"},
            )

            items = client.get("components").json()
            corporate = [item for item in items if item["origin"] == "corporate"]
            library = [item for item in items if item["origin"] == "library"]
            self.assertEqual(
                {item["id"] for item in corporate},
                {
                    "edu.column.v1",
                    "edu.vessel.v1",
                    "edu.pump.v1",
                    "edu.level-indicator.v1",
                    "edu.pressure-indicator.v1",
                },
            )
            self.assertEqual(
                {item["id"] for item in library},
                {
                    "edu.hx.v1",
                    "edu.filter.v1",
                    "edu.cv.v1",
                    "edu.v.1",
                    "edu.mixer.v1",
                    "edu.sep.v1",
                    "edu.reactor.v1",
                    "edu.cond.v1",
                    "edu.evap.v1",
                    "edu.comp.v1",
                },
            )
            self.assertTrue(all(item["readonly"] for item in [*corporate, *library]))
            self.assertTrue(all(item["svg_markup"] and item["ports"] for item in [*corporate, *library]))
            self.assertEqual(
                len(client.get("components", params={"category": "Арматура"}).json()),
                2,
            )

    def test_readonly_components_reject_patch_and_delete(self):
        with self.client() as client:
            for comp_id in ("edu.column.v1", "edu.hx.v1"):
                patched = client.patch(f"components/{comp_id}", json={"name": "Другое имя"})
                self.assertEqual(patched.status_code, 403, patched.text)
                self.assertEqual(patched.json()["code"], "component_readonly")

                deleted = client.delete(f"components/{comp_id}")
                self.assertEqual(deleted.status_code, 403, deleted.text)
                self.assertEqual(deleted.json()["code"], "component_readonly")

    def test_clone_patch_and_delete_user_component_preserves_original(self):
        with self.client() as client:
            cloned = self.post(
                client,
                "components/edu.hx.v1/clone",
                201,
                json={"name": "Теплообменник Т-101"},
            )
            self.assertEqual(cloned["origin"], "user")
            self.assertFalse(cloned["readonly"])
            self.assertEqual(cloned["derived_from_id"], "edu.hx.v1")
            self.assertEqual(cloned["name"], "Теплообменник Т-101")

            updated = client.patch(
                f"components/{cloned['id']}",
                json={
                    "name": "Теплообменник Т-101А",
                    "bounds": [0, 0, 120, 60],
                    "fill": "#dbeafe",
                },
            )
            self.assertEqual(updated.status_code, 200, updated.text)
            body = updated.json()
            self.assertEqual(body["bounds"], [0.0, 0.0, 120.0, 60.0])
            self.assertEqual(body["fill"], "#dbeafe")
            # Порты масштабированы пропорционально новым границам
            out_port = next(p for p in body["ports"] if p["id"] == "out")
            self.assertEqual(out_port["point"], [120.0, 30.0])

            # Исходный библиотечный компонент не изменился
            library = next(item for item in client.get("components").json() if item["id"] == "edu.hx.v1")
            self.assertEqual(library["name"], "Теплообменник")
            self.assertEqual(library["bounds"], [0.0, 0.0, 80.0, 60.0])

            deleted = client.delete(f"components/{cloned['id']}")
            self.assertEqual(deleted.status_code, 200, deleted.text)
            self.assertTrue(deleted.json()["deleted"])
            self.assertEqual(client.patch(f"components/{cloned['id']}", json={"name": "X"}).status_code, 404)

    def test_create_component_with_sanitized_svg_import(self):
        raw_svg = """
        <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 40 40">
          <script>alert("xss")</script>
          <foreignObject x="0" y="0" width="20" height="20"><div>bad</div></foreignObject>
          <a href="javascript:alert(1)"><rect x="2" y="2" width="10" height="10"/></a>
          <g onclick="steal()">
            <ellipse cx="20" cy="20" rx="15" ry="10" fill="#e0f0f5" stroke="#253046" onload="bad()"/>
            <path d="M5 20 L35 20" stroke="#253046" stroke-width="2" xlink:href="http://evil"/>
            <polygon points="10,10 30,20 10,30" fill="#253046"/>
          </g>
        </svg>
        """
        with self.client() as client:
            created = self.post(
                client,
                "components",
                201,
                key="svg-import-1",
                json={
                    "name": "Собственный аппарат",
                    "category": "Аппараты",
                    "base_kind": "pump",
                    "bounds": [0, 0, 90, 60],
                    "svg_import": raw_svg,
                    "ports": [
                        {"id": "p_in", "name": "Вход", "point": [0, 30], "direction": "in", "kind": "process"},
                        {"id": "p_out", "name": "Выход", "point": [90, 30], "direction": "out", "kind": "process"},
                        {"id": "ctrl", "name": "КИП", "point": [45, 0], "direction": "control", "kind": "instrument"},
                    ],
                },
            )
            replayed = self.post(
                client,
                "components",
                201,
                key="svg-import-1",
                json={
                    "name": "Собственный аппарат",
                    "category": "Аппараты",
                    "base_kind": "pump",
                    "bounds": [0, 0, 90, 60],
                    "svg_import": raw_svg,
                    "ports": [
                        {"id": "p_in", "name": "Вход", "point": [0, 30], "direction": "in", "kind": "process"},
                        {"id": "p_out", "name": "Выход", "point": [90, 30], "direction": "out", "kind": "process"},
                        {"id": "ctrl", "name": "КИП", "point": [45, 0], "direction": "control", "kind": "instrument"},
                    ],
                },
            )
            self.assertEqual(created, replayed)
            markup = created["svg_markup"]
            self.assertIn("<ellipse", markup)
            self.assertIn("<path", markup)
            self.assertIn("<polygon", markup)
            for forbidden in ("script", "foreignObject", "onclick", "onload", "href", "javascript"):
                self.assertNotIn(forbidden, markup)

            # Полностью небезопасный SVG без допустимых примитивов отклоняется
            bad = client.post(
                "components",
                json={"name": "Плохой", "svg_import": "<svg><script>alert(1)</script></svg>"},
            )
            self.assertEqual(bad.status_code, 400)
            self.assertEqual(bad.json()["code"], "invalid_svg")

    def test_custom_and_library_components_round_trip_on_editor_canvas_and_svg(self):
        with self.client() as client:
            project, _ = self.open_workspace(client)
            hx = next(item for item in client.get("components").json() if item["id"] == "edu.hx.v1")
            custom = self.post(
                client,
                "components",
                201,
                json={
                    "name": "Аппарат КС",
                    "base_kind": "pump",
                    "bounds": [0, 0, 90, 60],
                    "svg_import": '<svg viewBox="0 0 96 80"><rect x="8" y="10" width="80" height="60" fill="#fef3c7" stroke="#253046"/></svg>',
                    "ports": [
                        {"id": "p_in", "name": "Вход", "point": [0, 30], "direction": "in", "kind": "process"},
                        {"id": "p_out", "name": "Выход", "point": [90, 30], "direction": "out", "kind": "process"},
                        {"id": "ctrl", "name": "КИП", "point": [45, 0], "direction": "control", "kind": "instrument"},
                    ],
                },
            )
            created_doc = self.post(client, f"projects/{project}/editor", 201, json={"name": "Узел с новыми УГО"})
            graph = {
                "viewport": [0, 0, 960, 600],
                "nodes": [
                    {"id": "col", "kind": "column", "x": 60, "y": 100, "width": 40, "height": 120, "tag": "К-101"},
                    {
                        "id": "hx1",
                        "kind": hx["base_kind"],
                        "x": 200,
                        "y": 130,
                        "width": 80,
                        "height": 60,
                        "tag": "Т-101",
                        "component_id": hx["id"],
                        "svg_markup": hx["svg_markup"],
                        "custom_ports": [
                            {
                                "id": p["id"],
                                "rx": p["point"][0] / hx["bounds"][2],
                                "ry": p["point"][1] / hx["bounds"][3],
                                "kind": p["kind"],
                            }
                            for p in hx["ports"]
                        ],
                    },
                    {
                        "id": "u1",
                        "kind": "pump",
                        "x": 380,
                        "y": 130,
                        "width": 90,
                        "height": 60,
                        "tag": "А-101",
                        "component_id": custom["id"],
                        "svg_markup": custom["svg_markup"],
                        "custom_ports": [
                            {"id": "p_in", "rx": 0.0, "ry": 0.5, "kind": "process"},
                            {"id": "p_out", "rx": 1.0, "ry": 0.5, "kind": "process"},
                            {"id": "ctrl", "rx": 0.5, "ry": 0.0, "kind": "instrument"},
                        ],
                    },
                    {"id": "lt1", "kind": "level_indicator", "x": 400, "y": 40, "width": 60, "height": 60, "tag": "LT-101"},
                ],
                "edges": [
                    {
                        "id": "e1",
                        "kind": "process_flow",
                        "from": {"node_id": "col", "port_id": "out"},
                        "to": {"node_id": "hx1", "port_id": "in"},
                    },
                    {
                        "id": "e2",
                        "kind": "process_flow",
                        "from": {"node_id": "hx1", "port_id": "out"},
                        "to": {"node_id": "u1", "port_id": "p_in"},
                    },
                    {
                        "id": "e3",
                        "kind": "instrument_attachment",
                        "from": {"node_id": "u1", "port_id": "ctrl"},
                        "to": {"node_id": "lt1", "port_id": "signal"},
                    },
                ],
            }
            saved = self.post(
                client,
                f"documents/{created_doc['document_id']}/editor",
                201,
                json={"expected_version_id": created_doc["id"], "graph": graph},
            )
            reopened = client.get(f"versions/{saved['id']}/editor").json()
            self.assertEqual([n["component_id"] for n in reopened["nodes"]], [None, "edu.hx.v1", custom["id"], None])

            svg_bytes = client.get(f"versions/{saved['id']}/exports/svg").content
            root = ET.fromstring(svg_bytes)
            visual_groups = [el for el in root.findall(f"{{{SVG_NS}}}g") if el.get("data-ugo-visual") == "true"]
            self.assertEqual(len(visual_groups), 2)

            observed = observe_svg(svg_bytes, uuid4())
            self.assertEqual([n.ugo_id for n in observed.nodes], ["edu.column.v1", "edu.hx.v1", custom["id"], "edu.level-indicator.v1"])
            self.assertEqual(len(observed.edges), 3)
            self.assertTrue(all(e.source is not None and e.to is not None for e in observed.edges))

    def test_convert_uploaded_svg_to_new_editable_document(self):
        with self.client() as client:
            _project, chat = self.open_workspace(client)
            for filename in ("audit/dense/unit-control.svg", "demo-1/column-100x40.svg", "audit/nested-transform.svg"):
                with self.subTest(filename=filename):
                    svg_bytes = (FIXTURES / filename).read_bytes()
                    uploaded = self.post(
                        client,
                        f"chats/{chat}/uploads",
                        201,
                        files={"file": (Path(filename).name, svg_bytes, "image/svg+xml")},
                        data={"synthetic": "true"},
                    )
                    orig_version = uploaded["version"]
                    orig_doc_id = orig_version["document_id"]
                    self.assertEqual(client.get(f"versions/{orig_version['id']}/editor").status_code, 409)

                    converted = self.post(
                        client,
                        f"versions/{orig_version['id']}/to-editor",
                        201,
                        key=f"convert-{filename}",
                        json={"name": f"Редактор {Path(filename).stem}"},
                    )
                    self.assertEqual(
                        self.post(
                            client,
                            f"versions/{orig_version['id']}/to-editor",
                            201,
                            key=f"convert-{filename}",
                            json={"name": f"Редактор {Path(filename).stem}"},
                        ),
                        converted,
                    )
                    self.assertNotEqual(converted["document_id"], orig_doc_id)
                    self.assertIsNone(converted["parent_id"])
                    self.assertEqual(converted["origin"], "manual")

                    # Исходный документ загрузки не изменён
                    orig_doc = client.get(f"documents/{orig_doc_id}").json()
                    self.assertEqual(orig_doc["current_version_id"], orig_version["id"])

                    # Новый документ открывается и сохраняется в редакторе
                    graph = client.get(f"versions/{converted['id']}/editor").json()
                    self.assertGreater(len(graph["nodes"]), 0)
                    graph["nodes"][0]["tag"] = "EDIT-1"
                    saved = self.post(
                        client,
                        f"documents/{converted['document_id']}/editor",
                        201,
                        json={"expected_version_id": converted["id"], "graph": graph},
                    )
                    self.assertEqual(client.get(f"versions/{saved['id']}/editor").json()["nodes"][0]["tag"], "EDIT-1")

            # Растровое изображение не конвертируется
            png_bytes = (FIXTURES / "audit/column-100x40.png").read_bytes()
            png_upload = self.post(
                client,
                f"chats/{chat}/uploads",
                201,
                files={"file": ("col.png", png_bytes, "image/png")},
                data={"synthetic": "true"},
            )
            res = client.post(
                f"versions/{png_upload['version']['id']}/to-editor",
                headers={"Idempotency-Key": "png-conv"},
            )
            self.assertEqual(res.status_code, 409)
            self.assertEqual(res.json()["code"], "editor_unsupported")
