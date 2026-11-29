from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Barrier, Event
from unittest import TestCase
from unittest.mock import patch

from backend.errors import ApiError
from backend.profile import slide_source
from backend.store import Store, digest


SVG = (Path(__file__).resolve().parents[1] / "fixtures/demo-1/column-100x40.svg").read_bytes()


class StoreConcurrencyTests(TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.store = Store(Path(directory))

    def audit(self, source=SVG):
        return self.store.persist("upload", None, source, slide_source(False), "key", digest(source))

    def test_prepare_leaves_database_free_for_other_writers(self):
        prepare = self.store.prepare
        entered, resume = Event(), Event()

        def delayed(*args):
            entered.set()
            if not resume.wait(timeout=5):
                raise TimeoutError("Audit preparation was not resumed")
            return prepare(*args)

        with patch.object(self.store, "prepare", delayed), ThreadPoolExecutor(max_workers=1) as executor:
            audit = executor.submit(self.audit)
            try:
                self.assertTrue(entered.wait(timeout=5))
                connection = sqlite3.connect(self.store.database, timeout=0.2)
                try:
                    connection.execute("BEGIN IMMEDIATE")
                    connection.rollback()
                finally:
                    connection.close()
            finally:
                resume.set()
            self.assertEqual(audit.result(timeout=5).report.verdict, "violations")

    def test_concurrent_replays_publish_one_result(self):
        prepare = self.store.prepare
        both_preparing = Barrier(2, timeout=5)

        def synchronized(*args):
            both_preparing.wait()
            return prepare(*args)

        with patch.object(self.store, "prepare", synchronized), ThreadPoolExecutor(max_workers=2) as executor:
            first = executor.submit(self.audit)
            second = executor.submit(self.audit)
            result = first.result(timeout=10)
            self.assertEqual(second.result(timeout=10), result)

        self.assertEqual(list(self.store.artifacts.iterdir()), [self.store.artifacts / str(result.version.id)])
        self.assertEqual(self.audit(), result)
        with self.assertRaises(ApiError) as error:
            self.audit(SVG.replace(b'height="100"', b'height="101"'))
        self.assertEqual(error.exception.code, "idempotency_conflict")
