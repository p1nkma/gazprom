import os
import tempfile
import time
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.api import create_app
from backend.contracts import AuditReport
from backend.errors import ApiError
from backend.svg import observe_svg
from backend.version_comparison import compare_audits, scene_changes


SVG = b'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 280">
  <rect id="column" data-role="column-body" x="100" y="40" width="40" height="100" fill="#dedee2"/>
  <text id="label" data-for="column" x="120" y="190" font-family="sans-serif">K-101</text>
</svg>'''


class VersionComparisonTests(TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {
            "CASE8_DATA_DIR": str(self.directory),
            "CASE8_HTTP_PASSWORD": "",
            "CASE8_MODEL_PROVIDER": "demo_parser",
        }))
        self.client = self.enterContext(
            TestClient(create_app(), base_url="http://testserver/api/v1/")
        )
        project = self.post("projects", 201, json={"name": "Demo"})["id"]
        self.chat = self.post(f"projects/{project}/chats", 201, json={"title": "Audit"})["id"]

    def post(self, path, status, **kwargs):
        headers = {"Idempotency-Key": str(uuid4())}
        response = self.client.post(path, headers=headers, **kwargs)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def upload(self, content=SVG, name="column.svg", media="image/svg+xml"):
        return self.post(
            f"chats/{self.chat}/uploads", 201,
            files={"file": (name, content, media)}, data={"synthetic": "true"},
        )["version"]

    def audit(self, version_id):
        job = self.post(f"chats/{self.chat}/audits", 202, json={"version_id": version_id})
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            state = self.client.get(f"jobs/{job['job_id']}").json()
            if state["status"] not in {"queued", "running"}:
                self.assertEqual(state["status"], "completed", state)
                return next(ref["id"] for ref in state["result_refs"] if ref["kind"] == "report")
            time.sleep(0.02)
        self.fail("Audit did not complete")

    def compare(self, base, target, **params):
        return self.client.get(
            f"versions/{target}/comparison", params={"base_version_id": base, **params}
        )

    def test_source_link_availability_does_not_change_finding(self):
        version = self.upload()
        report_id = self.audit(version["id"])
        report = AuditReport.model_validate(self.client.get(f"reports/{report_id}").json())
        updated = report.model_copy(deep=True)
        finding = next(f for f in updated.findings if f.rule_id == "demo.column.min_ratio")
        finding.source_ref.href = "/different-slide-url"
        self.assertEqual(compare_audits(report, updated).changes, [])
        finding.source_ref.clause = "changed-clause"
        change, = compare_audits(report, updated).changes
        self.assertEqual(change.id, finding.id)

    def test_manual_edit_and_audit_comparison(self):
        base = self.upload()
        before = self.audit(base["id"])
        target = self.post(f"documents/{base['document_id']}/versions", 201, json={
            "expected_version_id": base["id"],
            "operations": [
                {"target_id": "column", "field": "body_size", "value": [40, 120]},
                {"target_id": "column", "field": "label_position", "value": [130, 200]},
            ],
        })
        after = self.audit(target["id"])
        response = self.compare(base["id"], target["id"], before_report_id=before, after_report_id=after)
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        self.assertTrue(result["source_changed"])
        item, = result["objects"]["changed"]
        self.assertEqual(item["id"], "column")
        delta = {change["field"]: change for change in item["fields"]}
        self.assertEqual(delta["body_size"]["before"], [40, 100])
        self.assertEqual(delta["body_size"]["after"], [40, 120])
        self.assertEqual(delta["label_position"]["before"], [120, 190])
        self.assertEqual(delta["label_position"]["after"], [130, 200])
        finding, = result["audit"]["changes"]
        self.assertEqual(finding["before"]["status"], "violation")
        self.assertEqual(finding["after"]["status"], "pass")
        report = AuditReport.model_validate(self.client.get(f"reports/{after}").json())
        other_rules = report.model_copy(update={"ruleset_version": "different"})
        with self.assertRaises(ApiError) as error:
            compare_audits(report, other_rules)
        self.assertEqual(error.exception.code, "comparison_context_mismatch")
        ratio = next(f for f in report.findings if f.rule_id == "demo.column.min_ratio")
        duplicate_before = report.model_copy(update={"findings": [ratio, ratio]})
        duplicate_after = report.model_copy(update={"findings": [ratio]})
        removed, = compare_audits(duplicate_before, duplicate_after).changes
        self.assertEqual((removed.id, removed.occurrence), (ratio.id, 2))
        self.assertEqual(removed.before, ratio)
        self.assertIsNone(removed.after)

    def test_errors_and_identical_comparison(self):
        original = self.upload()
        other = self.upload()
        report = self.audit(original["id"])
        original_id = original["id"]
        unchanged = self.compare(original_id, original_id, before_report_id=report, after_report_id=report)
        self.assertEqual(unchanged.status_code, 200)
        self.assertFalse(unchanged.json()["source_changed"])
        self.assertEqual(unchanged.json()["audit"]["changes"], [])
        self.assertEqual(self.compare(original_id, other["id"]).json()["code"], "comparison_document_mismatch")
        self.assertEqual(self.compare(str(uuid4()), original_id).status_code, 404)
        self.assertEqual(self.compare(original_id, original_id, before_report_id=report).status_code, 400)
        unrelated = self.audit(other["id"])
        self.assertEqual(
            self.compare(original_id, original_id, before_report_id=report, after_report_id=unrelated).json()["code"],
            "comparison_report_mismatch",
        )
        fixture = Path(__file__).resolve().parents[1] / "fixtures/audit/column-100x40.png"
        raster = self.upload(fixture.read_bytes(), fixture.name, "image/png")
        self.assertEqual(self.compare(raster["id"], raster["id"]).json()["code"], "unsupported_comparison")
        (self.directory / "artifacts" / original_id / "source.svg").write_bytes(b"altered")
        self.assertEqual(self.compare(original_id, original_id).json()["code"], "artifact_mismatch")

    def test_scene_detects_lost_tag_and_objects_by_id(self):
        before = observe_svg(SVG, uuid4())
        additional = b'<circle id="sensor" data-role="level-indicator" cx="320" cy="100" r="20"/>'
        updated = SVG.replace(b'K-101', b'').replace(b'</svg>', additional + b'</svg>')
        after = observe_svg(updated, uuid4())
        changes = scene_changes(before.nodes, after.nodes)
        self.assertEqual(changes.added, ["sensor"])
        self.assertEqual(scene_changes(after.nodes, before.nodes).removed, ["sensor"])
        tag = next(field for field in changes.changed[0].fields if field.field == "tag_raw")
        self.assertEqual(tag.before, "K-101")
        self.assertIsNone(tag.after)

    def test_scene_detects_changed_flow_direction(self):
        line = (
            b'<line id="flow" data-role="process-flow" data-direction="forward" '
            b'x1="40" y1="40" x2="100" y2="40" stroke="#000"/>'
        )
        source = SVG.replace(b'</svg>', line + b'</svg>')
        before = observe_svg(source, uuid4())
        after = observe_svg(source.replace(b'data-direction="forward"', b'data-direction="none"'), uuid4())
        changes = scene_changes(before.edges, after.edges)
        item, = changes.changed
        self.assertEqual(item.id, "flow")
        direction, = item.fields
        self.assertEqual((direction.field, direction.before, direction.after), ("direction", "forward", "none"))

    def test_apply_and_undo_return_to_same_observed_state(self):
        base = self.upload()
        report = self.audit(base["id"])
        reports = self.client.get(f"versions/{base['id']}/reports").json()
        self.assertEqual([entry["id"] for entry in reports], [report])
        job_refs = self.client.get(f"chats/{self.chat}").json()["messages"][-1]["refs"]
        patch_id = next(ref["id"] for ref in job_refs if ref["kind"] == "patch")
        applied = self.post(f"patches/{patch_id}/apply", 201, json={
            "expected_version_id": base["id"],
        })
        with_patch = self.compare(base["id"], applied["id"])
        self.assertEqual(with_patch.status_code, 200, with_patch.text)
        self.assertTrue(with_patch.json()["objects"]["changed"])
        self.assertIsNone(with_patch.json()["audit"])
        undone = self.post(f"patches/{patch_id}/undo", 201, json={
            "expected_version_id": applied["id"],
        })
        restored = self.compare(base["id"], undone["id"])
        self.assertEqual(restored.status_code, 200, restored.text)
        self.assertEqual(restored.json()["objects"], {"added": [], "removed": [], "changed": []})
        self.assertEqual(restored.json()["frame"], [])
