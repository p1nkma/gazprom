import json
from hashlib import sha256
from pathlib import Path
from unittest import TestCase

import test_backend_acceptance as acceptance


class AssistantCommandTests(TestCase):
    setUp = acceptance.BackendAcceptanceTests.setUp
    client = acceptance.BackendAcceptanceTests.client
    post = acceptance.BackendAcceptanceTests.post
    open_workspace = acceptance.BackendAcceptanceTests.open_workspace
    job = acceptance.BackendAcceptanceTests.job
    ref = acceptance.BackendAcceptanceTests.ref
    def test_audit_and_explanation_share_the_same_conversation(self):
        with self.client() as client:
            _, chat = self.open_workspace(client)
            message = self.post(client, f"chats/{chat}/commands", 202, json={
                "text": "Создай колонну К-101 с датчиком уровня LT-101",
            })
            self.assertEqual(message["kind"], "generate")
            generated = self.job(client, message["job_id"])
            version_id = self.ref(generated, "version")

            request = {"text": "Проверь схему и предложи исправления", "version_id": version_id}
            queued = self.post(client, f"chats/{chat}/commands", 202, json=request)
            self.assertEqual(queued["kind"], "audit")
            audited = self.job(client, queued["job_id"])
            report_id = self.ref(audited, "report")

            question = {"text": "Объясни результат проверки", "version_id": version_id, "report_id": report_id}
            explained = self.post(client, f"chats/{chat}/commands", 202, key="explain", json=question)
            self.assertEqual(self.post(client, f"chats/{chat}/commands", 202, key="explain", json=question), explained)
            self.post(client, f"chats/{chat}/commands", 409, key="explain", json=request)
            self.assertEqual(explained["kind"], "reply")
            messages = client.get(f"chats/{chat}").json()["messages"]
            self.assertEqual(messages[-2]["text"], question["text"])
            self.assertTrue(any(ref["id"] == report_id for ref in messages[-1]["refs"]))

    def test_request_without_a_sheet_gets_a_reply_without_a_job(self):
        with self.client() as client:
            _, chat = self.open_workspace(client)
            result = self.post(client, f"chats/{chat}/commands", 202, json={"text": "Проверь схему"})
            self.assertEqual((result["kind"], result["job_id"]), ("reply", None))
            self.assertEqual(client.get(f"chats/{chat}/jobs").json(), [])

    def test_scada_context_uses_png_bytes_and_stays_separate_from_audit(self):
        png = (acceptance.FIXTURES / "audit/dense/unit-defect.png").read_bytes()
        index = Path(self.directory) / "archive.json"
        index.write_text(json.dumps({"schema_version": 1, "screens": [{
            "sha256": sha256(png).hexdigest(), "path": "Архив/АВТ-10/TD/example.png",
            "title": "Колонна К-1", "figure": "Рисунок 5", "match": "bytes",
            "catalog_path": "Архив/АВТ-10/ASUTP.docx",
        }]}))
        with self.client(CASE8_ALLOW_REAL_PNG="1", CASE8_SCADA_INDEX=str(index)) as client:
            _, chat = self.open_workspace(client)
            uploaded = self.post(client, f"chats/{chat}/uploads", 201, files={
                "file": ("renamed.png", png, "image/png"),
            }, data={"synthetic": "true"})
            version = uploaded["version"]["id"]
            self.post(client, f"chats/{chat}/commands", 202, json={
                "text": "Что за экран и какие нормы SCADA?", "version_id": version,
            })
            reply = client.get(f"chats/{chat}").json()["messages"][-1]["text"]
            self.assertIn("Колонна К-1", reply)
            self.assertIn("ASUTP.docx", reply)
            self.assertIn("ISA-101", reply)
            self.assertIn("3:1", reply)
            queued = self.post(client, f"chats/{chat}/commands", 202, json={
                "text": "Проверь, что на экране", "version_id": version,
            })
            report_id = self.ref(self.job(client, queued["job_id"]), "report")
            report = client.get(f"reports/{report_id}").json()
            self.assertEqual(report["verdict"], "incomplete")
            self.assertEqual(report["coverage"]["violation"], 0)
            self.assertIn("Колонна К-1", client.get(f"chats/{chat}").json()["messages"][-1]["text"])
