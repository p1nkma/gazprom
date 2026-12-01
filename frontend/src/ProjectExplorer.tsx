import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  Check,
  EditPencil,
  Folder as FolderIcon,
  FolderPlus,
  MoreHoriz,
  NavArrowRight,
  OpenNewWindow,
  Page,
  PagePlus,
  Search,
} from "iconoir-react";
import type { Document, Folder } from "./api";
import "./project-explorer.css";

export interface ProjectExplorerProps {
  documents: Document[];
  folders: Folder[];
  placements: Record<string, string>;
  activeDocumentId: string;
  query: string;
  onQueryChange: (q: string) => void;
  disabled?: boolean;
  onOpenDocument: (id: string) => void;
  onStartNewSheet: (parentFolderId?: string | null) => void;
  onStartNewFolder: (parentFolderId?: string | null) => void;
  onRenameDocument: (id: string, name: string) => Promise<void>;
  onMoveDocument: (documentId: string, folderId: string | null) => Promise<void>;
  onRenameFolder?: (id: string, name: string) => Promise<void>;
  onMoveFolder?: (id: string, parentId: string | null) => Promise<void>;
}

type EntityKind = "document" | "folder";

interface RenameState {
  kind: EntityKind;
  id: string;
  value: string;
}

interface MenuState {
  kind: EntityKind;
  id: string;
  x: number;
  y: number;
  moveOpen: boolean;
  source: "context" | "button";
}

interface DragPayload {
  kind: EntityKind;
  id: string;
}

const DRAG_MIME = "application/x-case8-explorer";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    return true;
  }
  return target.isContentEditable;
}

function buildFolderPathLabel(folderId: string, folderMap: Map<string, Folder>): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let current: Folder | undefined = folderMap.get(folderId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    parts.unshift(current.name);
    current = current.parent_id ? folderMap.get(current.parent_id) : undefined;
  }
  return parts.join(" / ");
}

function collectDescendantIds(
  rootId: string,
  foldersByParent: Map<string | null, Folder[]>,
): Set<string> {
  const result = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length > 0) {
    const currentId = stack.pop();
    if (!currentId) continue;
    const children = foldersByParent.get(currentId) ?? [];
    for (const child of children) {
      if (!result.has(child.id)) {
        result.add(child.id);
        stack.push(child.id);
      }
    }
  }
  return result;
}

function runAsync(task: Promise<void>): void {
  void task.catch(() => {
    // Caller handles error presentation.
  });
}

function readDragPayload(event: DragEvent, fallback: DragPayload | null): DragPayload | null {
  try {
    const raw = event.dataTransfer.getData(DRAG_MIME);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DragPayload>;
      if ((parsed.kind === "document" || parsed.kind === "folder") && typeof parsed.id === "string") {
        return { kind: parsed.kind, id: parsed.id };
      }
    }
  } catch {
    // Ignore malformed external drag data and fall back to in-component drag ref.
  }
  return fallback;
}

export function ProjectExplorer({
  documents,
  folders,
  placements,
  activeDocumentId,
  query,
  onQueryChange,
  disabled = false,
  onOpenDocument,
  onStartNewSheet,
  onStartNewFolder,
  onRenameDocument,
  onMoveDocument,
  onRenameFolder,
  onMoveFolder,
}: ProjectExplorerProps) {
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [rename, setRename] = useState<RenameState | null>(null);
  const [savingRename, setSavingRename] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dragging, setDragging] = useState<DragPayload | null>(null);
  const [dropTarget, setDropTarget] = useState<string | "root" | null>(null);

  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameCancelledRef = useRef(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragPayload | null>(null);

  const folderMap = useMemo(() => new Map(folders.map((folder) => [folder.id, folder])), [folders]);
  const documentMap = useMemo(() => new Map(documents.map((doc) => [doc.id, doc])), [documents]);

  const { foldersByParent, docsByParent } = useMemo(() => {
    const fMap = new Map<string | null, Folder[]>();
    const dMap = new Map<string | null, Document[]>();
    for (const folder of folders) {
      const parentId = folder.parent_id && folderMap.has(folder.parent_id) ? folder.parent_id : null;
      const list = fMap.get(parentId) ?? [];
      list.push(folder);
      fMap.set(parentId, list);
    }
    for (const doc of documents) {
      const rawParent = placements[doc.id] ?? null;
      const parentId = rawParent && folderMap.has(rawParent) ? rawParent : null;
      const list = dMap.get(parentId) ?? [];
      list.push(doc);
      dMap.set(parentId, list);
    }
    return { foldersByParent: fMap, docsByParent: dMap };
  }, [documents, folderMap, folders, placements]);

  const normalizedQuery = query.trim().toLocaleLowerCase();

  const searchState = useMemo(() => {
    if (!normalizedQuery) {
      return {
        active: false,
        visibleFolders: new Set(folders.map((folder) => folder.id)),
        visibleDocs: new Set(documents.map((doc) => doc.id)),
        forceOpenFolders: new Set<string>(),
      };
    }

    const visibleFolders = new Set<string>();
    const visibleDocs = new Set<string>();
    const forceOpenFolders = new Set<string>();

    const visit = (parentId: string | null): boolean => {
      let branchMatched = false;
      for (const folder of foldersByParent.get(parentId) ?? []) {
        const selfMatches = folder.name.toLocaleLowerCase().includes(normalizedQuery);
        const childMatches = visit(folder.id);
        if (selfMatches || childMatches) {
          visibleFolders.add(folder.id);
          if (childMatches) forceOpenFolders.add(folder.id);
          branchMatched = true;
        }
      }
      for (const doc of docsByParent.get(parentId) ?? []) {
        if (doc.name.toLocaleLowerCase().includes(normalizedQuery)) {
          visibleDocs.add(doc.id);
          branchMatched = true;
        }
      }
      return branchMatched;
    };

    visit(null);
    return { active: true, visibleFolders, visibleDocs, forceOpenFolders };
  }, [docsByParent, documents, folders, foldersByParent, normalizedQuery]);

  useEffect(() => {
    if (!rename) return;
    renameCancelledRef.current = false;
    const input = renameInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [rename?.id, rename?.kind]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent) => {
      const node = menuRef.current;
      if (node && event.target instanceof Node && node.contains(event.target)) return;
      setMenu(null);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenu(null);
      }
    };
    const onWindowBlur = () => setMenu(null);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [menu !== null]);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const margin = 8;
    const maxX = Math.max(margin, window.innerWidth - rect.width - margin);
    const maxY = Math.max(margin, window.innerHeight - rect.height - margin);
    const clampedX = Math.max(margin, Math.min(menu.x, maxX));
    const clampedY = Math.max(margin, Math.min(menu.y, maxY));
    if (clampedX !== menu.x || clampedY !== menu.y) {
      setMenu((prev) => (prev ? { ...prev, x: clampedX, y: clampedY } : null));
    }
  }, [menu?.x, menu?.y, menu?.moveOpen, menu?.id, menu?.kind]);

  useEffect(() => {
    if (!menu) return;
    const firstItem = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    firstItem?.focus();
  }, [menu?.id, menu?.kind]);

  function toggleFolder(folderId: string) {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }

  function startRename(kind: EntityKind, id: string, currentName: string) {
    if (disabled) return;
    if (kind === "folder" && !onRenameFolder) return;
    setMenu(null);
    setRename({ kind, id, value: currentName });
  }

  async function commitRename() {
    if (!rename || savingRename || renameCancelledRef.current) return;
    const trimmed = rename.value.trim();
    const currentName =
      rename.kind === "document"
        ? documentMap.get(rename.id)?.name
        : folderMap.get(rename.id)?.name;

    if (!trimmed || trimmed === currentName) {
      setRename(null);
      return;
    }

    setSavingRename(true);
    try {
      if (rename.kind === "document") {
        await onRenameDocument(rename.id, trimmed);
      } else if (onRenameFolder) {
        await onRenameFolder(rename.id, trimmed);
      }
      setRename(null);
    } catch {
      // Caller handles error presentation; close inline input cleanly on failure.
      setRename(null);
    } finally {
      setSavingRename(false);
    }
  }

  function cancelRename() {
    renameCancelledRef.current = true;
    setRename(null);
  }

  function handleRenameKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void commitRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelRename();
    }
  }

  function openContextMenu(event: MouseEvent, kind: EntityKind, id: string) {
    event.preventDefault();
    event.stopPropagation();
    setMenu({
      kind,
      id,
      x: event.clientX,
      y: event.clientY,
      moveOpen: false,
      source: "context",
    });
  }

  function toggleButtonMenu(event: MouseEvent<HTMLButtonElement>, kind: EntityKind, id: string) {
    event.stopPropagation();
    if (menu && menu.kind === kind && menu.id === id && menu.source === "button") {
      setMenu(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({
      kind,
      id,
      x: rect.left,
      y: rect.bottom + 4,
      moveOpen: false,
      source: "button",
    });
  }

  function canDropOnFolder(payload: DragPayload | null, targetFolderId: string): boolean {
    if (!payload || disabled) return false;
    if (payload.kind === "document") return true;
    if (!onMoveFolder) return false;
    const descendants = collectDescendantIds(payload.id, foldersByParent);
    return !descendants.has(targetFolderId);
  }

  function currentParentOf(payload: DragPayload | null): string | null {
    if (!payload) return null;
    if (payload.kind === "document") {
      const raw = placements[payload.id] ?? null;
      return raw && folderMap.has(raw) ? raw : null;
    }
    const folder = folderMap.get(payload.id);
    if (!folder) return null;
    return folder.parent_id && folderMap.has(folder.parent_id) ? folder.parent_id : null;
  }

  function handleDragStart(event: DragEvent, kind: EntityKind, id: string) {
    if (disabled) {
      event.preventDefault();
      return;
    }
    const payload: DragPayload = { kind, id };
    dragRef.current = payload;
    setDragging(payload);
    setMenu(null);
    event.dataTransfer.effectAllowed = "move";
    try {
      event.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload));
      event.dataTransfer.setData("text/plain", id);
    } catch {
      // Ignore restricted dataTransfer environments.
    }
  }

  function clearDragState() {
    dragRef.current = null;
    setDragging(null);
    setDropTarget(null);
  }

  function handleFolderDragOver(event: DragEvent, folderId: string) {
    const payload = dragRef.current;
    if (!canDropOnFolder(payload, folderId)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    if (dropTarget !== folderId) setDropTarget(folderId);
  }

  function handleFolderDrop(event: DragEvent, folderId: string) {
    const payload = readDragPayload(event, dragRef.current);
    if (!canDropOnFolder(payload, folderId) || !payload) return;
    event.preventDefault();
    event.stopPropagation();
    const prevParent = currentParentOf(payload);
    clearDragState();
    if (prevParent === folderId) return;
    if (payload.kind === "document") {
      runAsync(onMoveDocument(payload.id, folderId));
    } else if (onMoveFolder) {
      runAsync(onMoveFolder(payload.id, folderId));
    }
  }

  function handleRootDragOver(event: DragEvent) {
    const payload = dragRef.current;
    if (!payload || disabled) return;
    if (payload.kind === "folder" && !onMoveFolder) return;
    if (currentParentOf(payload) === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dropTarget !== "root") setDropTarget("root");
  }

  function handleRootDrop(event: DragEvent) {
    const payload = readDragPayload(event, dragRef.current);
    if (!payload || disabled) return;
    if (payload.kind === "folder" && !onMoveFolder) return;
    const prevParent = currentParentOf(payload);
    clearDragState();
    if (prevParent === null) return;
    event.preventDefault();
    if (payload.kind === "document") {
      runAsync(onMoveDocument(payload.id, null));
    } else if (onMoveFolder) {
      runAsync(onMoveFolder(payload.id, null));
    }
  }

  function renderRenameRow(kind: EntityKind, currentName: string): ReactNode {
    return (
      <div className="pe-rename-row">
        {kind === "folder" ? (
          <FolderIcon className="pe-item-icon" width={15} height={15} strokeWidth={1.6} aria-hidden="true" />
        ) : (
          <Page className="pe-item-icon" width={15} height={15} strokeWidth={1.6} aria-hidden="true" />
        )}
        <input
          ref={renameInputRef}
          type="text"
          className="pe-rename-input"
          aria-label={kind === "folder" ? `Новое имя папки ${currentName}` : `Новое имя листа ${currentName}`}
          maxLength={120}
          disabled={savingRename}
          value={rename?.value ?? ""}
          onChange={(event) => setRename((prev) => (prev ? { ...prev, value: event.target.value } : null))}
          onKeyDown={handleRenameKeyDown}
          onBlur={() => void commitRename()}
        />
      </div>
    );
  }

  function renderBranch(parentId: string | null): ReactNode {
    const childFolders = (foldersByParent.get(parentId) ?? []).filter((folder) =>
      searchState.visibleFolders.has(folder.id),
    );
    const childDocs = (docsByParent.get(parentId) ?? []).filter((doc) =>
      searchState.visibleDocs.has(doc.id),
    );

    if (childFolders.length === 0 && childDocs.length === 0) return null;

    return (
      <div className={parentId === null ? "pe-list" : "pe-list pe-children"}>
        {childFolders.map((folder) => {
          const isOpen = searchState.active
            ? searchState.forceOpenFolders.has(folder.id) || !collapsedIds.has(folder.id)
            : !collapsedIds.has(folder.id);
          const isRenaming = rename?.kind === "folder" && rename.id === folder.id;
          const isMenuOpen = menu?.kind === "folder" && menu.id === folder.id;
          const isDropHere = dropTarget === folder.id;

          return (
            <div
              key={folder.id}
              className={`pe-folder-node${isDropHere ? " is-drop-target" : ""}`}
              onDragOver={(event) => handleFolderDragOver(event, folder.id)}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dropTarget === folder.id) {
                  setDropTarget(null);
                }
              }}
              onDrop={(event) => handleFolderDrop(event, folder.id)}
            >
              {isRenaming ? (
                renderRenameRow("folder", folder.name)
              ) : (
                <button
                  type="button"
                  className={`pe-more-btn${isMenuOpen ? " is-open" : ""}`}
                  aria-label={`Действия для папки ${folder.name}`}
                  aria-haspopup="menu"
                  aria-expanded={isMenuOpen}
                  title="Действия"
                  onClick={(event) => toggleButtonMenu(event, "folder", folder.id)}
                >
                  <MoreHoriz width={14} height={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}

              <details className="project-folder pe-folder" open={isOpen}>
                <summary
                  className={`pe-folder-summary${isDropHere ? " is-drop-target" : ""}`}
                  hidden={isRenaming}
                  draggable={!disabled && Boolean(onMoveFolder) && !isRenaming}
                  onClick={(event) => {
                    event.preventDefault();
                    toggleFolder(folder.id);
                  }}
                  onContextMenu={(event) => openContextMenu(event, "folder", folder.id)}
                  onKeyDown={(event) => {
                    if (isEditableTarget(event.target)) return;
                    if (event.key === "F2" && onRenameFolder && !disabled) {
                      event.preventDefault();
                      event.stopPropagation();
                      startRename("folder", folder.id, folder.name);
                    } else if (event.key === "ArrowRight" && !isOpen) {
                      event.preventDefault();
                      toggleFolder(folder.id);
                    } else if (event.key === "ArrowLeft" && isOpen) {
                      event.preventDefault();
                      toggleFolder(folder.id);
                    }
                  }}
                  onDragStart={(event) => {
                    if (!onMoveFolder) return;
                    handleDragStart(event, "folder", folder.id);
                  }}
                  onDragEnd={clearDragState}
                >
                  <span className="pe-chevron" aria-hidden="true">
                    <NavArrowRight width={12} height={12} strokeWidth={1.9} />
                  </span>
                  <FolderIcon className="pe-item-icon" width={15} height={15} strokeWidth={1.55} aria-hidden="true" />
                  <span className="pe-item-label">{folder.name}</span>
                </summary>
                {renderBranch(folder.id)}
              </details>
            </div>
          );
        })}

        {childDocs.map((doc) => {
          const isActive = doc.id === activeDocumentId;
          const isRenaming = rename?.kind === "document" && rename.id === doc.id;
          const isMenuOpen = menu?.kind === "document" && menu.id === doc.id;
          const isDragging = dragging?.kind === "document" && dragging.id === doc.id;

          return (
            <div key={doc.id} className={`pe-doc-row${isDragging ? " is-dragging" : ""}`}>
              {isRenaming ? (
                renderRenameRow("document", doc.name)
              ) : (
                <>
                  <button
                    type="button"
                    className="sidebar-entry pe-doc-btn"
                    aria-current={isActive ? "true" : undefined}
                    draggable={!disabled}
                    onClick={() => onOpenDocument(doc.id)}
                    onContextMenu={(event) => openContextMenu(event, "document", doc.id)}
                    onKeyDown={(event) => {
                      if (isEditableTarget(event.target)) return;
                      if (event.key === "F2" && !disabled) {
                        event.preventDefault();
                        event.stopPropagation();
                        startRename("document", doc.id, doc.name);
                      }
                    }}
                    onDragStart={(event) => handleDragStart(event, "document", doc.id)}
                    onDragEnd={clearDragState}
                  >
                    <Page className="pe-item-icon" width={15} height={15} strokeWidth={1.55} aria-hidden="true" />
                    <span className="pe-item-label">{doc.name}</span>
                  </button>
                  <button
                    type="button"
                    className={`pe-more-btn${isMenuOpen ? " is-open" : ""}`}
                    aria-label={`Действия для листа ${doc.name}`}
                    aria-haspopup="menu"
                    aria-expanded={isMenuOpen}
                    title="Действия"
                    onClick={(event) => toggleButtonMenu(event, "document", doc.id)}
                  >
                    <MoreHoriz width={14} height={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  const activeMenuDoc = menu?.kind === "document" ? documentMap.get(menu.id) : undefined;
  const activeMenuFolder = menu?.kind === "folder" ? folderMap.get(menu.id) : undefined;

  const folderMoveOptions = useMemo(() => {
    if (!menu || !menu.moveOpen) return [];
    const excluded =
      menu.kind === "folder"
        ? collectDescendantIds(menu.id, foldersByParent)
        : new Set<string>();
    return folders
      .filter((folder) => !excluded.has(folder.id))
      .map((folder) => ({
        id: folder.id,
        label: buildFolderPathLabel(folder.id, folderMap),
      }));
  }, [folderMap, folders, foldersByParent, menu]);

  function renderMoveSubmenu(
    groupLabel: string,
    currentParentId: string | null,
    onSelect: (targetFolderId: string | null) => Promise<void>,
  ): ReactNode {
    const normalizedCurrent = currentParentId && folderMap.has(currentParentId) ? currentParentId : null;
    return (
      <div className="pe-submenu" role="group" aria-label={groupLabel}>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={normalizedCurrent === null}
          disabled={disabled || normalizedCurrent === null}
          className="pe-menu-item pe-submenu-item"
          onClick={() => {
            setMenu(null);
            runAsync(onSelect(null));
          }}
        >
          <span className="pe-menu-item-main">
            <span>Корень проекта</span>
          </span>
          {normalizedCurrent === null && <Check width={13} height={13} strokeWidth={2} aria-hidden="true" />}
        </button>
        {folderMoveOptions.map((option) => {
          const isCurrent = normalizedCurrent === option.id;
          return (
            <button
              key={option.id}
              type="button"
              role="menuitemradio"
              aria-checked={isCurrent}
              disabled={disabled || isCurrent}
              className="pe-menu-item pe-submenu-item"
              onClick={() => {
                setMenu(null);
                runAsync(onSelect(option.id));
              }}
            >
              <span className="pe-menu-item-main">
                <span>{option.label}</span>
              </span>
              {isCurrent && <Check width={13} height={13} strokeWidth={2} aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    );
  }

  const showRootDropzone = dragging !== null && currentParentOf(dragging) !== null;
  const hasAnyItems = documents.length > 0 || folders.length > 0;
  const hasVisibleItems = searchState.visibleDocs.size > 0 || searchState.visibleFolders.size > 0;

  return (
    <div className="pe-explorer">
      <div className="pe-header">
        <span className="pe-title">Листы проекта</span>
        <div className="pe-header-actions">
          <button
            type="button"
            className="pe-icon-btn"
            aria-label="Новый лист"
            title="Новый лист"
            disabled={disabled}
            onClick={() => onStartNewSheet(null)}
          >
            <PagePlus width={16} height={16} strokeWidth={1.65} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="pe-icon-btn"
            aria-label="Новая папка"
            title="Новая папка"
            disabled={disabled}
            onClick={() => onStartNewFolder(null)}
          >
            <FolderPlus width={16} height={16} strokeWidth={1.65} aria-hidden="true" />
          </button>
        </div>
      </div>

      <label className="pe-search">
        <Search width={14} height={14} strokeWidth={1.65} aria-hidden="true" />
        <input
          type="search"
          aria-label="Найти лист"
          placeholder="Поиск по проекту"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
        />
      </label>

      <div
        className={`pe-tree${dropTarget === "root" ? " is-root-drop-target" : ""}`}
        onDragOver={handleRootDragOver}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dropTarget === "root") {
            setDropTarget(null);
          }
        }}
        onDrop={handleRootDrop}
      >
        {showRootDropzone && (
          <div
            className={`pe-root-dropzone${dropTarget === "root" ? " is-drop-target" : ""}`}
            onDragOver={handleRootDragOver}
            onDrop={handleRootDrop}
          >
            Корень проекта
          </div>
        )}
        {renderBranch(null)}
        {!hasAnyItems && <p className="pe-empty">Загрузите файл или создайте схему.</p>}
        {hasAnyItems && !hasVisibleItems && <p className="pe-empty">Ничего не найдено.</p>}
      </div>

      {menu && (activeMenuDoc || activeMenuFolder) && (
        <div
          ref={menuRef}
          className="pe-menu"
          role="menu"
          aria-label={
            activeMenuDoc
              ? `Действия для листа ${activeMenuDoc.name}`
              : `Действия для папки ${activeMenuFolder?.name ?? ""}`
          }
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
        >
          {activeMenuDoc && (
            <>
              <button
                type="button"
                role="menuitem"
                className="pe-menu-item"
                onClick={() => {
                  onOpenDocument(activeMenuDoc.id);
                  setMenu(null);
                }}
              >
                <span className="pe-menu-item-main">
                  <OpenNewWindow width={14} height={14} strokeWidth={1.65} aria-hidden="true" />
                  <span>Открыть</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="pe-menu-item"
                disabled={disabled}
                onClick={() => startRename("document", activeMenuDoc.id, activeMenuDoc.name)}
              >
                <span className="pe-menu-item-main">
                  <EditPencil width={14} height={14} strokeWidth={1.65} aria-hidden="true" />
                  <span>Переименовать (F2)</span>
                </span>
              </button>
              <div className="pe-menu-separator" role="separator" />
              <button
                type="button"
                role="menuitem"
                aria-expanded={menu.moveOpen}
                className="pe-menu-item"
                disabled={disabled}
                onClick={() => setMenu((prev) => (prev ? { ...prev, moveOpen: !prev.moveOpen } : null))}
              >
                <span className="pe-menu-item-main">
                  <FolderIcon width={14} height={14} strokeWidth={1.65} aria-hidden="true" />
                  <span>Переместить в папку…</span>
                </span>
                <NavArrowRight width={13} height={13} strokeWidth={1.75} aria-hidden="true" />
              </button>
              {menu.moveOpen &&
                renderMoveSubmenu(
                  "Выбор папки назначения",
                  placements[activeMenuDoc.id] ?? null,
                  (targetFolderId) => onMoveDocument(activeMenuDoc.id, targetFolderId),
                )}
            </>
          )}

          {activeMenuFolder && (
            <>
              <button
                type="button"
                role="menuitem"
                className="pe-menu-item"
                disabled={disabled}
                onClick={() => {
                  const id = activeMenuFolder.id;
                  setMenu(null);
                  onStartNewSheet(id);
                }}
              >
                <span className="pe-menu-item-main">
                  <PagePlus width={14} height={14} strokeWidth={1.65} aria-hidden="true" />
                  <span>Новый лист в папке</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="pe-menu-item"
                disabled={disabled}
                onClick={() => {
                  const id = activeMenuFolder.id;
                  setMenu(null);
                  onStartNewFolder(id);
                }}
              >
                <span className="pe-menu-item-main">
                  <FolderPlus width={14} height={14} strokeWidth={1.65} aria-hidden="true" />
                  <span>Новая подпапка</span>
                </span>
              </button>
              {onRenameFolder && (
                <button
                  type="button"
                  role="menuitem"
                  className="pe-menu-item"
                  disabled={disabled}
                  onClick={() => startRename("folder", activeMenuFolder.id, activeMenuFolder.name)}
                >
                  <span className="pe-menu-item-main">
                    <EditPencil width={14} height={14} strokeWidth={1.65} aria-hidden="true" />
                    <span>Переименовать (F2)</span>
                  </span>
                </button>
              )}
              {onMoveFolder && (
                <>
                  <div className="pe-menu-separator" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={menu.moveOpen}
                    className="pe-menu-item"
                    disabled={disabled}
                    onClick={() => setMenu((prev) => (prev ? { ...prev, moveOpen: !prev.moveOpen } : null))}
                  >
                    <span className="pe-menu-item-main">
                      <FolderIcon width={14} height={14} strokeWidth={1.65} aria-hidden="true" />
                      <span>Переместить в…</span>
                    </span>
                    <NavArrowRight width={13} height={13} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                  {menu.moveOpen &&
                    renderMoveSubmenu(
                      "Выбор родительской папки",
                      activeMenuFolder.parent_id,
                      (targetParentId) => onMoveFolder(activeMenuFolder.id, targetParentId),
                    )}
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default ProjectExplorer;
