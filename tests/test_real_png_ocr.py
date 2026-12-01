import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from backend.contracts import Scene, TextObservation
from backend.errors import ApiError
from backend.model import ModelSettings
from backend.profile import slide_source
from backend.raster import raster_evidence
from backend.store import Store
from backend.workspace_commands import WorkspaceCommands
from backend.workspace_contracts import AuditInput, ChatInput, ProjectInput
from backend.workspace_store import WorkspaceStore
from backend.workspace_worker import WorkspaceWorker

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/audit/column-100x40.png"


class RealPngOcrTests(unittest.TestCase):
    def test_original_png_runs_ocr_only_when_audited(self):
        directory = self.enterContext(TemporaryDirectory())
        store = WorkspaceStore(Store(Path(directory)))
        commands = WorkspaceCommands(store, cloud_mode=False, allow_real_png=True)
        project = commands.create_project(ProjectInput(name="Проект"), "project")
        chat = commands.create_chat(project.id, ChatInput(title="Аудит"), "chat")
        source = FIXTURE.read_bytes()

        def detected_text(image, artifact_id):
            return [
                TextObservation(
                    text="К-101",
                    evidence=raster_evidence(artifact_id, (3, 5, 10, 8), "OCR", 0.99),
                ),
            ], False

        with patch("backend.raster.read_text", side_effect=detected_text) as ocr:
            with self.assertRaises(ApiError) as corrupt:
                commands.upload(
                    chat.id,
                    source[:40],
                    "image/png",
                    FIXTURE.name,
                    None,
                    "broken",
                    synthetic=False,
                )
            self.assertEqual(corrupt.exception.code, "invalid_raster")
            self.assertEqual(commands.project(project.id).documents, [])
            version = commands.upload(
                chat.id,
                source,
                "image/png",
                FIXTURE.name,
                None,
                "upload",
                synthetic=False,
            ).version
            ocr.assert_not_called()
            self.assertEqual(store.source(version), source)
            scene = Scene.model_validate_json(store.scene_path(version).read_bytes())
            self.assertEqual(scene.viewport, (0, 0, 400, 220))
            self.assertEqual(scene.nodes, [])
            self.assertEqual(scene.text_observations, [])

            accepted = commands.start_audit(
                chat.id, AuditInput(version_id=version.id), "audit"
            )
            worker = WorkspaceWorker(
                store, ModelSettings(allow_real_png=True), slide_source(False)
            )
            job, payload = store.claim_job()
            worker.run(job, payload)
            ocr.assert_called_once()

        self.assertEqual(commands.job(accepted.job_id).status, "partial")
        (report,) = commands.reports(version.id)
        self.assertEqual(report.source_sha256, version.source_artifact.sha256)
        (observed,) = [
            f for f in report.findings if f.rule_id == "demo.raster.ocr_text"
        ]
        self.assertEqual(observed.actual["text"], "К-101")
        self.assertEqual(observed.evidence[0].bbox, (3, 5, 10, 8))
