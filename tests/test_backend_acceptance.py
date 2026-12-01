import json
import os
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.api import create_app
from backend.errors import ApiError
from backend.model import RasterObservation
from backend.store import Store
from tools.audit_acceptance import evaluate, samples

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


class DemoAuditTests(TestCase):
    def test_repeated_violation_is_a_false_positive(self):
        sample = next(sample for sample in samples() if sample.fault == "ratio")
        persist = Store.persist

        def duplicate_violation(*args):
            result = persist(*args)
            violation = next(f for f in result.report.findings if f.status == "violation")
            result.report.findings.append(violation)
            return result

        with patch("tools.audit_acceptance.samples", return_value=[sample]), patch.object(
            Store, "persist", duplicate_violation
        ):
            results = evaluate()
        metrics = results["splits"][sample.split]
        self.assertEqual((metrics["found"], metrics["false_positives"], metrics["failed"]), (1, 1, 1))
        case, = results["cases"]
        self.assertEqual(case["actual"], case["expected"] * 2)
        self.assertFalse(case["ok"])

    def test_layouts_and_expected_findings(self):
        results = evaluate()
        self.assertEqual(len(results["cases"]), 24)
        self.assertEqual(sum(case["fault"] == "none" for case in results["cases"]), 12)
        for split, metrics in results["splits"].items():
            with self.subTest(split=split):
                failures = [case for case in results["cases"] if case["split"] == split and not case["ok"]]
                self.assertEqual(failures, [])
                self.assertGreater(metrics["expected"], 0)
                self.assertEqual(metrics["expected"], metrics["found"])


class BackendAcceptanceTests(TestCase):
    def setUp(self):
        self.directory = self.enterContext(TemporaryDirectory())

    def client(self, **config):
        env = {
            "CASE8_DATA_DIR": self.directory, "CASE8_HTTP_PASSWORD": "",
            "CASE8_MODEL_PROVIDER": "demo_parser", **config,
        }
        with patch.dict(os.environ, env):
            return TestClient(create_app(), base_url="http://testserver/api/v1/")

    def post(self, client, path, expected, *, key=None, **kwargs):
        response = client.post(path, headers={"Idempotency-Key": key or str(uuid4())}, **kwargs)
        self.assertEqual(response.status_code, expected, response.text)
        return response.json()

    def open_workspace(self, client):
        project = self.post(client, "projects", 201, json={"name": "Учебный участок"})["id"]
        chat = self.post(client, f"projects/{project}/chats", 201, json={"title": "Схема"})["id"]
        return project, chat

    def job(self, client, job_id):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            response = client.get(f"jobs/{job_id}")
            self.assertEqual(response.status_code, 200, response.text)
            result = response.json()
            if result["status"] not in {"queued", "running"}:
                return result
            time.sleep(0.02)
        self.fail(f"Задание {job_id} не завершилось")

    def ref(self, job, kind):
        return next(ref["id"] for ref in job["result_refs"] if ref["kind"] == kind)

    def scene(self, client, version):
        href = version["scene_artifact"]["href"]
        self.assertTrue(href.startswith("/api/v1/"))
        response = client.get(href.removeprefix("/api/v1/"))
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_direct_generation_exports_label_positions(self):
        with self.client() as client:
            intent = json.loads((FIXTURES / "demo-1/intent-k101.json").read_bytes())
            version = self.post(client, "generations", 201, json=intent)["version"]
            nodes = self.scene(client, version)["nodes"]
            self.assertEqual({node["id"]: node["label_position"] for node in nodes}, {
                "k-101": [130, 88], "lt-101": [230, 118],
            })

    def test_clarification_survives_restart_and_first_export_passes(self):
        with self.client() as client:
            project, chat = self.open_workspace(client)
            queued = self.post(client, f"chats/{chat}/generate", 202, json={
                "text": "Две ёмкости и PT-101", "synthetic": True,
            })
            job_id = queued["job_id"]
            question = self.job(client, job_id)
            self.assertEqual(question["status"], "needs_input")
        with self.client() as client:
            self.assertEqual(self.job(client, job_id)["question"], question["question"])
            answer = {"question_id": question["question"]["id"], "answer": "К первой"}
            result = self.post(client, f"jobs/{job_id}/answer", 202, key="answer", json=answer)
            self.assertEqual(self.post(client, f"jobs/{job_id}/answer", 202, key="answer", json=answer), result)
            finished = self.job(client, job_id)
            self.assertEqual(finished["status"], "completed", finished)
            version_id = self.ref(finished, "version")
            report = client.get(f"reports/{self.ref(finished, 'report')}").json()
            self.assertEqual((report["mode"], report["verdict"]), ("first_export", "pass"))
            version = client.get(f"versions/{version_id}").json()
            scene = self.scene(client, version)
            vessels = [node for node in scene["nodes"] if node["kind"] == "vessel"]
            instrument, = [node for node in scene["nodes"] if node["tag_raw"] == "PT-101"]
            attachment, = scene["edges"]
            self.assertEqual(len(vessels), 2)
            self.assertEqual(attachment["from"]["node_id"], vessels[0]["id"])
            self.assertEqual(attachment["to"]["node_id"], instrument["id"])
            self.assertEqual(client.get(f"projects/{project}").json()["documents"][0]["current_version_id"], version_id)

    def test_missing_catalog_type_preserves_unfulfilled_connections(self):
        with self.client() as client:
            _, chat = self.open_workspace(client)
            queued = self.post(client, f"chats/{chat}/generate", 202, json={
                "text": "Ёмкость V-101 -> фильтр F-101 -> насос P-101",
            })
            finished = self.job(client, queued["job_id"])
            self.assertEqual(finished["status"], "partial", finished)
            intent = client.get(f"intents/{self.ref(finished, 'intent')}").json()
            version = client.get(f"versions/{self.ref(finished, 'version')}").json()
            scene = self.scene(client, version)
            self.assertEqual(len(intent["links"]), 2)
            self.assertIn("F-101", {obj["tag"] for obj in intent["objects"]})
            self.assertEqual({node["tag_raw"] for node in scene["nodes"]}, {"V-101", "P-101"})
            self.assertEqual(scene["edges"], [])

    def test_raster_audit_keeps_local_result_and_retries_same_version(self):
        source = (FIXTURES / "audit/column-100x40.png").read_bytes()
        model = self.enterContext(patch("backend.model.infer_image", side_effect=[
            ApiError(429, "model_rate_limited", "Модель временно недоступна"),
            [RasterObservation(kind="column", tag=None, bbox=(20, 20, 40, 100))],
        ]))
        with self.client(CASE8_MODEL_PROVIDER="yandex", YANDEX_FOLDER_ID="test", YANDEX_API_KEY="test") as client:
            _, chat = self.open_workspace(client)
            uploaded = self.post(client, f"chats/{chat}/uploads", 201,
                                 files={"file": ("column.png", source, "image/png")},
                                 data={"synthetic": "true"})
            version_id = uploaded["version"]["id"]
            queued = self.post(client, f"chats/{chat}/audits", 202, json={"version_id": version_id})
            first = self.job(client, queued["job_id"])
            self.assertEqual(first["status"], "partial")
            report = client.get(f"reports/{self.ref(first, 'report')}").json()
            self.assertEqual(report["verdict"], "violations")
            ratio = next(f for f in report["findings"] if f["rule_id"] == "demo.column.min_ratio")
            self.assertEqual(ratio["status"], "violation")
            self.assertEqual(ratio["evidence"][0]["coordinate_space"], "raster_pixels")
            self.assertIsNotNone(ratio["evidence"][0]["bbox"])
            retry = self.post(client, f"jobs/{first['id']}/retry", 202, key="retry")
            self.assertEqual(self.post(client, f"jobs/{first['id']}/retry", 202, key="retry"), retry)
            second = self.job(client, retry["job_id"])
            self.assertEqual((second["status"], second["previous_job_id"]), ("completed", first["id"]))
            self.assertEqual(self.ref(second, "version"), version_id)
            self.assertTrue(all(call.args[1] == source for call in model.call_args_list))
            self.assertEqual(model.call_count, 2)

    def test_catalog_lists_only_available_demo_symbols(self):
        with self.client() as client:
            self.assertEqual(client.get("profiles/official/catalog").status_code, 404)
            profile, = client.get("profiles").json()
            catalog = client.get("profiles/demo-1/catalog").json()
            self.assertEqual(catalog["catalog_version"], profile["catalog_version"])
            entries = catalog["entries"]
            self.assertEqual(len({entry["ugo_id"] for entry in entries}), len(entries))
            self.assertEqual({entry["kind"] for entry in entries}, {
                "column", "vessel", "pump", "level_indicator", "pressure_indicator",
            })
            self.assertTrue(all(entry["source"]["kind"] == "team_demo" and entry["ports"] for entry in entries))

    def test_svg_transform_and_cropped_jpeg_have_distinct_evidence(self):
        with self.client() as client:
            _, chat = self.open_workspace(client)
            for filename, media, rule, status, coordinates, bbox in (
                ("nested-transform.svg", "image/svg+xml", "demo.column.min_ratio",
                 "violation", "svg_viewbox", [110, 28, 40, 100]),
                ("cropped-transition.jpg", "image/jpeg", "demo.frame.navigation_main",
                 "unknown", "raster_pixels", None),
            ):
                with self.subTest(filename=filename):
                    svg_or_raster = (FIXTURES / "audit" / filename).read_bytes()
                    upload = self.post(client, f"chats/{chat}/uploads", 201,
                                       files={"file": (filename, svg_or_raster, media)},
                                       data={"synthetic": "true"})
                    queued = self.post(client, f"chats/{chat}/audits", 202,
                                       json={"version_id": upload["version"]["id"]})
                    finished = self.job(client, queued["job_id"])
                    report_id = self.ref(finished, "report")
                    report = client.get(f"reports/{report_id}").json()
                    finding = next(item for item in report["findings"] if item["rule_id"] == rule)
                    self.assertEqual(finding["status"], status)
                    evidence = finding["evidence"][0]
                    self.assertEqual((evidence["coordinate_space"], evidence["bbox"]), (coordinates, bbox))
                    if bbox is None:
                        self.assertTrue(evidence["reason"])
                    self.assertEqual(client.get(f"reports/{report_id}/exports/json").json(), report)
                    html = client.get(f"reports/{report_id}/exports/html")
                    self.assertEqual(html.status_code, 200)
                    self.assertIn(finding["id"], html.text)

    def test_imported_svg_matches_saved_assignment_by_unique_tags(self):
        fixtures = FIXTURES / "audit/dense"
        clean = (fixtures / "unit-control.svg").read_bytes()
        mismatch = (fixtures / "unit-tag-mismatch.svg").read_bytes()
        duplicate = clean.replace(b">LT-102<", b">LT-101<")

        with self.client() as client:
            _, chat = self.open_workspace(client)
            queued = self.post(client, f"chats/{chat}/generate", 202, json={
                "text": "колонна К-101 с датчиком уровня LT-101", "synthetic": True,
            })
            generated = self.job(client, queued["job_id"])
            intent_ref = generated["intent_ref"]
            original_report = client.get(f"reports/{self.ref(generated, 'report')}").json()
            for name, svg, expected in (
                ("clean.svg", clean, "pass"),
                ("mismatch.svg", mismatch, "violation"),
                ("duplicate.svg", duplicate, "violation"),
            ):
                with self.subTest(name=name):
                    upload = self.post(client, f"chats/{chat}/uploads", 201,
                                       files={"file": (name, svg, "image/svg+xml")},
                                       data={"synthetic": "true"})
                    queued = self.post(client, f"chats/{chat}/audits", 202, json={
                        "version_id": upload["version"]["id"], "intent_ref": intent_ref,
                    })
                    finished = self.job(client, queued["job_id"])
                    report = client.get(f"reports/{self.ref(finished, 'report')}").json()
                    self.assertNotEqual(report["ruleset_version"], original_report["ruleset_version"])
                    tag, = [f for f in report["findings"] if f["rule_id"] == "demo.intent.tag_present"
                            and f["expected"]["tag"] == "LT-101"]
                    attachment, = [f for f in report["findings"] if f["rule_id"] == "demo.intent.attachment"]
                    self.assertEqual((tag["status"], attachment["status"]), (expected, expected))
                    if expected == "pass":
                        self.assertEqual(report["verdict"], "pass")
                        self.assertEqual(tag["actual"]["tag"], "LT-101")
                        self.assertEqual(attachment["actual"], attachment["expected"])

    def test_undo_preserves_unrelated_edit_and_earlier_artifacts(self):
        original = (FIXTURES / "audit/full-frame.svg").read_bytes().replace(
            b'height="120"', b'height="100"'
        )
        with self.client() as client:
            _, chat = self.open_workspace(client)
            uploaded = self.post(client, f"chats/{chat}/uploads", 201,
                                 files={"file": ("column.svg", original, "image/svg+xml")},
                                 data={"synthetic": "true"})
            base = uploaded["version"]
            queued = self.post(client, f"chats/{chat}/audits", 202,
                               json={"version_id": base["id"]})
            audited = self.job(client, queued["job_id"])
            patch_id = self.ref(audited, "patch")
            applied = self.post(client, f"patches/{patch_id}/apply", 201,
                                json={"expected_version_id": base["id"]})
            edited = self.post(client, f"documents/{base['document_id']}/versions", 201, json={
                "expected_version_id": applied["id"],
                "operations": [{"target_id": "column", "field": "label_position", "value": [135, 92]}],
            })
            undone = self.post(client, f"patches/{patch_id}/undo", 201,
                               json={"expected_version_id": edited["id"]})
            node, = self.scene(client, undone)["nodes"]
            self.assertEqual(node["body_size"], [40, 100])
            self.assertEqual(node["label_position"], [135, 92])
            self.assertIsNone(undone["report_id"])
            original_href = base["source_artifact"]["href"].removeprefix("/api/v1/")
            self.assertEqual(client.get(original_href).content, original)
            old_reports = client.get(f"versions/{base['id']}/reports").json()
            self.assertEqual([report["id"] for report in old_reports], [self.ref(audited, "report")])
