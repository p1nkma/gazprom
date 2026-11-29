import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.api import create_app


class VersionHistoryTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"CASE8_DATA_DIR": directory, "CASE8_HTTP_PASSWORD": ""}))
        self.client = self.enterContext(TestClient(create_app(), base_url="http://testserver/api/v1/"))
        project = self.post("projects", json={"name": "Демо"})["id"]
        self.chat = self.post(f"projects/{project}/chats", json={"title": "Аудит"})["id"]

    def post(self, url, **kwargs):
        response = self.client.post(url, headers={"Idempotency-Key": str(uuid4())}, **kwargs)
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

    def upload(self):
        fixture = Path(__file__).resolve().parents[1] / "fixtures/demo-1/column-100x40.svg"
        return self.post(
            f"chats/{self.chat}/uploads",
            files={"file": ("column.svg", fixture.read_bytes(), "image/svg+xml")},
            data={"synthetic": "true"},
        )

    def test_pages_remain_stable_after_another_edit(self):
        upload = self.upload()
        url = f"documents/{upload['document']['id']}/versions"
        original = upload["version"]

        def resize(parent, height):
            return self.post(url, json={
                "expected_version_id": parent["id"],
                "operations": [{"target_id": "external-column", "field": "body_size", "value": [40, height]}],
            })

        edited = resize(original, 120)
        self.assertEqual(self.client.get(url, params={"limit": 1}).json(), [edited])
        latest = resize(edited, 140)
        self.assertEqual(self.client.get(url).json(), [latest, edited, original])
        self.assertEqual(self.client.get(url, params={"before": edited["id"]}).json(), [original])
        self.assertEqual(self.client.get(url, params={"before": original["id"]}).json(), [])

    def test_document_and_cursor_scope(self):
        upload = self.upload()
        other = self.upload()
        url = f"documents/{upload['document']['id']}/versions"
        self.assertEqual(self.client.get(url).json(), [upload["version"]])
        self.assertEqual(self.client.get(url, params={"before": other["version"]["id"]}).status_code, 404)
        self.assertEqual(self.client.get(f"documents/{uuid4()}/versions").status_code, 404)
        for limit in (0, 101):
            self.assertEqual(self.client.get(url, params={"limit": limit}).status_code, 400)
