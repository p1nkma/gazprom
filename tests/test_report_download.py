import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.api import create_app


class ReportDownloadTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"CASE8_DATA_DIR": directory, "CASE8_HTTP_PASSWORD": ""}))
        self.client = self.enterContext(TestClient(create_app()))

    def test_view_and_download_export_the_same_saved_report(self):
        fixture = Path(__file__).resolve().parents[1] / "fixtures/demo-1/column-100x40.svg"
        audit = self.client.post(
            "/api/v1/audits/svg", content=fixture.read_bytes(),
            headers={"Content-Type": "image/svg+xml"},
        )
        self.assertEqual(audit.status_code, 201, audit.text)
        report_id = audit.json()["report"]["id"]
        for extension, media in (("json", "application/json"), ("html", "text/html")):
            with self.subTest(extension=extension):
                url = f"/api/v1/reports/{report_id}/exports/{extension}"
                view = self.client.get(url)
                download = self.client.get(url, params={"download": "true"})
                self.assertEqual(view.status_code, 200)
                self.assertEqual(download.status_code, 200)
                self.assertNotIn("Content-Disposition", view.headers)
                self.assertEqual(download.headers["Content-Disposition"],
                                 f'attachment; filename="audit-{report_id}.{extension}"')
                self.assertEqual(download.headers["Content-Type"].split(";")[0], media)
                self.assertEqual(download.content, view.content)

    def test_missing_report_returns_standard_error(self):
        for extension in ("json", "html"):
            with self.subTest(extension=extension):
                response = self.client.get(f"/api/v1/reports/{uuid4()}/exports/{extension}?download=true")
                self.assertEqual(response.status_code, 404)
                self.assertNotIn("Content-Disposition", response.headers)
