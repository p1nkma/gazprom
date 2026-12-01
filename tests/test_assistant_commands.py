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

    def test_combined_audit_intent_and_unknown_report_explanation(self):
        png = (acceptance.FIXTURES / "audit/dense/unit-defect.png").read_bytes()
        with self.client(CASE8_ALLOW_REAL_PNG="1") as client:
            _, chat = self.open_workspace(client)
            version = self.post(client, f"chats/{chat}/uploads", 201, files={
                "file": ("unit-defect.png", png, "image/png"),
            }, data={"synthetic": "false"})["version"]["id"]
            combined = self.post(client, f"chats/{chat}/commands", 202, json={
                "text": "Проверь схему и объясни замечания", "version_id": version,
            })
            self.assertEqual(combined["kind"], "audit")
            report_id = self.ref(self.job(client, combined["job_id"]), "report")
            explained = self.post(client, f"chats/{chat}/commands", 202, json={
                "text": "Почему требует проверки?", "version_id": version, "report_id": report_id,
            })
            self.assertEqual(explained["kind"], "reply")
            reply_text = client.get(f"chats/{chat}").json()["messages"][-1]["text"]
            self.assertIn("Отчёт частичный", reply_text)
            self.assertIn("Пропорция не измерена", reply_text)

    def test_partial_generation_posts_unresolved_reason_in_chat(self):
        with self.client() as client:
            _, chat = self.open_workspace(client)
            accepted = self.post(client, f"chats/{chat}/commands", 202, json={
                "text": "Создай схему из ёмкости Е-101 через фильтр F-101 в насос Н-101",
            })
            self.assertEqual(accepted["kind"], "generate")
            self.job(client, accepted["job_id"])
            reply_text = client.get(f"chats/{chat}").json()["messages"][-1]["text"]
            self.assertIn("F-101", reply_text)
            self.assertIn("нет учебного УГО", reply_text)

    def test_unsaved_draft_audit_uses_snapshot_preserves_base_version_and_links_patch_and_reply(self):
        with self.client() as client:
            project, chat = self.open_workspace(client)
            v0 = self.post(client, f"projects/{project}/editor", 201, json={"name": "Черновик"})
            base_graph = {
                "viewport": [0, 0, 960, 600],
                "nodes": [
                    {"id": "col-1", "kind": "column", "x": 100, "y": 100, "width": 40, "height": 120, "tag": "K-1"},
                ],
                "edges": [],
            }
            v1 = self.post(
                client,
                f"documents/{v0['document_id']}/editor",
                201,
                json={"expected_version_id": v0["id"], "graph": base_graph},
            )
            draft_graph = {
                "viewport": [0, 0, 960, 600],
                "nodes": [
                    {"id": "col-1", "kind": "column", "x": 100, "y": 100, "width": 60, "height": 120, "tag": "K-1"},
                ],
                "edges": [],
            }
            accepted = self.post(client, f"chats/{chat}/commands", 202, json={
                "text": "Проверь схему и предложи исправления",
                "version_id": v1["id"],
                "draft_graph": draft_graph,
            })
            self.assertEqual(accepted["kind"], "audit")
            job = self.job(client, accepted["job_id"])
            snap_id = self.ref(job, "version")
            report_id = self.ref(job, "report")
            patch_id = self.ref(job, "patch")

            snap = client.get(f"versions/{snap_id}").json()
            self.assertEqual(snap["origin"], "snapshot")
            self.assertEqual(snap["parent_id"], v1["id"])
            doc = client.get(f"documents/{v0['document_id']}").json()
            self.assertEqual(doc["current_version_id"], v1["id"])
            history_ids = [item["id"] for item in client.get(f"documents/{v0['document_id']}/versions").json()]
            self.assertEqual(history_ids, [v1["id"], v0["id"]])

            report = client.get(f"reports/{report_id}").json()
            self.assertEqual(report["version_id"], snap_id)
            self.assertEqual(report["verdict"], "violations")
            self.assertEqual(report["findings"][0]["actual"]["width"], 60)

            patch = client.get(f"patches/{patch_id}").json()
            self.assertEqual(patch["base_version_id"], snap_id)
            self.assertEqual(patch["status"], "proposed")

            explained = self.post(client, f"chats/{chat}/commands", 202, json={
                "text": "Почему есть замечание по корпусу?",
                "version_id": v1["id"],
                "report_id": report_id,
            })
            self.assertEqual(explained["kind"], "reply")
            reply_text = client.get(f"chats/{chat}").json()["messages"][-1]["text"]
            self.assertIn("нарушений: 1", reply_text)

            applied = self.post(
                client,
                f"patches/{patch_id}/apply",
                201,
                json={"expected_version_id": v1["id"]},
            )
            self.assertEqual(applied["parent_id"], v1["id"])
            self.assertEqual(applied["origin"], "patch")
            self.assertEqual(
                client.get(f"documents/{v0['document_id']}").json()["current_version_id"],
                applied["id"],
            )
