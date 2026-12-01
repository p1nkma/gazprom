import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type PointerEvent, type ReactNode } from "react";
import { BookStack, ChatBubble, ClipboardCheck, Folder, Page, Search, Settings, ShareIos } from "iconoir-react";
import {
  api, ApiError, artifactUrl, isJobPending, patchPreviewUrl, reportExportUrl,
  type AuditReport, type ChatDetail, type FolderTree, type Job,
  type Patch, type Project, type ProjectDetail, type RuntimeSettings, type Scene, type SymbolKind, type Version,
} from "./api";
import DiagramViewer from "./DiagramViewer";
import VersionChanges from "./VersionChanges";
import { CatalogPanel, SettingsPanel, type CanvasPreferences, type Theme } from "./WorkspacePanels";
import { AssistantConversation } from "./AssistantConversation";
import { ObjectCanvas } from "./ObjectCanvas";
import type { EditorGraph } from "./editorGraph";
import "./workspace-editor-layout.css";

type Region = [number, number, number, number];
type WorkspaceSection = "projects" | "dialogs" | "catalog" | "settings";
type Dock = "left" | "right" | "above" | "floating";

const sections = {
  projects: "Проекты",
  dialogs: "Диалоги",
  catalog: "Библиотека УГО",
  settings: "Настройки",
} as const;

const icons = { projects: Folder, dialogs: ChatBubble, catalog: BookStack, settings: Settings, file: Page, search: Search, export: ShareIos, audit: ClipboardCheck };

function Icon({ name }: { name: keyof typeof icons }) {
  const Symbol = icons[name];
  return <Symbol width={19} height={19} strokeWidth={1.55} aria-hidden="true" />;
}

function PanelDivider({ side, value, onChange }: { side: "left" | "right"; value: number; onChange: (value: number) => void }) {
  const start = useRef<{ x: number; value: number } | undefined>(undefined);
  const min = side === "left" ? 200 : 290;
  const max = side === "left" ? 320 : 460;
  const update = (next: number) => onChange(Math.max(min, Math.min(max, next)));
  return <div className={`editor-divider editor-divider-${side}`} role="separator" tabIndex={0} aria-orientation="vertical"
    aria-label={side === "left" ? "Ширина проводника" : "Ширина ассистента"} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
    onPointerDown={(event) => { start.current = { x: event.clientX, value }; event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={(event) => { if (start.current) update(start.current.value + (side === "left" ? 1 : -1) * (event.clientX - start.current.x)); }}
    onLostPointerCapture={() => { start.current = undefined; }}
    onKeyDown={(event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      update(value + (event.key === "ArrowLeft" ? -12 : 12));
    }} />;
}

function assignmentKey(id: string, revision: number) {
  return `${id}:${revision}`;
}

function chatAssignments(messages: ChatDetail["messages"]) {
  const prompts = new Map<string, string>();
  const assignments = new Map<string, { id: string; revision: number; label: string }>();
  for (const message of messages) {
    const jobs = message.refs.filter((ref) => ref.kind === "job");
    const job = jobs.at(-1);
    if (!job) continue;
    if (message.role === "user" && !prompts.has(job.id)) {
      const previousJob = jobs.length > 1 ? jobs[0] : undefined;
      const prompt = (previousJob && prompts.get(previousJob.id)) || message.text;
      prompts.set(job.id, prompt.replace(/\s+/g, " ").trim().slice(0, 120));
    }
    if (message.role === "assistant") {
      const intent = message.refs.find((ref) => ref.kind === "intent");
      if (intent && intent.revision !== null) {
        const key = assignmentKey(intent.id, intent.revision);
        const prompt = prompts.get(job.id);
        const date = displayDate(message.created_at);
        const label = prompt ? `${prompt} · ${date}` : `Задание от ${date}`;
        assignments.set(key, { id: intent.id, revision: intent.revision, label });
      }
    }
  }
  return assignments;
}

async function savedAssignment(
  version: Version,
  versions: Version[],
  reports: AuditReport[],
) {
  const versionsById = new Map(versions.map((item) => [item.id, item]));
  let ancestor = version;
  while (ancestor.origin !== "generated") {
    const parentId = ancestor.parent_id;
    if (!parentId) return undefined;
    ancestor = versionsById.get(parentId) ?? await api.version(parentId);
  }
  if (!ancestor.report_id) return undefined;
  const reportId = ancestor.report_id;
  const first = reports.find((item) => item.id === reportId) ?? await api.report(reportId);
  if (!first.intent_id || first.intent_revision === null) return undefined;
  return { id: first.intent_id, revision: first.intent_revision };
}

function displayDate(value: string) {
  return new Intl.DateTimeFormat("ru", { dateStyle: "short", timeStyle: "short" }).format(new Date(value));
}

function App() {
  const [section, setSection] = useState<WorkspaceSection>("projects");
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem("case8-theme");
    return saved === "dark" || saved === "system" ? saved : "light";
  });
  const [preferences, setPreferences] = useState<CanvasPreferences>(() => ({
    showGrid: localStorage.getItem("case8-grid") !== "false",
    showMinimap: localStorage.getItem("case8-minimap") !== "false",
    snapToGrid: localStorage.getItem("case8-snap") !== "false",
  }));
  const lastWorkspace = useRef({ projectId: localStorage.getItem("case8-project"), chatId: localStorage.getItem("case8-chat"), documentId: localStorage.getItem("case8-document") });
  const [projects, setProjects] = useState<Project[]>([]);
  const [settings, setSettings] = useState<RuntimeSettings>();
  const [projectId, setProjectId] = useState("");
  const [project, setProject] = useState<ProjectDetail>();
  const [folderTree, setFolderTree] = useState<{ projectId: string; tree: FolderTree }>();
  const [folderParent, setFolderParent] = useState("");
  const [chatId, setChatId] = useState("");
  const [chat, setChat] = useState<ChatDetail>();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [trackedJob, setTrackedJob] = useState("");
  const [tabs, setTabs] = useState<string[]>([]);
  const [documentId, setDocumentId] = useState("");
  const [pinnedVersion, setPinnedVersion] = useState("");
  const [versions, setVersions] = useState<{ documentId: string; items: Version[] }>();
  const [view, setView] = useState<{ version: Version; scene: Scene; reports: AuditReport[]; editor?: EditorGraph }>();
  const [selectedReport, setSelectedReport] = useState("");
  const [findingId, setFindingId] = useState("");
  const [hoveredFindingId, setHoveredFindingId] = useState<string | null>(null);
  const [region, setRegion] = useState<Region | null>(null);
  const [inspector, setInspector] = useState<"sheet" | "report" | "changes">("sheet");
  const [file, setFile] = useState<File>();
  const [origin, setOrigin] = useState<"" | "original" | "synthetic">("");
  const [assignmentSelection, setAssignmentSelection] = useState<{ chatId: string; versionId: string; key: string }>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [patch, setPatch] = useState<Patch>();
  const [pickedPatch, setPickedPatch] = useState<{ documentId: string; id: string }>();
  const [patchPreview, setPatchPreview] = useState(false);
  const [revision, refresh] = useState(0);
  const [newEntity, setNewEntity] = useState<"project" | "chat" | "sheet" | "folder" | null>(null);
  const [newName, setNewName] = useState("");
  const [query, setQuery] = useState("");
  const [dialogQuery, setDialogQuery] = useState("");
  const [htmlReportId, setHtmlReportId] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadDialog = useRef<HTMLDialogElement>(null);
  const canvasPanel = useRef<HTMLDivElement>(null);
  const sheetDialog = useRef<HTMLDialogElement>(null);
  const [quickCatalog, setQuickCatalog] = useState(() => localStorage.getItem("case8-library-open") === "true");
  const [catalogDock, setCatalogDock] = useState<Dock>(() => {
    const saved = localStorage.getItem("case8-library-dock");
    return saved === "left" || saved === "right" || saved === "above" ? saved : "floating";
  });
  const [catalogCollapsed, setCatalogCollapsed] = useState(() => localStorage.getItem("case8-library-collapsed") === "true");
  const [catalogOffset, setCatalogOffset] = useState(() => ({
    x: Number(localStorage.getItem("case8-library-x")) || 0,
    y: Number(localStorage.getItem("case8-library-y")) || 0,
  }));
  const catalogDrag = useRef<{ x: number; y: number; offset: { x: number; y: number } } | undefined>(undefined);
  const [catalogSize, setCatalogSize] = useState(() => {
    const number = Number(localStorage.getItem("case8-library-size"));
    return number >= 240 && number <= 560 ? number : 340;
  });
  const [panelWidths, setPanelWidths] = useState(() => {
    const left = Number(localStorage.getItem("case8-tree-width"));
    const right = Number(localStorage.getItem("case8-assistant-width"));
    return { left: left >= 200 && left <= 320 ? left : 244, right: right >= 290 && right <= 460 ? right : 350 };
  });
  const [fullscreen, setFullscreen] = useState(false);
  const [graphDirty, setGraphDirty] = useState(false);
  const graphDirtyRef = useRef(false);
  graphDirtyRef.current = graphDirty;
  const draftGraph = useRef<{ versionId: string; graph: EditorGraph } | null>(null);
  const [draftAudit, setDraftAudit] = useState<{
    documentId: string;
    baseVersionId: string;
    version: Version;
    report: AuditReport;
  }>();
  const [cloudAttested, setCloudAttested] = useState(false);
  const [insertion, setInsertion] = useState<{ kind: SymbolKind; requestId: string }>();
  const htmlReportDialog = useRef<HTMLDialogElement>(null);
  const tabLabels = useRef(new Map<string, HTMLButtonElement>());

  const dialog = chat?.id === chatId ? chat : undefined;
  const workspace = project?.id === projectId ? project : undefined;
  const documents = workspace?.documents ?? [];
  const folders = folderTree?.projectId === projectId ? folderTree.tree.folders : [];
  const placements = folderTree?.projectId === projectId ? folderTree.tree.placements : {};
  const activeDocument = documents.find((item) => item.id === documentId);
  const versionId = pinnedVersion || activeDocument?.current_version_id || "";
  const activeDocumentId = useRef(documentId);
  activeDocumentId.current = documentId;
  const bundle = view?.version.id === versionId ? view : undefined;
  const version = bundle?.version;
  const activeDraftAudit = draftAudit && draftAudit.documentId === documentId && draftAudit.baseVersionId === versionId
    ? draftAudit : undefined;
  const reports = activeDraftAudit ? [...(bundle?.reports ?? []), activeDraftAudit.report] : (bundle?.reports ?? []);
  const report = reports.find((item) => item.id === selectedReport) ?? reports.at(-1);
  const assignments = chatAssignments(dialog?.messages ?? []);
  const selectedAssignmentKey = assignmentSelection?.chatId === chatId && assignmentSelection.versionId === versionId
    ? assignmentSelection.key : "";
  const findings = report?.findings ?? [];
  const finding = findings.find((item) => item.id === findingId);
  const filename = activeDocument?.name ?? "Мнемосхема";
  const canCrop = settings?.synthetic_only === false &&
    version?.source_is_synthetic === false && version.source_artifact.media_type === "image/png";
  const currentJob = jobs.find((item) => item.id === trackedJob) ??
    jobs.find((item) => item.status === "needs_input") ?? jobs[0];
  const waitingJob = currentJob?.status === "needs_input" ? currentJob : undefined;
  const pending = Boolean(trackedJob) || jobs.some(isJobPending);
  const knownVersionIds = [versionId, version?.parent_id, activeDraftAudit?.version.id].filter(Boolean);
  const patchId = pickedPatch?.documentId === documentId ? pickedPatch.id : jobs.flatMap((item) => {
    const referencesVersion = item.result_refs.some(
      (ref) => ref.kind === "version" && knownVersionIds.includes(ref.id),
    );
    return referencesVersion ? item.result_refs.filter((ref) => ref.kind === "patch") : [];
  })[0]?.id;

  function showError(reason: unknown) {
    setError(reason instanceof Error ? reason.message : String(reason));
  }

  useEffect(() => {
    localStorage.setItem("case8-theme", theme);
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => { document.documentElement.dataset.theme = theme === "system" ? media.matches ? "dark" : "light" : theme; };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem("case8-grid", String(preferences.showGrid));
    localStorage.setItem("case8-minimap", String(preferences.showMinimap));
    localStorage.setItem("case8-snap", String(preferences.snapToGrid));
  }, [preferences]);

  useEffect(() => {
    localStorage.setItem("case8-library-dock", catalogDock);
    localStorage.setItem("case8-library-size", String(catalogSize));
    localStorage.setItem("case8-library-x", String(catalogOffset.x));
    localStorage.setItem("case8-library-y", String(catalogOffset.y));
    localStorage.setItem("case8-tree-width", String(panelWidths.left));
    localStorage.setItem("case8-assistant-width", String(panelWidths.right));
    localStorage.setItem("case8-library-open", String(quickCatalog));
    localStorage.setItem("case8-library-collapsed", String(catalogCollapsed));
  }, [catalogDock, catalogSize, catalogOffset, panelWidths, quickCatalog, catalogCollapsed]);

  useEffect(() => {
    if (!graphDirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [graphDirty]);

  useEffect(() => {
    if (projectId && chatId) {
      localStorage.setItem("case8-project", projectId);
      localStorage.setItem("case8-chat", chatId);
    }
  }, [projectId, chatId]);

  useEffect(() => { if (activeDocument) localStorage.setItem("case8-document", activeDocument.id); }, [activeDocument]);

  useEffect(() => {
    let canceled = false;
    Promise.all([api.projects(), api.settings()]).then(([list, config]) => {
      if (canceled) return;
      setProjects(list);
      setSettings(config);
      const saved = list.find((item) => item.id === lastWorkspace.current.projectId);
      setProjectId(saved?.id ?? list[0]?.id ?? "");
    }).catch((reason) => { if (!canceled) showError(reason); });
    return () => { canceled = true; };
  }, []);

  useEffect(() => {
    if (!projectId) return;
    let canceled = false;
    api.project(projectId).then((loaded) => {
      if (canceled) return;
      setProject(loaded);
      setChatId((current) => {
        const saved = lastWorkspace.current;
        return loaded.chats.find((item) => item.id === current)?.id ??
          loaded.chats.find((item) => loaded.id === saved.projectId && item.id === saved.chatId)?.id ??
          loaded.chats[0]?.id ?? "";
      });
      const savedDocument = loaded.documents.find((item) => item.id === lastWorkspace.current.documentId);
      const first = savedDocument?.id ?? loaded.documents[0]?.id;
      if (first) {
        setTabs((current) => current.length ? current : [first]);
        setDocumentId((current) => current || first);
      }
    }).catch((reason) => { if (!canceled) showError(reason); });
    return () => { canceled = true; };
  }, [projectId, revision]);

  useEffect(() => {
    if (!projectId) return;
    let canceled = false;
    api.folders(projectId).then((tree) => { if (!canceled) setFolderTree({ projectId, tree }); })
      .catch((reason) => { if (!canceled) showError(reason); });
    return () => { canceled = true; };
  }, [projectId, revision]);

  useEffect(() => {
    if (!chatId) return;
    let canceled = false;
    Promise.all([api.chat(chatId), api.jobs(chatId)]).then(([loadedChat, loadedJobs]) => {
      if (canceled) return;
      setChat(loadedChat);
      setJobs(loadedJobs);
      setTrackedJob((current) => current || loadedJobs.find(isJobPending)?.id || "");
    }).catch((reason) => { if (!canceled) showError(reason); });
    return () => { canceled = true; };
  }, [chatId, revision]);

  useEffect(() => {
    if (!trackedJob || !chatId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const job = await api.job(trackedJob, signal);
        if (signal.aborted) return;
        setJobs((current) => [job, ...current.filter((item) => item.id !== job.id)]);
        if (isJobPending(job)) {
          timer = setTimeout(poll, 650);
          return;
        }
        const resultVersion = job.result_refs.find((ref) => ref.kind === "version");
        const resultReport = job.result_refs.find((ref) => ref.kind === "report");
        if (resultVersion && (job.status === "completed" || job.status === "partial")) {
          const loaded = await api.version(resultVersion.id);
          if (signal.aborted) return;
          if (loaded.origin === "snapshot" && resultReport && loaded.document_id === activeDocumentId.current) {
            const loadedReport = await api.report(resultReport.id);
            if (signal.aborted) return;
            setDraftAudit({
              documentId: loaded.document_id,
              baseVersionId: loaded.parent_id ?? "",
              version: loaded,
              report: loadedReport,
            });
            setSelectedReport(loadedReport.id);
            setFindingId("");
            setInspector("report");
          } else if (!graphDirtyRef.current) {
            setDraftAudit(undefined);
            selectDocument(loaded.document_id, loaded.id);
            if (resultReport) {
              setSelectedReport(resultReport.id);
              setInspector("report");
            }
          }
        }
        setTrackedJob("");
        refresh((value) => value + 1);
      } catch (reason) {
        if (signal.aborted) return;
        showError(reason);
        timer = setTimeout(poll, 1800);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [trackedJob, chatId]);

  useEffect(() => {
    if (!documentId) return;
    let canceled = false;
    api.versions(documentId).then((items) => {
      if (!canceled) setVersions({ documentId, items });
    }).catch((reason) => { if (!canceled) showError(reason); });
    return () => { canceled = true; };
  }, [documentId, revision]);

  useEffect(() => {
    if (!versionId) return;
    let canceled = false;
    const editor = api.editorGraph(versionId).catch((reason) => {
      if (reason instanceof ApiError && reason.code === "editor_unsupported") return undefined;
      throw reason;
    });
    Promise.all([api.version(versionId), api.scene(versionId), api.reports(versionId), editor]).then(
      ([loaded, scene, storedReports, editor]) => {
        if (!canceled) setView({ version: loaded, scene, reports: storedReports, editor });
      },
    ).catch((reason) => { if (!canceled) showError(reason); });
    return () => { canceled = true; };
  }, [versionId, revision]);

  useEffect(() => {
    setPatch(undefined);
    setPatchPreview(false);
    if (!patchId) return;
    let canceled = false;
    api.patch(patchId).then((result) => {
      if (!canceled) setPatch(result);
    }).catch((reason) => { if (!canceled) showError(reason); });
    return () => { canceled = true; };
  }, [patchId, versionId, revision]);

  function selectDocument(id: string, exactVersion = "") {
    if (id !== documentId || exactVersion !== versionId) {
      setGraphDirty(false);
      setDraftAudit(undefined);
      draftGraph.current = null;
    }
    if (id) setTabs((current) => current.includes(id) ? current : [...current, id]);
    setDocumentId(id);
    setPinnedVersion(exactVersion);
    setSelectedReport("");
    setFindingId("");
    setPickedPatch(undefined);
    setRegion(null);
    setInsertion(undefined);
    setInspector("sheet");
  }

  function discardDraft() {
    return !graphDirty || window.confirm("Перейти без сохранения изменений на текущем листе?");
  }

  function openDocument(id: string) {
    if (id === documentId && !pinnedVersion) return;
    if (discardDraft()) selectDocument(id);
  }

  function chooseChat(id: string) {
    if (id === chatId) return;
    setChatId(id);
    setJobs([]);
    setTrackedJob("");
  }

  function chooseProject(id: string) {
    if (!discardDraft()) return;
    setProjectId(id);
    chooseChat("");
    setTabs([]);
    setQuery("");
    setDialogQuery("");
    selectDocument("");
  }

  async function mutate(action: () => Promise<void>) {
    if (working) return;
    setError("");
    setWorking(true);
    try {
      await action();
      refresh((count) => count + 1);
    } catch (reason) {
      showError(reason);
    } finally {
      setWorking(false);
    }
  }

  function createEntity(event: FormEvent) {
    event.preventDefault();
    const name = newName.trim();
    if (!name) return;
    void mutate(async () => {
      if (newEntity === "project") {
        const created = await api.createProject(name);
        setProjects((current) => [...current, created]);
        chooseProject(created.id);
      } else if (newEntity === "chat" && projectId) {
        const created = await api.createChat(projectId, name);
        chooseChat(created.id);
      } else if (newEntity === "sheet" && projectId && discardDraft()) {
        const created = await api.createGraph(projectId, name);
        selectDocument(created.document_id, created.id);
        setSection("projects");
      } else if (newEntity === "folder" && projectId) {
        await api.createFolder(projectId, name, folderParent || null);
      }
      setNewEntity(null);
      setNewName("");
    });
  }

  function uploadFile(event: FormEvent) {
    event.preventDefault();
    if (!file || !origin || !chatId) return;
    void mutate(async () => {
      const result = await api.upload(chatId, file, origin === "synthetic");
      selectDocument(result.document.id, result.version.id);
      setFile(undefined);
      setOrigin("");
      uploadDialog.current?.close();
      setSection("projects");
      if (fileInput.current) fileInput.current.value = "";
    });
  }

  function chooseFile(next?: File) {
    if (!next || !chatId || working) return;
    if (!discardDraft()) return;
    setError("");
    setFile(next);
    setOrigin("");
    uploadDialog.current?.showModal();
  }

  function submitAnswer(value: string) {
    const question = waitingJob?.question;
    if (!waitingJob || !question || !value.trim()) return;
    void mutate(async () => {
      const accepted = await api.answer(waitingJob.id, question.id, value.trim(), cloudAttested);
        setTrackedJob(accepted.job_id);
    });
  }

  function applyPatch(undo: boolean) {
    if (!patch || !version || !activeDocument || graphDirty) return;
    void mutate(async () => {
      const next = await (undo ? api.undoPatch : api.applyPatch)(patch.id, version.id);
      selectDocument(activeDocument.id, next.id);
      setPickedPatch({ documentId: activeDocument.id, id: patch.id });
      setPatchPreview(false);
    });
  }

  function rejectPatch() {
    if (!patch) return;
    void mutate(async () => {
      const rejected = await api.rejectPatch(patch.id);
      setPatch(rejected);
      setPatchPreview(false);
    });
  }

  function sendMessage(text: string) {
    if (!chatId || patchPreview) return;
    if (waitingJob?.question) { submitAnswer(text); return; }
    const snapshotDraft = graphDirty && version && draftGraph.current?.versionId === version.id
      ? draftGraph.current.graph
      : undefined;
    void mutate(async () => {
      const selected = assignments.get(selectedAssignmentKey);
      const intent = selected ? { id: selected.id, revision: selected.revision }
        : version && await savedAssignment(version, documentVersions, reports);
      const accepted = await api.command(chatId, {
        text,
        ...(cloudAttested ? { synthetic: true } : {}),
        ...(version ? { version_id: version.id } : {}),
        ...(report ? { report_id: report.id } : {}),
        ...(intent ? { intent_ref: intent } : {}),
        ...(region ? { ocr_region: region } : {}),
        ...(snapshotDraft ? { draft_graph: snapshotDraft } : {}),
      });
      if (accepted.job_id) setTrackedJob(accepted.job_id);
    });
  }

  async function saveGraph(graph: EditorGraph) {
    if (!version || !activeDocument || !bundle) throw new Error("У листа нет активной версии для сохранения.");
    const saved = await api.saveGraph(activeDocument.id, version.id, graph);
    if (activeDocumentId.current !== saved.document_id) return;
    setDraftAudit(undefined);
    draftGraph.current = null;
    setPinnedVersion(saved.id);
    setView({ ...bundle, version: saved, editor: graph, reports: [] });
    setProject((previous) => previous && ({ ...previous, documents: previous.documents.map((item) =>
      item.id === saved.document_id ? { ...item, current_version_id: saved.id } : item,
    ) }));
    setFindingId("");
    setSelectedReport("");
    refresh((count) => count + 1);
  }

  function closeTab(id: string) {
    if (id === documentId && !discardDraft()) return;
    const index = tabs.indexOf(id);
    const neighbor = tabs[index + 1] ?? tabs[index - 1] ?? "";
    setTabs((current) => current.filter((entry) => entry !== id));
    if (id === documentId) selectDocument(neighbor);
    requestAnimationFrame(() => (tabLabels.current.get(neighbor) ?? document.getElementById("open-diagram"))?.focus());
  }

  function showInspector(view: "sheet" | "changes") {
    setInspector(view);
    sheetDialog.current?.showModal();
  }

  async function openReference(kind: "report" | "version", id: string) {
    if (!discardDraft()) return;
    await mutate(async () => {
      const storedReport = kind === "report" ? await api.report(id) : undefined;
      const loaded = await api.version(storedReport?.version_id ?? id);
      selectDocument(loaded.document_id, loaded.id);
      if (storedReport) {
        setSelectedReport(storedReport.id);
        setInspector("report");
      }
      setSection("projects");
    });
  }

  const showDraftAuditEvidence = Boolean(activeDraftAudit && report?.id === activeDraftAudit.report.id);
  const reportArtifactId = showDraftAuditEvidence
    ? activeDraftAudit?.version.source_artifact.id
    : version?.source_artifact.id;
  const showEvidence = !graphDirty || showDraftAuditEvidence;
  const evidence = showEvidence
    ? finding?.evidence.find((item) => item.bbox !== null && item.artifact_id === reportArtifactId)
    : undefined;
  const canvasFindings = showEvidence && reportArtifactId
    ? findings.flatMap((item) => {
      const box = item.evidence.find((ev) => ev.bbox !== null && ev.artifact_id === reportArtifactId)?.bbox;
      return box ? [{ id: item.id, bbox: box, selected: item.id === findingId }] : [];
    })
    : [];
  const source = version
    ? (patch && patchPreview ? patchPreviewUrl(patch.id) : artifactUrl(version.source_artifact.href))
    : null;
  const documentVersions = versions?.documentId === documentId ? versions.items : [];
  const dialogMode = section === "dialogs";
  const editor = bundle?.editor && activeDocument?.current_version_id === versionId && !patchPreview ? bundle.editor : undefined;

  function insertSymbol(kind: SymbolKind) {
    if (!editor) return;
    setSection("projects");
    setInsertion({ kind, requestId: crypto.randomUUID() });
  }

  function moveCatalog(event: PointerEvent<HTMLElement>) {
    if (!catalogDrag.current) return;
    const { x, y, offset } = catalogDrag.current;
    const verticalLimit = Math.max(100, window.innerHeight - 250);
    setCatalogOffset({
      x: Math.max(-180, Math.min(180, offset.x + event.clientX - x)),
      y: Math.max(-verticalLimit / 2, Math.min(verticalLimit / 2, offset.y + event.clientY - y)),
    });
  }

  const library = quickCatalog && !dialogMode && section === "projects" && <section
    aria-label="Быстрая библиотека УГО" className={`editor-library editor-library-${catalogDock}`}
    style={{ "--library-width": `${catalogSize}px`, "--library-x": `${catalogOffset.x}px`, "--library-y": `${catalogOffset.y}px` } as CSSProperties}>
    <header className="editor-library-heading">
      <h2 onPointerDown={(event) => {
        if (catalogDock !== "floating") return;
        catalogDrag.current = { x: event.clientX, y: event.clientY, offset: catalogOffset };
        event.currentTarget.setPointerCapture(event.pointerId);
      }} onPointerMove={moveCatalog} onLostPointerCapture={() => { catalogDrag.current = undefined; }}>Быстрая библиотека УГО</h2>
      <div className="action-row">
        <select aria-label="Положение библиотеки" value={catalogDock} onChange={(event) => setCatalogDock(event.target.value as Dock)}>
          <option value="left">Слева</option><option value="right">Справа</option><option value="above">Над диалогом</option><option value="floating">Плавающая</option>
        </select>
        <button className="button" type="button" aria-expanded={!catalogCollapsed} onClick={() => setCatalogCollapsed(!catalogCollapsed)}>{catalogCollapsed ? "Развернуть" : "Свернуть"}</button>
        <button className="button-icon" aria-label="Закрыть библиотеку" type="button" onClick={() => setQuickCatalog(false)}>×</button>
      </div>
    </header>
    {!catalogCollapsed && <><label className="editor-library-size">Ширина панели<input type="range" min={240} max={560} value={catalogSize} onChange={(event) => setCatalogSize(Number(event.target.value))} /></label>
      <CatalogPanel compact onInsert={editor ? insertSymbol : undefined} />
    </>}
  </section>;

  function renderTree(parentId: string | null): ReactNode {
    const search = query.trim().toLocaleLowerCase();
    return <div className="sidebar-list">
      {folders.filter((folder) => folder.parent_id === parentId).map((folder) => <details className="project-folder" open key={folder.id}>
        <summary><Icon name="projects" />{folder.name}</summary>
        {renderTree(folder.id)}
      </details>)}
      {documents.filter((item) => (placements[item.id] ?? null) === parentId && item.name.toLocaleLowerCase().includes(search)).map((item) => (
        <button className="sidebar-entry" type="button" aria-current={item.id === documentId ? "true" : undefined}
          onClick={() => openDocument(item.id)} key={item.id}><Icon name="file" /><span>{item.name}</span></button>
      ))}
    </div>;
  }

  return (
    <div className={`workspace-shell editor-shell${fullscreen ? " workspace-fullscreen" : ""}`} style={{ "--tree-width": `${panelWidths.left}px`, "--assistant-width": `${panelWidths.right}px` } as CSSProperties}>
      <header className="workspace-header">
        <div className="workspace-brand"><span className="brand-mark" aria-hidden="true">М</span>Мнемосхемы</div>
        <div className="workspace-context" aria-label="Текущий раздел"><span>{sections[section]}</span>
          {(section === "projects" || dialogMode) && workspace && <><span aria-hidden="true">›</span><span>{workspace.name}</span></>}
          {section === "projects" && activeDocument && <><span aria-hidden="true">›</span><strong>{filename}</strong></>}
        </div>
        {section === "projects" && version && <details className="workspace-export">
          <summary className="button"><Icon name="export" />Экспорт</summary>
          <div className="workspace-export-menu">
            <a href={artifactUrl(version.source_artifact.href)} download={filename}>Скачать исходник</a>
            <a href={artifactUrl(version.scene_artifact.href)} download={`${filename}.json`}>Скачать сцену JSON</a>
            {report && <a href={reportExportUrl(report.id, "json", true)}>Скачать отчёт JSON</a>}
          </div>
        </details>}
      </header>
      {error && !file && <div className="workspace-feedback" role="alert">
        <span>{error}</span><button className="button-icon" type="button" aria-label="Закрыть сообщение" onClick={() => setError("")}>×</button>
      </div>}
      <div className="workspace-body">
        <nav className="workspace-navigation" aria-label="Разделы приложения">
          {(Object.keys(sections) as WorkspaceSection[]).map((id) => (
            <button type="button" key={id} className="navigation-item" aria-current={section === id ? "page" : undefined}
              onClick={() => setSection(id)}><Icon name={id} /><span>{sections[id]}</span></button>
          ))}
        </nav>
        {section === "catalog" && <main className="workspace-utility"><CatalogPanel onInsert={editor ? insertSymbol : undefined} /></main>}
        {section === "settings" && <main className="workspace-utility"><SettingsPanel settings={settings} theme={theme} onThemeChange={setTheme}
          preferences={preferences} onPreferencesChange={setPreferences} onResetWorkspace={() => {
            setPanelWidths({ left: 244, right: 350 }); setCatalogDock("floating"); setCatalogSize(340); setCatalogOffset({ x: 0, y: 0 });
          }} /></main>}
      <div className={dialogMode ? "workspace-layout dialog-layout" : "workspace-layout"} hidden={section === "catalog" || section === "settings"}>
        <aside className="workspace-sidebar" aria-label="Проекты, чаты и листы">
          <section className="sidebar-section">
            <div className="section-heading">
              <h2>Проекты</h2>
              <button type="button" className="button-icon" aria-label="Создать проект" onClick={() => { setNewEntity("project"); setNewName(""); }} disabled={working}>+</button>
            </div>
            <select aria-label="Проект" value={projectId} onChange={(event) => chooseProject(event.target.value)} disabled={working || projects.length === 0}>
              <option value="" disabled>Выбрать проект</option>
              {projects.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
            </select>
          </section>
          {dialogMode && <section className="sidebar-section dialog-directory">
            <div className="section-heading">
              <h1>Диалоги</h1>
              <button type="button" className="button button-primary" aria-label="Создать чат" onClick={() => { setNewEntity("chat"); setNewName(""); }} disabled={!projectId || working}>Новый</button>
            </div>
            <label className="tree-search"><Icon name="search" /><input type="search" aria-label="Поиск по диалогам" placeholder="Поиск по диалогам" value={dialogQuery} onChange={(event) => setDialogQuery(event.target.value)} /></label>
            <div className="sidebar-list">
              {workspace?.chats.filter((item) => item.title.toLocaleLowerCase().includes(dialogQuery.trim().toLocaleLowerCase())).map((item) => (
                <button className="sidebar-entry" type="button" key={item.id} aria-current={item.id === chatId ? "true" : undefined} disabled={working} onClick={() => chooseChat(item.id)}><Icon name="dialogs" /><span>{item.title}</span></button>
              ))}
            </div>
          </section>}
          {newEntity && <form className="sidebar-section sidebar-form" onSubmit={createEntity}>
            <label htmlFor="entity-name">{newEntity === "project" ? "Название проекта" : newEntity === "sheet" ? "Название листа" : newEntity === "folder" ? "Название папки" : "Название чата"}</label>
            <input id="entity-name" maxLength={120} value={newName} onChange={(event) => setNewName(event.target.value)} autoFocus required />
            {newEntity === "folder" && <select aria-label="Родительская папка" value={folderParent} onChange={(event) => setFolderParent(event.target.value)}>
              <option value="">Корень проекта</option>
              {folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
            </select>}
            <div className="action-row">
              <button className="button button-primary" disabled={working} type="submit">Создать</button>
              <button className="button" type="button" onClick={() => setNewEntity(null)}>Отмена</button>
            </div>
          </form>}
          {!dialogMode && <section className="sidebar-section sidebar-library">
            <label className="tree-search"><Icon name="search" /><input type="search" aria-label="Найти лист" placeholder="Поиск по проекту" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
            <div className="action-row">
              <button type="button" className="button" onClick={() => { setNewEntity("sheet"); setNewName(""); }} disabled={!projectId || working}>Новый лист</button>
              <button type="button" className="button" onClick={() => { setNewEntity("folder"); setNewName(""); setFolderParent(""); }} disabled={!projectId || working}>Новая папка</button>
            </div>
            <details className="project-tree" open>
              <summary><Icon name="projects" />Листы проекта</summary>
            {renderTree(null)}
            {workspace && !documents.length && <p className="muted">Загрузите файл или создайте схему.</p>}
            </details>
          </section>}
          {catalogDock === "left" && library}
        </aside>

        {!dialogMode && <PanelDivider side="left" value={panelWidths.left} onChange={(left) => setPanelWidths((previous) => ({ ...previous, left }))} />}
        <main className="workspace-main" hidden={dialogMode} onDragOver={(event) => {
          if (chatId && event.dataTransfer.types.includes("Files")) event.preventDefault();
        }} onDrop={(event) => {
          if (!chatId || !event.dataTransfer.files.length) return;
          event.preventDefault();
          chooseFile(event.dataTransfer.files[0]);
        }}>
          <div className="workspace-bar browser-tabs" aria-label="Открытые листы">
            {tabs.map((tab) => {
              const item = documents.find((record) => record.id === tab);
              if (!item) return null;
              return <div className={tab === documentId ? "browser-tab active" : "browser-tab"} key={tab}>
                <button type="button" className="tab-label" ref={(node) => {
                  if (node) tabLabels.current.set(tab, node); else tabLabels.current.delete(tab);
                }} aria-current={tab === documentId ? "page" : undefined} onClick={() => openDocument(tab)}><Icon name="file" /><span>{item.name}</span></button>
                <button type="button" aria-label={"Закрыть " + item.name} className="tab-close" onClick={() => closeTab(tab)}>×</button>
              </div>;
            })}
            {chatId && <button id="open-diagram" className="button-icon tab-add" title="Открыть файл" aria-label="Открыть файл" type="button" onClick={() => fileInput.current?.click()}>+</button>}
          </div>
          <div className="sheet-heading">
            <div><h1>{activeDocument ? filename : "Лист не выбран"}</h1>{workspace && <p className="muted">{workspace.name}</p>}</div>
            <div className="action-row">
              {fullscreen && <button className="button" type="button" onClick={() => setFullscreen(false)}>Вернуть панели</button>}
              {version && <details className="workspace-export">
                <summary className="button" aria-label="Действия с листом">···</summary>
                <div className="workspace-export-menu">
                  <button className="button" type="button" onClick={() => showInspector("sheet")}>Свойства листа</button>
                  <button className="button" type="button" onClick={() => showInspector("changes")}>История версий</button>
                </div>
              </details>}
            </div>
          </div>
          <div className="workspace-viewer" ref={canvasPanel}>
            {editor ? <ObjectCanvas key={documentId} graph={editor} onSave={saveGraph} {...preferences}
              onDirtyChange={setGraphDirty}
              onDraftChange={(nextGraph, dirty) => {
                draftGraph.current = dirty && version ? { versionId: version.id, graph: nextGraph } : null;
              }}
              evidence={evidence?.bbox}
              findings={canvasFindings} hoveredFindingId={hoveredFindingId}
              onHoverFinding={setHoveredFindingId} onSelectFinding={(id) => setFindingId(id)}
              insertion={insertion} onInserted={() => setInsertion(undefined)}
              onOpenCatalog={() => setQuickCatalog((value) => !value)} onFullscreen={() => setFullscreen(!fullscreen)} />
            : <>
            {version && <p className="viewer-mode" role="status">{patchPreview ? "Предпросмотр предложения" : "Просмотр и аудит сохранённой схемы"}</p>}
            <DiagramViewer
              key={version?.id ?? "empty"}
              source={source}
              kind={version?.source_artifact.media_type === "image/svg+xml" ? "svg_viewbox" : "raster_pixels"}
              viewport={bundle?.scene.viewport ?? null}
              evidence={patchPreview ? undefined : evidence?.bbox}
              selection={region}
              onSelectRegion={canCrop ? setRegion : undefined}
              onOpenProperties={() => showInspector("sheet")}
              onOpenCatalog={() => setQuickCatalog((value) => !value)}
              fullscreen={fullscreen}
              onToggleFullscreen={() => setFullscreen((value) => !value)}
              alt={filename}
            />
            </>}
            {catalogDock === "floating" && library}
          </div>
        </main>

        {!dialogMode && <PanelDivider side="right" value={panelWidths.right} onChange={(right) => setPanelWidths((previous) => ({ ...previous, right }))} />}
        <aside className="workspace-inspector" aria-label="Ассистент">
          {catalogDock === "above" && library}
          {catalogDock === "right" && library}
          {chatId ? <><div className="editor-chat-toolbar"><select aria-label="Чат" value={chatId} disabled={working} onChange={(event) => chooseChat(event.target.value)}>
            {workspace?.chats.map((item) => <option value={item.id} key={item.id}>{item.title}</option>)}
          </select><button className="button-icon" aria-label="Создать чат" type="button" onClick={() => { setNewEntity("chat"); setNewName(""); }} disabled={working}>+</button></div><AssistantConversation
            chat={dialog} jobs={jobs} filename={version ? filename : undefined} version={version} report={report} patch={patch}
            findingId={findingId} hoveredFindingId={hoveredFindingId} pending={pending} working={working || Boolean(activeDocument && !version)} cloudMode={settings?.cloud_mode}
            mode={dialogMode ? "dialog" : "editor"} onSend={sendMessage} onAnswer={submitAnswer}
            onOpenReference={(kind, id) => void openReference(kind, id)} onSelectFinding={(id) => setFindingId(id)}
            onHoverFinding={setHoveredFindingId}
            onPreviewPatch={() => { if (!graphDirty) setPatchPreview((value) => !value); }} patchPreview={patchPreview}
            onApplyPatch={() => applyPatch(false)} onRejectPatch={rejectPatch} onUndoPatch={() => applyPatch(true)}
            onOpenHtml={() => { if (report) { setHtmlReportId(report.id); htmlReportDialog.current?.showModal(); } }}
            onOpenSheet={() => { if (dialogMode) setSection("projects"); else showInspector("sheet"); }}
            note={patchPreview
              ? "Закройте предпросмотр перед новой командой."
              : graphDirty
                ? (showDraftAuditEvidence
                  ? "Отчёт сформирован по снимку черновика; исходная версия и текущие правки не изменены."
                  : "Несохранённый черновик будет проверен по отдельному снимку без перезаписи версии.")
                : undefined}
            previewingVersion={Boolean(version && activeDocument && version.id !== activeDocument.current_version_id)}
            composerBlocked={patchPreview} patchLocked={graphDirty}
            contextLabel={region ? `Фрагмент ${region[2]} × ${region[3]} px` : undefined}
            onAttach={() => fileInput.current?.click()}
            onLocateFinding={() => { setSection("projects"); requestAnimationFrame(() => canvasPanel.current?.scrollIntoView({ block: "nearest" })); }}
            onRetryJob={(id) => void mutate(async () => { const accepted = await api.retry(id); setTrackedJob(accepted.job_id); })}
            onCancelJob={(id) => void mutate(async () => { await api.cancel(id); })}
            onSelectPatch={(id) => {
              if (!discardDraft()) return;
              void mutate(async () => {
                const next = await api.patch(id);
                const base = await api.version(next.applied_version_id ?? next.base_version_id);
                selectDocument(base.document_id, base.id);
                setPickedPatch({ documentId: base.document_id, id });
                setSection("projects");
              });
            }}
            contextActions={settings?.cloud_mode || (assignments.size > 0 && version) ? <>
              {settings?.cloud_mode && <label className="editor-attestation"><input type="checkbox" checked={cloudAttested} onChange={(event) => setCloudAttested(event.target.checked)} /> Текст команды содержит только учебные данные</label>}
              {assignments.size > 0 && version && <label className="form-stack">Задание для сверки
              <select aria-label="Задание для сверки" value={assignments.has(selectedAssignmentKey) ? selectedAssignmentKey : ""}
                disabled={working || pending} onChange={(event) => setAssignmentSelection({ chatId, versionId, key: event.target.value })}>
                <option value="">{version.origin === "upload" ? "Только правила профиля" : "По заданию листа"}</option>
                {[...assignments].reverse().map(([key, item]) => <option key={key} value={key}>{item.label} · версия {item.revision}</option>)}
              </select>
            </label>}</> : undefined} /></> : <section className="assistant-placeholder"><h2>Ассистент</h2><p className="muted">Выберите проект и создайте диалог.</p><button className="button" type="button" aria-label="Создать чат" onClick={() => { setNewEntity("chat"); setNewName(""); }} disabled={!projectId || working}>Новый диалог</button></section>}
        </aside>
      </div>
      </div>
      <input ref={fileInput} id="diagram-file" className="visually-hidden" tabIndex={-1} aria-label="Загрузить схему" type="file" accept=".svg,.png,.jpeg,.jpg,image/svg+xml,image/png,image/jpeg" onChange={(event) => chooseFile(event.target.files?.[0])} />
      <dialog className="upload-dialog" ref={uploadDialog} aria-labelledby="upload-heading" onCancel={(event) => { if (working) event.preventDefault(); }} onClose={() => {
        setFile(undefined);
        setOrigin("");
        if (fileInput.current) fileInput.current.value = "";
      }}>
        {file && <form className="sidebar-form" onSubmit={uploadFile}>
          <h2 id="upload-heading">Загрузить схему</h2>
          <p className="upload-name"><Icon name="file" /><span role="status">{file.name}</span></p>
          <label htmlFor="upload-origin">Происхождение файла</label>
          <select id="upload-origin" required autoFocus value={origin} onChange={(event) => setOrigin(event.target.value as typeof origin)}>
            <option value="">Выберите происхождение</option>
            <option value="synthetic">Учебный файл</option>
            {settings?.synthetic_only === false && file.name.toLowerCase().endsWith(".png") && <option value="original">Исходный PNG</option>}
          </select>
          {error && <p className="error-text" role="alert">{error}</p>}
          <div className="action-row">
            <button type="button" className="button" onClick={() => uploadDialog.current?.close()} disabled={working}>Отмена</button>
            <button className="button button-primary" type="submit" disabled={!origin || working}>{working ? "Загружаем" : "Загрузить"}</button>
          </div>
        </form>}
      </dialog>
      <dialog className="sheet-details-dialog" ref={sheetDialog} aria-labelledby="sheet-details-title">
        <header className="report-dialog-toolbar"><h2 id="sheet-details-title">{inspector === "changes" ? "История версий" : "Свойства листа"}</h2>
          <button type="button" className="button" onClick={() => sheetDialog.current?.close()}>Закрыть</button></header>
        {inspector === "changes" ? <VersionChanges version={version} versions={documentVersions} reports={reports}
          selectedReportId={selectedReport} scene={bundle?.scene} currentVersionId={activeDocument?.current_version_id}
          onOpenVersion={(id) => { if (discardDraft()) { selectDocument(documentId, id); setInspector("changes"); } }} />
        : <div className="sheet-details-content">
          {version ? <><dl className="sheet-properties"><dt>Документ</dt><dd>{filename}</dd>
            <dt>Формат</dt><dd>{version.source_artifact.media_type.split(/[\/+]/)[1].toUpperCase()}</dd>
            <dt>Режим</dt><dd>{bundle?.editor ? "Объектный лист" : "Просмотр и аудит"}</dd>
            {bundle && <><dt>Размер</dt><dd>{bundle.scene.viewport[2]} × {bundle.scene.viewport[3]}</dd></>}
            <dt>Сохранён</dt><dd>{displayDate(version.created_at)}</dd>
          </dl>
          {folders.length > 0 && <label className="form-stack">Папка документа
            <select aria-label="Папка документа" value={placements[documentId] ?? ""} disabled={working}
              onChange={(event) => { const parent = event.target.value; void mutate(async () => { await api.placeDocument(documentId, parent || null); }); }}>
              <option value="">Корень проекта</option>{folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
            </select>
          </label>}</> : <p className="muted">Откройте лист.</p>}
        </div>}
      </dialog>
      <dialog ref={htmlReportDialog} className="report-dialog" aria-labelledby="html-report-heading" onClose={() => setHtmlReportId("")}>
        {htmlReportId && <>
          <header className="report-dialog-toolbar">
            <h2 id="html-report-heading">HTML-отчёт</h2>
            <div className="action-row">
              <a className="button" href={reportExportUrl(htmlReportId, "html", true)}>Скачать HTML</a>
              <button className="button" type="button" autoFocus onClick={() => htmlReportDialog.current?.close()}>Закрыть</button>
            </div>
          </header>
          <iframe title="Отчёт об аудите мнемосхемы" sandbox="allow-popups" src={reportExportUrl(htmlReportId, "html")} />
        </>}
      </dialog>
    </div>
  );
}

export default App;
