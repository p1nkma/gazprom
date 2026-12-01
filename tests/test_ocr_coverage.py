import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import MagicMock, patch
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.api import create_app

PNG = Path(__file__).resolve().parents[1] / "fixtures/audit/column-100x40.png"


class OcrCoverageTests(TestCase):
    def setUp(self):
        self.data = Path(self.enterContext(TemporaryDirectory()))
        (self.data / "eng.traineddata").touch()
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "CASE8_DATA_DIR": str(self.data / "data"),
                    "CASE8_TESSDATA_DIR": str(self.data),
                    "CASE8_MODEL_PROVIDER": "demo_parser",
                    "CASE8_ALLOW_REAL_PNG": "1",
                    "CASE8_HTTP_PASSWORD": "",
                },
            )
        )
        word = MagicMock()
        word.BoundingBox.return_value = (3, 5, 13, 13)
        word.GetUTF8Text.return_value = "K-101"
        word.Confidence.return_value = 99
        self.words = [word] * 256
        mock_ocr = SimpleNamespace(
            PSM=SimpleNamespace(SPARSE_TEXT=1),
            RIL=SimpleNamespace(WORD=1),
            PyTessBaseAPI=MagicMock(),
            iterate_level=lambda *_: iter(self.words),
        )
        mock_ocr.PyTessBaseAPI.return_value.__enter__.return_value.GetIterator.return_value = object()
        self.enterContext(patch.dict("sys.modules", {"tesserocr": mock_ocr}))
        self.client = self.enterContext(TestClient(create_app()))
        project = self.post("/projects", json={"name": "Проверка"}).json()
        chat = self.post(
            f"/projects/{project['id']}/chats", json={"title": "Аудит"}
        ).json()
        self.chat = f"/chats/{chat['id']}"
        self.version = self.upload(synthetic=False)

    def post(self, path, *, key=None, **kwargs):
        return self.client.post(
            "/api/v1" + path, headers={"Idempotency-Key": key or str(uuid4())}, **kwargs
        )

    def upload(self, *, synthetic):
        response = self.post(
            self.chat + "/uploads",
            files={"file": (PNG.name, PNG.read_bytes(), "image/png")},
            data={"synthetic": str(synthetic).lower()},
        )
        self.assertEqual(response.status_code, 201, response.text)
        version = response.json()["version"]
        self.assertEqual(version.get("source_is_synthetic", True), synthetic)
        stored_version = self.client.get(f"/api/v1/versions/{version['id']}").json()
        self.assertEqual(stored_version.get("source_is_synthetic", True), synthetic)
        return version["id"]

    def audit(self, **body):
        return self.post(
            self.chat + "/audits", json={"version_id": self.version, **body}
        )

    def report(self, response):
        self.assertEqual(response.status_code, 202, response.text)
        job_id = response.json()["job_id"]
        deadline = monotonic() + 5
        while monotonic() < deadline:
            job = self.client.get(f"/api/v1/jobs/{job_id}").json()
            if job["status"] not in {"queued", "running"}:
                break
            sleep(0.02)
        self.assertEqual(job["status"], "partial", job)
        report = next(
            ref["id"] for ref in job["result_refs"] if ref["kind"] == "report"
        )
        return self.client.get(f"/api/v1/reports/{report}").json()["findings"]

    def test_limit_reports_only_when_an_extra_candidate_exists(self):
        normal = self.report(self.audit())
        self.assertEqual(
            sum(f["rule_id"] == "demo.raster.ocr_text" for f in normal), 256
        )
        self.assertFalse(any(f["rule_id"] == "demo.raster.ocr_limit" for f in normal))

        self.words.append(self.words[0])
        truncated = self.report(self.audit())
        self.assertEqual(
            sum(f["rule_id"] == "demo.raster.ocr_text" for f in truncated), 256
        )
        limit = next(f for f in truncated if f["rule_id"] == "demo.raster.ocr_limit")
        self.assertEqual(limit["status"], "unknown")
        self.assertTrue(limit["actual"]["truncated"])
        self.assertEqual(limit["actual"]["candidate_limit"], 256)

    def test_region_offsets_boxes_and_keeps_full_image(self):
        self.words = self.words[:1]
        findings = self.report(self.audit(ocr_region=[40, 60, 100, 50]))
        scope = next(f for f in findings if f["rule_id"] == "demo.raster.ocr_region")
        word = next(f for f in findings if f["rule_id"] == "demo.raster.ocr_text")
        self.assertEqual(scope["evidence"][0]["bbox"], [40, 60, 100, 50])
        self.assertEqual(word["evidence"][0]["coordinate_space"], "raster_pixels")
        self.assertEqual(word["evidence"][0]["bbox"], [43.0, 65.0, 10.0, 8.0])
        source = self.client.get(f"/api/v1/versions/{self.version}/exports/png")
        self.assertEqual(source.content, PNG.read_bytes())

    def test_retry_uses_the_same_ocr_region(self):
        self.words = self.words[:1]
        region = [40, 60, 100, 50]
        first = self.audit(ocr_region=region)
        self.report(first)
        retry = self.post(f"/jobs/{first.json()['job_id']}/retry")
        result = self.report(retry)
        scope = next(f for f in result if f["rule_id"] == "demo.raster.ocr_region")
        self.assertEqual(scope["evidence"][0]["bbox"], region)

    def test_region_is_recorded_if_ocr_is_unavailable(self):
        with patch.dict(os.environ, {"CASE8_TESSDATA_DIR": ""}):
            findings = self.report(self.audit(ocr_region=[40, 60, 100, 50]))
        scope = next(f for f in findings if f["rule_id"] == "demo.raster.ocr_region")
        word = next(f for f in findings if f["rule_id"] == "demo.raster.ocr_text")
        self.assertEqual(scope["actual"]["scope"], "region")
        self.assertEqual(word["status"], "unknown")
        self.assertIsNone(word["actual"]["text"])

    def test_invalid_and_unsupported_regions_are_rejected_before_queue(self):
        outside = self.audit(ocr_region=[390, 200, 20, 20])
        self.assertEqual(outside.status_code, 400, outside.text)
        self.assertEqual(outside.json()["code"], "ocr_region_out_of_bounds")
        self.assertEqual(
            self.audit(ocr_region=[0.5, 0, 20, 20]).json()["code"], "invalid_request"
        )
        self.version = self.upload(synthetic=True)
        synthetic = self.audit(ocr_region=[0, 0, 20, 20])
        self.assertEqual(synthetic.status_code, 400, synthetic.text)
        self.assertEqual(synthetic.json()["code"], "ocr_region_unsupported")

    def test_existing_audit_replay_fingerprint_survives_new_field(self):
        key = str(uuid4())
        body = {"version_id": self.version}
        endpoint = self.chat + "/audits"
        original = self.post(endpoint, key=key, json=body)
        replay = self.post(endpoint, key=key, json={**body, "ocr_region": None})
        changed = self.post(
            endpoint, key=key, json={**body, "ocr_region": [20, 20, 40, 40]}
        )
        self.assertEqual(original.status_code, 202)
        with closing(sqlite3.connect(self.data / "data/case8.sqlite3")) as db:
            (stored,) = db.execute(
                "SELECT fingerprint FROM workspace_replays WHERE key = ?", (key,)
            ).fetchone()
        self.assertEqual(
            json.loads(stored),
            {
                "schema_version": "1.0",
                "version_id": self.version,
                "profile_id": "demo-1",
                "intent_ref": None,
                "context": None,
                "synthetic": False,
            },
        )
        self.assertEqual(replay.json(), original.json())
        self.assertEqual(changed.status_code, 409)
