from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from backend.errors import ApiError
from backend.store import Store
from backend.workspace_commands import WorkspaceCommands
from backend.workspace_contracts import ProjectInput
from backend.workspace_graph import GraphCreate, GraphEditing
from backend.workspace_store import WorkspaceStore


class WorkspaceFolderTests(TestCase):
    def setUp(self):
        from backend.workspace_folders import FolderEditing

        self.directory = Path(self.enterContext(TemporaryDirectory()))
        self.store = WorkspaceStore(Store(self.directory))
        commands = WorkspaceCommands(self.store, cloud_mode=False)
        self.project = commands.create_project(ProjectInput(name="Участок"), "first")
        self.other = commands.create_project(
            ProjectInput(name="Другой участок"), "other"
        )
        self.document = (
            GraphEditing(self.store)
            .create(self.project.id, GraphCreate(name="Контур"), "doc")
            .document_id
        )
        self.folders = FolderEditing(self.store)

    def test_nested_folders_and_placement_survive_reopening_the_store(self):
        from backend.workspace_folders import (
            FolderCreate,
            FolderEditing,
            FolderPlacement,
        )

        plant = self.folders.create(self.project.id, FolderCreate(name="Цех"), "plant")
        section = self.folders.create(
            self.project.id, FolderCreate(name="Линия", parent_id=plant.id), "section"
        )
        placement = FolderPlacement(folder_id=section.id)
        self.assertEqual(
            self.folders.place(self.document, placement, "move"), placement
        )

        reopened = FolderEditing(WorkspaceStore(Store(self.directory)))
        tree = reopened.get(self.project.id)
        self.assertEqual(
            [(folder.name, folder.parent_id) for folder in tree.folders],
            [("Цех", None), ("Линия", plant.id)],
        )
        self.assertEqual(tree.placements, {self.document: section.id})
        self.assertEqual(reopened.get(self.other.id).folders, [])
        reopened.place(self.document, FolderPlacement(folder_id=None), "remove")
        self.assertEqual(reopened.get(self.project.id).placements, {})

    def test_parent_and_target_folder_must_belong_to_the_same_project(self):
        from backend.workspace_folders import FolderCreate, FolderPlacement

        outside = self.folders.create(
            self.other.id, FolderCreate(name="Чужая папка"), "outside"
        )
        with self.assertRaises(ApiError) as create_error:
            self.folders.create(
                self.project.id,
                FolderCreate(name="Линия", parent_id=outside.id),
                "cross-create",
            )
        with self.assertRaises(ApiError) as place_error:
            self.folders.place(
                self.document, FolderPlacement(folder_id=outside.id), "cross-place"
            )
        self.assertEqual(
            (create_error.exception.status, place_error.exception.status), (404, 404)
        )
        self.assertEqual(self.folders.get(self.project.id).folders, [])
        self.assertEqual(self.folders.get(self.project.id).placements, {})

    def test_folder_depth_is_bounded(self):
        from backend.workspace_folders import FolderCreate

        parent_id = None
        for level in range(1, 9):
            folder = self.folders.create(
                self.project.id,
                FolderCreate(name=f"Уровень {level}", parent_id=parent_id),
                f"level-{level}",
            )
            parent_id = folder.id
        with self.assertRaises(ApiError) as error:
            self.folders.create(
                self.project.id,
                FolderCreate(name="Девятый", parent_id=parent_id),
                "too-deep",
            )
        self.assertEqual(
            (error.exception.status, error.exception.code), (400, "folder_depth_limit")
        )
        self.assertEqual(len(self.folders.get(self.project.id).folders), 8)

    def test_replaying_placement_preserves_a_more_recent_move(self):
        from backend.workspace_folders import FolderCreate, FolderPlacement

        body = FolderCreate(name="Цех")
        first = self.folders.create(self.project.id, body, "first-folder")
        self.assertEqual(
            self.folders.create(self.project.id, body, "first-folder"), first
        )
        second = self.folders.create(
            self.project.id, FolderCreate(name="Склад"), "second-folder"
        )
        first_move = FolderPlacement(folder_id=first.id)
        second_move = FolderPlacement(folder_id=second.id)
        self.folders.place(self.document, first_move, "first-move")
        self.folders.place(self.document, second_move, "second-move")
        self.assertEqual(
            self.folders.place(self.document, first_move, "first-move"), first_move
        )
        self.assertEqual(
            self.folders.get(self.project.id).placements, {self.document: second.id}
        )
        with self.assertRaises(ApiError) as error:
            self.folders.place(self.document, second_move, "first-move")
        self.assertEqual(error.exception.code, "idempotency_conflict")

    def test_rename_and_move_folder_prevents_cycles_and_excess_depth(self):
        from backend.workspace_folders import FolderCreate, FolderMove, FolderRename

        root = self.folders.create(self.project.id, FolderCreate(name="Секция"), "r")
        child = self.folders.create(
            self.project.id, FolderCreate(name="Узел", parent_id=root.id), "c"
        )
        other = self.folders.create(self.project.id, FolderCreate(name="Резерв"), "o")

        renamed = self.folders.rename(root.id, FolderRename(name="Блок 1"), "ren")
        self.assertEqual(renamed.name, "Блок 1")

        moved = self.folders.move(child.id, FolderMove(parent_id=other.id), "mov")
        self.assertEqual(moved.parent_id, other.id)
        self.assertEqual(
            [f.parent_id for f in self.folders.get(self.project.id).folders if f.id == child.id],
            [other.id],
        )

        with self.assertRaises(ApiError) as cycle_err:
            self.folders.move(other.id, FolderMove(parent_id=child.id), "cyc")
        self.assertEqual(cycle_err.exception.code, "folder_cycle")

        deep = other.id
        for idx in range(7):
            deep = self.folders.create(
                self.project.id,
                FolderCreate(name=f"Глубь {idx}", parent_id=deep),
                f"d-{idx}",
            ).id
        branch = self.folders.create(self.project.id, FolderCreate(name="Пара"), "b")
        with self.assertRaises(ApiError) as depth_err:
            self.folders.move(branch.id, FolderMove(parent_id=deep), "dep")
        self.assertEqual(depth_err.exception.code, "folder_depth_limit")
