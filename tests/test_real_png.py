import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import UUID, uuid4

from backend.model import ModelSettings
from backend.profile import slide_source
from backend.store import Store
from backend.workspace_commands import WorkspaceCommands
from backend.workspace_contracts import AuditInput
from backend.workspace_store import WorkspaceStore
from backend.workspace_worker import WorkspaceWorker

ROOT = Path(__file__).resolve().parents[1]
PNG = (ROOT / "fixtures/audit/column-100x40.png").read_bytes()


class RealPngAuditTests(unittest.TestCase):
    def setUp(self):
        self.data = tempfile.TemporaryDirectory()
        self.addCleanup(self.data.cleanup)

    def start(self, *, allow=False, provider="demo_parser"):
        with socket.socket() as local:
            local.bind(("127.0.0.1", 0))
            port = local.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}/api/v1"
        env = {
            **os.environ,
            "CASE8_DATA_DIR": self.data.name,
            "CASE8_ALLOW_REAL_PNG": str(int(allow)),
            "CASE8_MODEL_PROVIDER": provider,
            "CASE8_HTTP_PASSWORD": "",
            "YANDEX_FOLDER_ID": "",
            "YANDEX_API_KEY": "",
        }
        process = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "uvicorn",
                "backend.api:create_app",
                "--factory",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--log-level",
                "warning",
            ],
            cwd=ROOT,
            env=env,
        )
        self.addCleanup(self.stop, process)
        for _ in range(100):
            try:
                return process, self.request("/settings")
            except URLError:
                if process.poll() is not None:
                    break
                time.sleep(0.05)
        self.fail("Стенд не запустился")

    @staticmethod
    def stop(process):
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=10)

    def request(
        self, path, body=None, *, media="application/json", status=200, key=None
    ):
        if isinstance(body, dict):
            body = json.dumps(body).encode()
        headers = {
            "Content-Type": media,
            "Idempotency-Key": key or str(uuid4()),
        }
        req = Request(self.url + path, data=body, headers=headers)
        try:
            response = urlopen(req, timeout=5)
        except HTTPError as exc:
            response = exc
        with response:
            content = response.read()
            self.assertEqual(response.status, status, content[:1000])
            return json.loads(content)

    def create_chat(self):
        project = self.request("/projects", {"name": "Проверка"}, status=201)
        chat = self.request(
            f"/projects/{project['id']}/chats", {"title": "Аудит"}, status=201
        )
        return chat["id"]

    def upload(
        self, chat, *, synthetic=False, content_type="image/png", status=201, key=None
    ):
        boundary = "case8-test-real-png"
        body = (
            (
                f'--{boundary}\r\nContent-Disposition: form-data; name="synthetic"\r\n\r\n'
                f"{str(synthetic).lower()}\r\n"
                f'--{boundary}\r\nContent-Disposition: form-data; name="text"\r\n\r\n'
                f"Local note\r\n"
                f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="input"\r\n'
                f"Content-Type: {content_type}\r\n\r\n"
            ).encode()
            + PNG
            + f"\r\n--{boundary}--\r\n".encode()
        )
        return self.request(
            f"/chats/{chat}/uploads",
            body,
            media=f"multipart/form-data; boundary={boundary}",
            status=status,
            key=key,
        )

    def audit(self, chat, version, *, status=202, key=None):
        return self.request(
            f"/chats/{chat}/audits",
            {"version_id": version, "synthetic": True},
            status=status,
            key=key,
        )

    def wait(self, job):
        for _ in range(200):
            state = self.request(f"/jobs/{job['job_id']}")
            if state["status"] not in {"queued", "running"}:
                return state
            time.sleep(0.05)
        self.fail("Задание не завершилось")

    def test_real_png_can_be_audited_only_with_local_opt_in(self):
        process, _ = self.start(allow=True)
        chat = self.create_chat()
        uploaded = self.upload(chat, key="upload")
        version = uploaded["version"]
        self.assertEqual(self.upload(chat, key="upload"), uploaded)
        self.assertEqual(
            self.upload(chat, synthetic=True, key="upload", status=409)["code"],
            "idempotency_conflict",
        )
        self.assertFalse(self.request("/settings")["synthetic_only"])
        scene = self.request(version["scene_artifact"]["href"].removeprefix("/api/v1"))
        self.assertEqual(scene["nodes"], [])
        job = self.wait(self.audit(chat, version["id"], key="audit"))
        self.assertEqual(job["status"], "partial")
        report_ref = next(
            ref["id"] for ref in job["result_refs"] if ref["kind"] == "report"
        )
        report = self.request(f"/reports/{report_ref}")
        ratio = next(
            item
            for item in report["findings"]
            if item["rule_id"] == "demo.column.min_ratio"
        )
        self.assertEqual(ratio["status"], "unknown")
        self.assertIsNone(ratio["actual"]["ratio"])

        synthetic_version = self.upload(chat, synthetic=True)["version"]
        synthetic_job = self.wait(self.audit(chat, synthetic_version["id"]))
        synthetic_report_ref = next(
            ref["id"] for ref in synthetic_job["result_refs"] if ref["kind"] == "report"
        )
        synthetic_report = self.request(f"/reports/{synthetic_report_ref}")
        self.assertTrue(
            any(
                item["rule_id"] == "demo.column.min_ratio"
                and item["status"] == "violation"
                for item in synthetic_report["findings"]
            )
        )

        self.stop(process)
        _, settings = self.start(allow=True, provider="yandex")
        self.assertTrue(settings["synthetic_only"])
        self.assertEqual(self.upload(chat, status=400)["code"], "synthetic_required")
        self.assertEqual(
            self.audit(chat, version["id"], status=400, key="audit")["code"],
            "synthetic_required",
        )
        retry = self.request(f"/jobs/{job['id']}/retry", b"", status=400)
        self.assertEqual(retry["code"], "synthetic_required")

    def test_pending_real_png_audit_stops_if_provider_changes(self):
        process, _ = self.start(allow=True)
        chat = self.create_chat()
        version = self.upload(chat)["version"]
        self.stop(process)
        store = WorkspaceStore(Store(Path(self.data.name)))
        commands = WorkspaceCommands(store, cloud_mode=False, allow_real_png=True)
        accepted = commands.start_audit(
            UUID(chat), AuditInput(version_id=UUID(version["id"])), "pending"
        )
        settings = ModelSettings(
            provider="yandex",
            folder_id="test-folder",
            api_key="dummy",
            allow_real_png=True,
        )
        worker = WorkspaceWorker(store, settings, slide_source(False))
        with patch("backend.model.infer_image") as cloud_call:
            job, payload = store.claim_job()
            worker.run(job, payload)
        cloud_call.assert_not_called()
        denied = commands.job(accepted.job_id)
        self.assertEqual(denied.status, "failed")
        self.assertEqual(denied.error.code, "synthetic_required")

    def test_default_rejects_real_upload_and_opt_in_is_for_png(self):
        process, settings = self.start()
        self.assertTrue(settings["synthetic_only"])
        chat = self.create_chat()
        self.assertEqual(self.upload(chat, status=400)["code"], "synthetic_required")
        self.stop(process)
        self.start(allow=True)
        self.assertEqual(
            self.upload(chat, content_type="image/jpeg", status=400)["code"],
            "synthetic_required",
        )


if __name__ == "__main__":
    unittest.main()
