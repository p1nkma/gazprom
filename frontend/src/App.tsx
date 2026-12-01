import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  api, artifactUrl, isJobPending, patchPreviewUrl, reportExportUrl,
  type AuditReport, type ChatDetail, type Finding, type Job,
  type Patch, type Project, type ProjectDetail, type RuntimeSettings, type Scene, type Version,
} from "./api";
import DiagramViewer from "./DiagramViewer";
import VersionChanges from "./VersionChanges";

type Region = [number, number, number, number];
type Filter = "attention" | "text" | "all";

const verdictNames: Record<AuditReport["verdict"], string> = {
  pass: "Проверка пройдена",
  violations: "Найдены нарушения",
  incomplete: "Частичный отчёт",
};
const statusNames: Record<Finding["status"], string> = {
  violation: "Нарушение",
  unknown: "Требует проверки",
  pass: "Подтверждено",
  not_applicable: "Не применяется",
};
const jobNames: Record<Job["status"], string> = {
  queued: "В очереди", running: "Обрабатывается", needs_input: "Нужно уточнение",
  completed: "Завершено", partial: "Частичный результат", failed: "Ошибка", canceled: "Отменено",
};
const russianPlural = new Intl.PluralRules("ru");
const ruleNames: Record<string, string> = {
  "demo.column.min_ratio": "Пропорции корпуса",
  "demo.frame.navigation_main": "Зона навигации",
  "demo.raster.ocr_limit": "Охват распознавания",
  "demo.raster.ocr_region": "Область распознавания",
  "demo.raster.ocr_text": "Текст на схеме",
};

function findingName(finding: Finding) {
  return typeof finding.actual.text === "string" && finding.actual.text
    ? finding.actual.text
    : ruleNames[finding.rule_id] ?? finding.explanation;
}

function reportSummary(coverage: AuditReport["coverage"]) {
  const { violation, unknown } = coverage;
  const summary: string[] = [];
  if (violation > 0) {
    const form = russianPlural.select(violation);
    const noun = form === "one" ? "нарушение" : form === "few" ? "нарушения" : "нарушений";
    summary.push(violation + " " + noun);
  }
  if (unknown > 0) {
    summary.push(unknown + (russianPlural.select(unknown) === "one" ? " требует проверки" : " требуют проверки"));
  }
  return summary.join(" · ");
}

function jobForSheet(
  jobs: Job[],
  messages: ChatDetail["messages"],
  versionId: string,
  reportId?: string,
) {
  if (!versionId) return undefined;
  const reportJob = reportId && jobs.find((job) =>
    job.result_refs.some((ref) => ref.kind === "report" && ref.id === reportId),
  );
  if (reportJob) return reportJob;
  const associated = new Set(
    messages
      .filter((message) => message.refs.some((ref) => ref.kind === "version" && ref.id === versionId))
      .flatMap((message) => message.refs.filter((ref) => ref.kind === "job").map((ref) => ref.id)),
  );
  return jobs.find((job) =>
    associated.has(job.id) || associated.has(job.previous_job_id ?? "") ||
    job.result_refs.some((ref) => ref.kind === "version" && ref.id === versionId),
  );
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
  const [projects, setProjects] = useState<Project[]>([]);
  const [settings, setSettings] = useState<RuntimeSettings>();
  const [projectId, setProjectId] = useState("");
  const [project, setProject] = useState<ProjectDetail>();
  const [chatId, setChatId] = useState("");
  const [chat, setChat] = useState<ChatDetail>();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [trackedJob, setTrackedJob] = useState("");
  const [tabs, setTabs] = useState<string[]>([]);
  const [documentId, setDocumentId] = useState("");
  const [pinnedVersion, setPinnedVersion] = useState("");
  const [versions, setVersions] = useState<{ documentId: string; items: Version[] }>();
  const [view, setView] = useState<{ version: Version; scene: Scene; reports: AuditReport[] }>();
  const [selectedReport, setSelectedReport] = useState("");
  const [findingId, setFindingId] = useState("");
  const [region, setRegion] = useState<Region | null>(null);
  const [inspector, setInspector] = useState<"sheet" | "report" | "changes">("sheet");
  const [filter, setFilter] = useState<Filter>("attention");
  const [file, setFile] = useState<File>();
  const [origin, setOrigin] = useState<"" | "original" | "synthetic">("");
  const [input, setInput] = useState("");
  const [answer, setAnswer] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [patch, setPatch] = useState<Patch>();
  const [patchPreview, setPatchPreview] = useState(false);
  const [revision, refresh] = useState(0);
  const [newEntity, setNewEntity] = useState<"project" | "chat" | null>(null);
  const [newName, setNewName] = useState("");
  const [query, setQuery] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  const dialog = chat?.id === chatId ? chat : undefined;
  const workspace = project?.id === projectId ? project : undefined;
  const documents = workspace?.documents ?? [];
  const activeDocument = documents.find((item) => item.id === documentId);
  const versionId = pinnedVersion || activeDocument?.current_version_id || "";
  const bundle = view?.version.id === versionId ? view : undefined;
  const version = bundle?.version;
  const reports = bundle?.reports ?? [];
  const report = reports.find((item) => item.id === selectedReport) ?? reports[0];
  const findings = report?.findings ?? [];
  const finding = findings.find((item) => item.id === findingId);
  const ocrLimit = findings.find((item) => item.rule_id === "demo.raster.ocr_limit");
  const filename = activeDocument?.name ?? "Мнемосхема";
  const canCrop = settings?.synthetic_only === false &&
    version?.source_is_synthetic === false && version.source_artifact.media_type === "image/png";
  const currentJob = jobs.find((item) => item.id === trackedJob) ??
    jobs.find((item) => item.status === "needs_input") ?? jobs[0];
  const sheetJob = jobForSheet(jobs, dialog?.messages ?? [], versionId, report?.id);
  const waitingJob = currentJob?.status === "needs_input" ? currentJob : undefined;
  const commandJob = waitingJob ?? sheetJob ?? (trackedJob && currentJob?.kind === "generate" ? currentJob : undefined);
  const pending = Boolean(trackedJob) || jobs.some(isJobPending);
  const patchId = jobs.flatMap((item) => {
    const referencesVersion = item.result_refs.some(
      (ref) => ref.kind === "version" && [versionId, version?.parent_id].includes(ref.id),
    );
    return referencesVersion ? item.result_refs.filter((ref) => ref.kind === "patch") : [];
  })[0]?.id;

  function showError(reason: unknown) {
    setError(reason instanceof Error ? reason.message : String(reason));
  }

  useEffect(() => {
    let canceled = false;
    Promise.all([api.projects(), api.settings()]).then(([list, config]) => {
      if (canceled) return;
      setProjects(list);
      setSettings(config);
      setProjectId(list[0]?.id ?? "");
    }).catch((reason) => { if (!canceled) showError(reason); });
    return () => { canceled = true; };
  }, []);

  useEffect(() => {
    if (!projectId) return;
    let canceled = false;
    api.project(projectId).then((loaded) => {
      if (canceled) return;
      setProject(loaded);
      setChatId((current) => loaded.chats.some((item) => item.id === current) ? current : loaded.chats[0]?.id ?? "");
      const first = loaded.documents[0]?.id;
      if (first) {
        setTabs((current) => current.length ? current : [first]);
        setDocumentId((current) => current || first);
      }
    }).catch((reason) => { if (!canceled) showError(reason); });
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
          selectDocument(loaded.document_id, loaded.id);
          if (resultReport) {
            setSelectedReport(resultReport.id);
            setInspector("report");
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
    Promise.all([api.version(versionId), api.scene(versionId), api.reports(versionId)]).then(
      ([loaded, scene, storedReports]) => {
        if (!canceled) setView({ version: loaded, scene, reports: storedReports });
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
    if (id) setTabs((current) => current.includes(id) ? current : [...current, id]);
    setDocumentId(id);
    setPinnedVersion(exactVersion);
    setSelectedReport("");
    setFindingId("");
    setRegion(null);
    setInspector("sheet");
  }

  function chooseChat(id: string) {
    setChatId(id);
    setJobs([]);
    setTrackedJob("");
    setAnswer("");
  }

  function chooseProject(id: string) {
    setProjectId(id);
    chooseChat("");
    setTabs([]);
    setQuery("");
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
      } else if (projectId) {
        const created = await api.createChat(projectId, name);
        chooseChat(created.id);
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
      if (fileInput.current) fileInput.current.value = "";
    });
  }

  function requestAudit() {
    if (!version || !chatId || patchPreview) return;
    void mutate(async () => {
      const context = input.trim();
      const intent = await savedAssignment(version, documentVersions, reports);
      const accepted = await api.audit(chatId, {
        version_id: version.id,
        ...(intent ? { intent_ref: intent } : {}),
        ...(region ? { ocr_region: region } : {}),
        ...(context ? { context } : {}),
      });
      setInput("");
      setInspector("report");
      setTrackedJob(accepted.job_id);
    });
  }

  function requestGeneration() {
    const text = input.trim();
    if (!chatId || !text) return;
    void mutate(async () => {
      const accepted = await api.generate(chatId, text);
      setInput("");
      setTrackedJob(accepted.job_id);
    });
  }

  function submitAnswer(value: string) {
    const question = waitingJob?.question;
    if (!waitingJob || !question || !value.trim()) return;
    void mutate(async () => {
      const accepted = await api.answer(waitingJob.id, question.id, value.trim());
      setAnswer("");
      setTrackedJob(accepted.job_id);
    });
  }

  function applyPatch(undo: boolean) {
    if (!patch || !version || !activeDocument) return;
    void mutate(async () => {
      const next = await (undo ? api.undoPatch : api.applyPatch)(patch.id, version.id);
      selectDocument(activeDocument.id, next.id);
      setInspector("changes");
    });
  }

  function closeTab(id: string) {
    const index = tabs.indexOf(id);
    setTabs((current) => current.filter((entry) => entry !== id));
    if (id === documentId) selectDocument(tabs[index + 1] ?? tabs[index - 1] ?? "");
  }

  async function openReference(kind: "report" | "version", id: string) {
    await mutate(async () => {
      const storedReport = kind === "report" ? await api.report(id) : undefined;
      const loaded = await api.version(storedReport?.version_id ?? id);
      selectDocument(loaded.document_id, loaded.id);
      if (storedReport) {
        setSelectedReport(storedReport.id);
        setInspector("report");
      }
      setHistoryOpen(false);
    });
  }

  const evidence = finding?.evidence.find(
    (item) => item.bbox !== null && item.artifact_id === version?.source_artifact.id,
  );
  const source = version
    ? (patch && patchPreview ? patchPreviewUrl(patch.id) : artifactUrl(version.source_artifact.href))
    : null;
  const displayedFindings = findings.filter((item) => {
    if (filter === "all") return true;
    if (filter === "text") return item.rule_id === "demo.raster.ocr_text";
    return (item.status === "violation" || item.status === "unknown") &&
      item.rule_id !== "demo.raster.ocr_text";
  });
  const documentVersions = versions?.documentId === documentId ? versions.items : [];

  return (
    <div className="workspace-shell">
      <header className="workspace-header">
        <div className="workspace-brand"><span className="brand-mark" aria-hidden="true">М</span>Мнемосхемы</div>
        <div className="workspace-context">{workspace?.name ?? "Рабочее место"}{dialog && " / " + dialog.title}</div>
        {chatId && <button className="button" type="button" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>История</button>}
      </header>
      {error && <div className="workspace-feedback" role="alert">
        <span>{error}</span><button className="button-icon" type="button" aria-label="Закрыть сообщение" onClick={() => setError("")}>×</button>
      </div>}
      <div className="workspace-layout">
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
          <section className="sidebar-section">
            <div className="section-heading">
              <h2>Чаты</h2>
              <button type="button" className="button-icon" aria-label="Создать чат" onClick={() => { setNewEntity("chat"); setNewName(""); }} disabled={!projectId || working}>+</button>
            </div>
            {workspace?.chats.length ? (
              <select value={chatId} aria-label="Чат" onChange={(event) => chooseChat(event.target.value)} disabled={working}>
                {workspace.chats.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
              </select>
            ) : <p className="muted">Создайте чат для загрузки и аудита.</p>}
          </section>
          {newEntity && <form className="sidebar-section sidebar-form" onSubmit={createEntity}>
            <label htmlFor="entity-name">{newEntity === "project" ? "Название проекта" : "Название чата"}</label>
            <input id="entity-name" maxLength={120} value={newName} onChange={(event) => setNewName(event.target.value)} autoFocus required />
            <div className="action-row">
              <button className="button button-primary" disabled={working} type="submit">Создать</button>
              <button className="button" type="button" onClick={() => setNewEntity(null)}>Отмена</button>
            </div>
          </form>}
          <section className="sidebar-section sidebar-library">
            <div className="section-heading"><h2>Листы проекта</h2><span className="muted">{documents.length || ""}</span></div>
            {documents.length > 4 && <input type="search" aria-label="Найти лист" placeholder="Поиск по названию" value={query} onChange={(event) => setQuery(event.target.value)} />}
            <div className="sidebar-list">
              {documents.filter((item) => item.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map((item) => (
                <button className="sidebar-entry" type="button" aria-current={item.id === documentId ? "true" : undefined} onClick={() => selectDocument(item.id)} key={item.id}>{item.name}</button>
              ))}
            </div>
            {workspace && !documents.length && <p className="muted">Загрузите файл или создайте схему.</p>}
          </section>
          {chatId && <form className="sidebar-section sidebar-form sidebar-upload" onSubmit={uploadFile}>
            <span>Загрузить схему</span>
            <input ref={fileInput} id="diagram-file" className="visually-hidden" tabIndex={-1} aria-label="Загрузить схему" type="file" accept=".svg,.png,.jpeg,.jpg,image/svg+xml,image/png,image/jpeg" onChange={(event) => { setFile(event.target.files?.[0]); setOrigin(""); }} />
            <button type="button" className="button" onClick={() => fileInput.current?.click()} disabled={working}>Выбрать файл</button>
            {file && <span className="muted" role="status">{file.name}</span>}
            {file && <>
              <select aria-label="Происхождение файла" required value={origin} onChange={(event) => setOrigin(event.target.value as typeof origin)}>
                <option value="">Происхождение файла</option>
                <option value="synthetic">Учебный файл</option>
                {settings?.synthetic_only === false && file.name.toLowerCase().endsWith(".png") && <option value="original">Исходный PNG</option>}
              </select>
              <button className="button button-primary" type="submit" disabled={!origin || working}>Загрузить</button>
            </>}
          </form>}
        </aside>

        <main className="workspace-main">
          <div className="workspace-bar browser-tabs" aria-label="Открытые листы">
            {tabs.map((tab) => {
              const item = documents.find((record) => record.id === tab);
              if (!item) return null;
              return <div className={tab === documentId ? "browser-tab active" : "browser-tab"} key={tab}>
                <button type="button" className="tab-label" aria-current={tab === documentId ? "page" : undefined} onClick={() => selectDocument(tab)}>{item.name}</button>
                <button type="button" aria-label={"Закрыть " + item.name} className="tab-close" onClick={() => closeTab(tab)}>×</button>
              </div>;
            })}
            {chatId && <button className="button-icon tab-add" title="Открыть файл" aria-label="Открыть файл" type="button" onClick={() => fileInput.current?.click()}>+</button>}
          </div>
          <div className="sheet-heading">
            <div><h1>{activeDocument ? filename : "Лист не выбран"}</h1>{workspace && <p className="muted">{workspace.name}</p>}</div>
            {version && <a className="button" href={artifactUrl(version.source_artifact.href)} download={filename}>Скачать исходник</a>}
          </div>
          <div className="workspace-viewer">
            <DiagramViewer
              key={version?.id ?? "empty"}
              source={source}
              kind={version?.source_artifact.media_type === "image/svg+xml" ? "svg_viewbox" : "raster_pixels"}
              viewport={bundle?.scene.viewport ?? null}
              evidence={patchPreview ? undefined : evidence?.bbox}
              selection={region}
              onSelectRegion={canCrop ? setRegion : undefined}
              alt={filename}
            />
          </div>
          {chatId && <section className="workspace-composer" aria-label="Команды и уточнения">
            {waitingJob?.question && <form className="question-block" onSubmit={(event) => { event.preventDefault(); submitAnswer(answer); }}>
              <strong>{waitingJob.question.prompt}</strong>
              <div className="action-row">
                {waitingJob.question.options.map((option) => <button className="button" type="button" key={option} disabled={working} onClick={() => submitAnswer(option)}>{option}</button>)}
              </div>
              <div className="action-row">
                <input value={answer} aria-label="Ответ на уточнение" placeholder="Свой ответ" onChange={(event) => setAnswer(event.target.value)} />
                <button className="button button-primary" type="submit" disabled={!answer.trim() || working}>Ответить</button>
                <button className="button" type="button" disabled={working} onClick={() => void mutate(async () => { await api.cancel(waitingJob.id); })}>Отменить</button>
              </div>
            </form>}
            <label htmlFor="engineer-input">{activeDocument ? "Пояснение к аудиту или задание на новую схему" : "Задание на схему"}</label>
            <textarea id="engineer-input" placeholder="Например, колонна К-101 и датчик уровня LT-101" value={input} maxLength={4000} onChange={(event) => setInput(event.target.value)} rows={2} />
            <div className="action-row">
              <button className="button button-primary" type="button" onClick={requestAudit} disabled={!version || working || pending || patchPreview}>{region ? "Проверить фрагмент" : "Проверить схему"}</button>
              {region && <button className="button" type="button" onClick={() => setRegion(null)}>Сбросить область</button>}
              <button className="button" type="button" onClick={requestGeneration} disabled={!input.trim() || working || pending || settings?.cloud_mode === true}>Создать схему</button>
              {commandJob && <span className="job-state muted" role="status">{jobNames[commandJob.status]}</span>}
            </div>
          </section>}
        </main>

        <aside className="workspace-inspector" aria-label="Лист и отчёт">
          <div className="workspace-bar report-tabs" aria-label="Режим инспектора">
            <button type="button" className={inspector === "sheet" ? "panel-tab active" : "panel-tab"} aria-pressed={inspector === "sheet"} onClick={() => setInspector("sheet")}>Лист</button>
            <button type="button" className={inspector === "report" ? "panel-tab active" : "panel-tab"} aria-pressed={inspector === "report"} onClick={() => setInspector("report")}>Проверка</button>
            <button type="button" className={inspector === "changes" ? "panel-tab active" : "panel-tab"} aria-pressed={inspector === "changes"} onClick={() => setInspector("changes")}>Изменения</button>
          </div>
          <div className="inspector-body">
            {historyOpen && <section className="inspector-section chat-history">
              <h2>История чата</h2>
              {dialog?.messages.length ? dialog.messages.map((message) => <article className="history-message" key={message.id}>
                <strong>{message.role === "user" ? "Инженер" : "Сервис"}</strong>
                <p>{message.text}</p>
                {message.refs.map((ref) => {
                  const { kind, id } = ref;
                  return (kind === "report" || kind === "version") ? (
                    <button className="button" type="button" key={id} onClick={() => void openReference(kind, id)}>{kind === "report" ? "Открыть отчёт" : "Открыть лист"}</button>
                  ) : null;
                })}
              </article>) : <p className="muted">В чате ещё нет сообщений.</p>}
            </section>}

            {inspector === "changes" ? (
              <VersionChanges
                version={version}
                versions={documentVersions}
                reports={reports}
                selectedReportId={selectedReport}
                scene={bundle?.scene}
                currentVersionId={activeDocument?.current_version_id}
                onOpenVersion={(id) => {
                  selectDocument(documentId, id);
                  setInspector("changes");
                }}
              />
            ) : inspector === "sheet" ? <section className="inspector-section">
              <h2>{version ? filename : "О листе"}</h2>
              {version ? <>
                <dl className="sheet-properties">
                  <dt>Формат</dt><dd>{version.source_artifact.media_type.split(/[\/+]/)[1].toUpperCase()}</dd>
                  {bundle && <><dt>Размер</dt><dd>{bundle.scene.viewport[2]} × {bundle.scene.viewport[3]}</dd></>}
                  <dt>Сохранён</dt><dd>{displayDate(version.created_at)}</dd>
                  <dt>Происхождение</dt><dd>{version.source_is_synthetic === false ? "Исходный" : "Учебный"}</dd>
                </dl>
                {documentVersions.length > 1 && <label className="form-stack">Версия
                  <select value={versionId} onChange={(event) => selectDocument(documentId, event.target.value)}>
                    {documentVersions.map((item) => <option key={item.id} value={item.id}>{displayDate(item.created_at)}{item.id === activeDocument?.current_version_id ? " · текущая" : ""}</option>)}
                  </select>
                </label>}
                <h3>Локальный аудит</h3>
                <p className="muted">{report ? verdictNames[report.verdict] : "Для этой версии ещё нет отчёта."}</p>
                {report && <button className="button" type="button" onClick={() => setInspector("report")}>Смотреть отчёт</button>}
              </> : <p className="muted">Откройте лист из проекта или загрузите свой.</p>}
            </section> : <>
              <section className="inspector-section">
                <h2>{report ? verdictNames[report.verdict] : "Локальный аудит"}</h2>
                {sheetJob?.error && <p role="alert">{sheetJob.error.message}</p>}
                {sheetJob && ["failed", "partial"].includes(sheetJob.status) &&
                  <button className="button" type="button" disabled={pending || working} onClick={() => void mutate(async () => {
                    const retried = await api.retry(sheetJob.id);
                    setTrackedJob(retried.job_id);
                  })}>Повторить задание</button>}
                {sheetJob?.status === "queued" && <button className="button" type="button" disabled={working} onClick={() => void mutate(async () => { await api.cancel(sheetJob.id); })}>Отменить задание</button>}
                {report ? <>
                  {(report.coverage.violation > 0 || report.coverage.unknown > 0) &&
                    <p className="report-summary muted">{reportSummary(report.coverage)}</p>}
                  {ocrLimit && <p className="ocr-limit" role="status">
                    {ocrLimit.explanation}{canCrop && " Выберите область на листе и запустите проверку фрагмента."}
                  </p>}
                  <div className="action-row report-links">
                    <a className="button" href={reportExportUrl(report.id, "json", true)}>JSON</a>
                    <a className="button" href={reportExportUrl(report.id, "html", true)}>HTML</a>
                  </div>
                  {reports.length > 1 && <label className="form-stack">Отчёт
                    <select value={report.id} onChange={(event) => { setSelectedReport(event.target.value); setFindingId(""); }}>
                      {reports.map((item) => <option value={item.id} key={item.id}>{displayDate(item.created_at)} · {verdictNames[item.verdict]}</option>)}
                    </select>
                  </label>}
                </> : <p className="muted">{pending ? "Сервер проверяет схему." : "Запустите проверку выбранного листа."}</p>}
              </section>
              {finding && <section className="inspector-section finding-detail">
                <h3>{findingName(finding)}</h3>
                <p>{finding.explanation}</p>
                {typeof finding.actual.ratio === "number" && typeof finding.expected.min_ratio === "number" && <div className="metric-row">
                  <div><span>Измерено</span><strong>{finding.actual.ratio.toLocaleString("ru")} : 1</strong></div>
                  <div><span>Требование</span><strong>≥ {finding.expected.min_ratio} : 1</strong></div>
                </div>}
                {finding.source_ref.href ? <a href={artifactUrl(finding.source_ref.href)} target="_blank" rel="noreferrer">Источник правила</a>
                  : <small className="muted">{finding.source_ref.document}{finding.source_ref.page ? " · стр. " + finding.source_ref.page : ""}{finding.source_ref.clause ? " · п. " + finding.source_ref.clause : ""}</small>}
              </section>}
              {report && <section className="inspector-section findings-section">
                <label className="form-stack">Наблюдения
                  <select value={filter} onChange={(event) => setFilter(event.target.value as Filter)}>
                    <option value="attention">Нужна проверка</option>
                    <option value="text">Распознанный текст</option>
                    <option value="all">Все результаты</option>
                  </select>
                </label>
                {displayedFindings.length ? <div className="finding-list">
                  {displayedFindings.map((item) => <button className="finding" type="button" key={item.id} data-status={item.status} aria-pressed={finding?.id === item.id} onClick={() => setFindingId(item.id)}>
                    <span>{findingName(item)}</span><small>{statusNames[item.status]}</small>
                  </button>)}
                </div> : <p className="muted">Для этого фильтра нет наблюдений.</p>}
              </section>}
            </>}
            {patch && version && (patch.status === "proposed" || patch.status === "applied") && <section className="inspector-section">
              <h3>Изменения схемы</h3>
              <div className="action-row">
                {patch.status === "proposed" ? <>
                  <button className="button" type="button" onClick={() => setPatchPreview(!patchPreview)}>{patchPreview ? "Показать оригинал" : "Предпросмотр"}</button>
                  <button className="button button-primary" type="button" disabled={working || version.id !== activeDocument?.current_version_id} onClick={() => applyPatch(false)}>Применить</button>
                </> : <button className="button" type="button" disabled={working || version.id !== activeDocument?.current_version_id} onClick={() => applyPatch(true)}>Отменить правку</button>}
              </div>
            </section>}
          </div>
        </aside>
      </div>
    </div>
  );
}

export default App;
