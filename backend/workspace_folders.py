from uuid import UUID, uuid4

from pydantic import BaseModel

from .contracts import Contract
from .errors import ApiError
from .workspace_contracts import Document, Name, Project
from .workspace_store import (
    DB,
    WorkspaceStore,
    encode,
    idempotent,
    now,
    require,
    touch_project,
)

MAX_FOLDER_DEPTH = 8
FOLDER_SCHEMA = """
CREATE TABLE IF NOT EXISTS workspace_folders (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    parent_id TEXT,
    name TEXT NOT NULL,
    depth INTEGER NOT NULL,
    UNIQUE (project_id, id),
    FOREIGN KEY (project_id, parent_id) REFERENCES workspace_folders(project_id, id)
);
CREATE TABLE IF NOT EXISTS workspace_folder_placements (
    document_id TEXT PRIMARY KEY REFERENCES documents(id),
    folder_id TEXT NOT NULL REFERENCES workspace_folders(id)
);
"""


class FolderCreate(Contract):
    name: Name
    parent_id: UUID | None = None


class FolderRename(Contract):
    name: Name


class FolderMove(Contract):
    parent_id: UUID | None = None


class FolderPlacement(Contract):
    folder_id: UUID | None


class Folder(BaseModel):
    id: UUID
    parent_id: UUID | None
    name: str


class FolderTree(BaseModel):
    folders: list[Folder]
    placements: dict[UUID, UUID]


def folder_depth(db: DB, project_id: UUID, folder_id: UUID) -> int:
    result = db.execute(
        "SELECT depth FROM workspace_folders WHERE project_id = ? AND id = ?",
        (str(project_id), str(folder_id)),
    ).fetchone()
    if result is None:
        raise ApiError(404, "folder_not_found", "Папка недоступна в этом проекте")
    return result[0]


class FolderEditing:
    def __init__(self, store: WorkspaceStore):
        self.store = store
        with self.store.connect() as db:
            db.executescript(FOLDER_SCHEMA)

    def get(self, project_id: UUID) -> FolderTree:
        with self.store.connect() as db, db:
            db.execute("BEGIN")
            require(db, "projects", project_id, Project)
            folders = [
                Folder(id=id, parent_id=parent_id, name=name)
                for id, parent_id, name in db.execute(
                    "SELECT id, parent_id, name FROM workspace_folders WHERE project_id = ? ORDER BY rowid",
                    (str(project_id),),
                )
            ]
            placements = dict(
                db.execute(
                    """
                SELECT p.document_id, p.folder_id FROM workspace_folder_placements p
                JOIN documents d ON d.id = p.document_id
                JOIN workspace_folders f ON f.project_id = d.project_id AND f.id = p.folder_id
                WHERE d.project_id = ?
                """,
                    (str(project_id),),
                )
            )
        return FolderTree(folders=folders, placements=placements)

    def create(self, project_id: UUID, body: FolderCreate, key: str) -> Folder:
        with self.store.write() as (db, _):
            require(db, "projects", project_id, Project)

            def create() -> Folder:
                depth = (
                    1
                    if body.parent_id is None
                    else folder_depth(db, project_id, body.parent_id) + 1
                )
                if depth > MAX_FOLDER_DEPTH:
                    raise ApiError(
                        400,
                        "folder_depth_limit",
                        f"Допустимо до {MAX_FOLDER_DEPTH} уровней папок",
                    )
                folder = Folder(id=uuid4(), parent_id=body.parent_id, name=body.name)
                db.execute(
                    "INSERT INTO workspace_folders(id, project_id, parent_id, name, depth) VALUES (?, ?, ?, ?, ?)",
                    (
                        str(folder.id),
                        str(project_id),
                        str(folder.parent_id) if folder.parent_id else None,
                        folder.name,
                        depth,
                    ),
                )
                touch_project(db, project_id, now())
                return folder

            return idempotent(
                db, f"{project_id}:folder:create", key, encode(body), Folder, create
            )

    def place(
        self, document_id: UUID, body: FolderPlacement, key: str
    ) -> FolderPlacement:
        with self.store.write() as (db, _):
            document = require(db, "documents", document_id, Document)

            def place() -> FolderPlacement:
                if body.folder_id is None:
                    db.execute(
                        "DELETE FROM workspace_folder_placements WHERE document_id = ?",
                        (str(document_id),),
                    )
                else:
                    folder_depth(db, document.project_id, body.folder_id)
                    db.execute(
                        """
                        INSERT INTO workspace_folder_placements(document_id, folder_id) VALUES (?, ?)
                        ON CONFLICT(document_id) DO UPDATE SET folder_id = excluded.folder_id
                        """,
                        (str(document_id), str(body.folder_id)),
                    )
                touch_project(db, document.project_id, now())
                return body

            return idempotent(
                db,
                f"{document_id}:folder:place",
                key,
                encode(body),
                FolderPlacement,
                place,
            )

    def rename(self, folder_id: UUID, body: FolderRename, key: str) -> Folder:
        with self.store.write() as (db, _):
            row = db.execute(
                "SELECT project_id, parent_id FROM workspace_folders WHERE id = ?",
                (str(folder_id),),
            ).fetchone()
            if row is None:
                raise ApiError(404, "folder_not_found", "Папка не найдена")
            project_id, parent_id = UUID(row[0]), UUID(row[1]) if row[1] else None

            def perform() -> Folder:
                db.execute(
                    "UPDATE workspace_folders SET name = ? WHERE id = ?",
                    (body.name, str(folder_id)),
                )
                touch_project(db, project_id, now())
                return Folder(id=folder_id, parent_id=parent_id, name=body.name)

            return idempotent(
                db, f"{folder_id}:folder:rename", key, encode(body), Folder, perform
            )

    def move(self, folder_id: UUID, body: FolderMove, key: str) -> Folder:
        with self.store.write() as (db, _):
            row = db.execute(
                "SELECT project_id, name, depth FROM workspace_folders WHERE id = ?",
                (str(folder_id),),
            ).fetchone()
            if row is None:
                raise ApiError(404, "folder_not_found", "Папка не найдена")
            project_id, name, old_depth = UUID(row[0]), row[1], row[2]

            def perform() -> Folder:
                if body.parent_id == folder_id:
                    raise ApiError(400, "folder_cycle", "Нельзя переместить папку в саму себя")
                children_by_parent: dict[str | None, list[tuple[str, int]]] = {}
                for cid, pid, cdepth in db.execute(
                    "SELECT id, parent_id, depth FROM workspace_folders WHERE project_id = ?",
                    (str(project_id),),
                ):
                    children_by_parent.setdefault(pid, []).append((cid, cdepth))
                subtree: list[tuple[str, int]] = [(str(folder_id), old_depth)]
                idx = 0
                while idx < len(subtree):
                    curr_id, _ = subtree[idx]
                    subtree.extend(children_by_parent.get(curr_id, []))
                    idx += 1
                subtree_ids = {cid for cid, _ in subtree}
                if body.parent_id is not None and str(body.parent_id) in subtree_ids:
                    raise ApiError(400, "folder_cycle", "Нельзя переместить папку в дочернюю папку")
                new_depth = (
                    1
                    if body.parent_id is None
                    else folder_depth(db, project_id, body.parent_id) + 1
                )
                delta = new_depth - old_depth
                max_new_depth = max(cdepth + delta for _, cdepth in subtree)
                if max_new_depth > MAX_FOLDER_DEPTH:
                    raise ApiError(
                        400,
                        "folder_depth_limit",
                        f"Допустимо до {MAX_FOLDER_DEPTH} уровней папок",
                    )
                db.execute(
                    "UPDATE workspace_folders SET parent_id = ? WHERE id = ?",
                    (str(body.parent_id) if body.parent_id else None, str(folder_id)),
                )
                for cid, cdepth in subtree:
                    db.execute(
                        "UPDATE workspace_folders SET depth = ? WHERE id = ?",
                        (cdepth + delta, cid),
                    )
                touch_project(db, project_id, now())
                return Folder(id=folder_id, parent_id=body.parent_id, name=name)

            return idempotent(
                db, f"{folder_id}:folder:move", key, encode(body), Folder, perform
            )
