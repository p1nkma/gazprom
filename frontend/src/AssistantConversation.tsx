import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Page, Sparks } from "iconoir-react";
import { api, artifactUrl, isJobPending, reportExportUrl, type AuditReport, type ChatDetail, type Finding, type Job, type Patch, type Version } from "./api";
import "./assistant-conversation.css";

export interface AssistantConversationProps {
  chat?: ChatDetail;
  jobs: Job[];
  filename?: string;
  version?: Version;
  report?: AuditReport;
  patch?: Patch;
  findingId?: string;
  hoveredFindingId?: string | null;
  pending: boolean;
  working: boolean;
  cloudMode?: boolean;
  mode: "editor" | "dialog";
  onSend: (text: string) => void;
  onAnswer: (text: string) => void;
  onOpenReference: (kind: "report" | "version", id: string) => void;
  onSelectFinding: (id: string) => void;
  onHoverFinding?: (id: string | null) => void;
  onPreviewPatch: () => void;
  patchPreview: boolean;
  onApplyPatch: () => void;
  onRejectPatch: () => void;
  onUndoPatch: () => void;
  onOpenHtml: () => void;
  onOpenSheet?: () => void;
  onClearSheetContext?: () => void;
  previewingVersion?: boolean;
  composerBlocked?: boolean;
  patchLocked?: boolean;
  note?: string;
  contextLabel?: string;
  contextActions?: ReactNode;
  onAttach?: () => void;
  onLocateFinding?: () => void;
  onRetryJob?: (id: string) => void;
  onCancelJob?: (id: string) => void;
  onSelectPatch?: (id: string) => void;
}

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

const coverageLabels: Record<Finding["status"], string> = {
  violation: "Нарушения",
  unknown: "Требуют проверки",
  pass: "Подтверждено",
  not_applicable: "Не применяется",
};

const coverageOrder = ["violation", "unknown", "pass", "not_applicable"] as const;

const ruleNames: Record<string, string> = {
  "demo.column.min_ratio": "Пропорции корпуса",
  "demo.frame.navigation_main": "Зона навигации",
  "demo.intent.attachment": "Привязка датчика",
  "demo.intent.object_present": "Наличие объекта",
  "demo.intent.process_flow": "Связь объектов",
  "demo.intent.tag_present": "Обозначение объекта",
  "demo.raster.model": "Проверка модели",
  "demo.raster.model_candidate": "Наблюдение модели",
  "demo.raster.ocr_limit": "Охват распознавания",
  "demo.raster.ocr_region": "Область распознавания",
  "demo.raster.ocr_text": "Текст на схеме",
  "demo.style.fill": "Цвет заливки",
  "demo.style.label_font": "Шрифт подписи",
  "demo.tag.unique": "Уникальность обозначений",
};

const operationNames: Record<Patch["operations"][number]["field"], string> = {
  label_position: "Положение подписи",
  body_size: "Размер корпуса",
  body_position: "Положение корпуса",
  fill: "Цвет заливки",
};

const SHEET_SUGGESTIONS = [
  "Проверить схему",
  "Создать технологический узел",
  "Объяснить нарушение",
] as const;

const GENERAL_SUGGESTIONS = [
  "Создать схему с колонной К-101",
  "Создать технологический узел",
  "Какие правила проверяет профиль?",
] as const;

const dates = new Intl.DateTimeFormat("ru", { dateStyle: "short", timeStyle: "short" });
const times = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });
const numberFormat = new Intl.NumberFormat("ru");
const noMessages: ChatDetail["messages"] = [];

function pluralizeViolations(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${numberFormat.format(count)} нарушение`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${numberFormat.format(count)} нарушения`;
  return `${numberFormat.format(count)} нарушений`;
}

function reportStatusPill(report: AuditReport): string {
  if (report.verdict === "pass") return "Нарушений не найдено";
  if (report.verdict === "incomplete") return "Частичный отчёт";
  const count = report.coverage.violation;
  return count > 0 ? pluralizeViolations(count) : "Найдены нарушения";
}

function findingName(finding: Finding) {
  if (typeof finding.actual.text === "string" && finding.actual.text) return finding.actual.text;
  return ruleNames[finding.rule_id] ?? finding.explanation;
}

function sourceDocument(finding: Finding) {
  const { document, page, clause } = finding.source_ref;
  return [document, page === null ? null : `стр. ${page}`, clause ? `п. ${clause}` : null].filter(Boolean).join(" · ");
}

function findingSourceUrl(href: string | null) {
  if (!href) return undefined;
  try {
    return artifactUrl(href);
  } catch {
    return undefined;
  }
}

function FindingDetail({ finding, onLocate }: { finding: Finding; onLocate?: () => void }) {
  const href = findingSourceUrl(finding.source_ref.href);
  return <div className="conversation-finding-detail">
    {(findingName(finding) !== finding.explanation) && <p>{finding.explanation}</p>}
    {typeof finding.actual.ratio === "number" && typeof finding.expected.min_ratio === "number" && <dl className="conversation-finding-metrics">
      <div><dt>Измерено</dt><dd>{numberFormat.format(finding.actual.ratio)} : 1</dd></div>
      <div><dt>Минимум</dt><dd>{numberFormat.format(finding.expected.min_ratio)} : 1</dd></div>
    </dl>}
    {typeof finding.actual.height === "number" && typeof finding.actual.width === "number" && <small className="conversation-muted">Высота {numberFormat.format(finding.actual.height)} · Ширина {numberFormat.format(finding.actual.width)}</small>}
    <small className="conversation-muted">{href ? <a href={href} target="_blank" rel="noreferrer">{sourceDocument(finding)}</a> : sourceDocument(finding)}</small>
    {onLocate && finding.evidence.some((item) => item.bbox !== null) && <div><button className="button" type="button" onClick={onLocate}>Показать на схеме</button></div>}
  </div>;
}

interface ReportActions {
  findingId?: string;
  hoveredFindingId?: string | null;
  onSelectFinding: (id: string) => void;
  onHoverFinding?: (id: string | null) => void;
  onOpenHtml: () => void;
  onOpenSheet?: () => void;
  onLocateFinding?: () => void;
}

function ReportCard({ report, reportId, onOpen, active }: {
  report?: AuditReport;
  reportId: string;
  onOpen: () => void;
  active?: ReportActions;
}) {
  const [filter, setFilter] = useState<"attention" | "text" | "all">("attention");
  const activeFinding = report?.findings.find((finding) => finding.id === active?.findingId);
  const findings = report?.findings.filter((finding) => {
    if (filter === "all") return true;
    if (filter === "text") return finding.rule_id === "demo.raster.ocr_text";
    return (finding.status === "violation" || finding.status === "unknown") && finding.rule_id !== "demo.raster.ocr_text";
  }) ?? [];
  const hasText = report?.findings.some((finding) => finding.rule_id === "demo.raster.ocr_text");
  const hasOcrLimit = report?.findings.some((finding) => finding.rule_id === "demo.raster.ocr_limit");
  return <section className="conversation-artifact conversation-report" data-verdict={report?.verdict}>
    <div className="conversation-card-header">
      <div>
        <p className="conversation-card-type">Отчёт проверки</p>
        {report && <h3>{report.verdict === "pass" && !report.intent_id ? "Правила профиля пройдены" : verdictNames[report.verdict]}</h3>}
      </div>
      <div className="conversation-card-meta">
        {report && <span className="conversation-status-pill" data-verdict={report.verdict}>{reportStatusPill(report)}</span>}
        {report?.intent_revision !== null && report?.intent_revision !== undefined && <span className="conversation-muted">Задание · версия {report.intent_revision}</span>}
      </div>
    </div>
    {report && <dl className="conversation-coverage">
      {coverageOrder.map((status) => <div data-status={status} key={status}>
        <dt>{coverageLabels[status]}</dt><dd>{numberFormat.format(report.coverage[status])}</dd>
      </div>)}
    </dl>}
    {active && report && report.findings.length > 0 && <div className="conversation-observations">
      <label className="conversation-filter"><span>Наблюдения</span>
        <select value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)}>
          <option value="attention">Нужна проверка</option>
          {hasText && <option value="text">Распознанный текст</option>}
          <option value="all">Все результаты</option>
        </select>
      </label>
      {findings.length > 0 ? <ul className="conversation-findings">
        {findings.map((item, index) => {
          const hovered = active.hoveredFindingId === item.id;
          return <li key={`${item.id}-${index}`}>
            <button type="button" className={`conversation-finding${hovered ? " is-hovered" : ""}`} data-finding-id={item.id}
              data-status={item.status} data-hovered={hovered ? "true" : undefined} aria-pressed={activeFinding?.id === item.id}
              onClick={() => active.onSelectFinding(item.id)}
              onMouseEnter={() => active.onHoverFinding?.(item.id)}
              onMouseLeave={() => active.onHoverFinding?.(null)}>
              <span>{findingName(item)}</span><small>{statusNames[item.status]}</small>
            </button>
            {activeFinding?.id === item.id && <FindingDetail finding={item} onLocate={active.onLocateFinding} />}
          </li>;
        })}
      </ul> : <p className="conversation-muted">Для этого фильтра нет наблюдений.</p>}
      {activeFinding && !findings.includes(activeFinding) && <FindingDetail finding={activeFinding} onLocate={active.onLocateFinding} />}
      {hasOcrLimit && <p className="conversation-muted">Чтобы проверить участок листа, выделите его на схеме и отправьте запрос на проверку фрагмента.</p>}
    </div>}
    <div className="conversation-actions">
      {active ? <>
        <button className="button" type="button" onClick={active.onOpenHtml}>Открыть HTML-отчёт</button>
        <a className="button" href={reportExportUrl(reportId, "json", true)}>Скачать JSON</a>
        {active.onOpenSheet && <button className="button" type="button" onClick={active.onOpenSheet}>Открыть лист</button>}
      </> : <button className="button" type="button" onClick={onOpen}>Открыть отчёт</button>}
    </div>
  </section>;
}

function operationValue(value: Patch["operations"][number]["old"], field: Patch["operations"][number]["field"]) {
  if (!Array.isArray(value)) return value ?? "Не задано";
  return value.map((coordinate) => numberFormat.format(coordinate)).join(field === "body_size" ? " × " : ", ");
}

function PatchCard({ patch, controls }: { patch: Patch; controls: AssistantConversationProps }) {
  const patchTitles: Record<Patch["status"], string> = {
    proposed: "Предложение правки",
    stale: "Правка для предыдущей версии",
    applied: "Правка применена",
    undone: "Правка отменена",
    rejected: "Правка отклонена",
  };
  const locked = controls.patchLocked || controls.working;
  const canEdit = !controls.previewingVersion && !locked;
  return <section className="conversation-artifact conversation-patch">
    <div className="conversation-card-header"><h3>{patchTitles[patch.status]}</h3></div>
    <ul className="conversation-operations">
      {patch.operations.map((operation) => <li key={operation.id}>
        <span>{operationNames[operation.field]} <small>{operation.target_id}</small></span>
        <span><del>{operationValue(operation.old, operation.field)}</del> <span aria-label="заменить на">→</span> <strong>{operationValue(operation.new, operation.field)}</strong></span>
      </li>)}
    </ul>
    {patch.status === "proposed" && <div className="conversation-actions">
      <button className="button" type="button" disabled={locked} onClick={controls.onPreviewPatch}>{controls.patchPreview ? "Показать оригинал" : "Предпросмотр"}</button>
      <button className="button button-primary" type="button" disabled={!canEdit || controls.pending} onClick={controls.onApplyPatch}>Применить</button>
      <button className="button" type="button" disabled={locked} onClick={controls.onRejectPatch}>Отклонить</button>
    </div>}
    {patch.status === "applied" && <div className="conversation-actions">
      <button className="button" type="button" disabled={!canEdit || controls.pending} onClick={controls.onUndoPatch}>Отменить правку</button>
    </div>}
  </section>;
}

export function AssistantConversation(props: AssistantConversationProps) {
  const {
    chat, jobs, filename, version, report, patch, findingId, hoveredFindingId, pending, working, cloudMode, mode, note,
    onSend, onAnswer, onOpenReference, onSelectFinding, onHoverFinding, onOpenHtml, onOpenSheet, onClearSheetContext,
    onAttach, contextLabel, contextActions, onLocateFinding, onRetryJob, onCancelJob, onSelectPatch,
  } = props;
  const [draft, setDraft] = useState({ chatId: chat?.id, text: "" });
  const [previews, setPreviews] = useState<Record<string, AuditReport | null>>({});
  const requestedPreviews = useRef(new Set<string>());
  const headingId = useId();
  const inputId = useId();
  const activeReportId = useId();
  const thread = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const visibleChat = useRef<string | undefined>(undefined);
  const messages = chat?.messages ?? noMessages;
  const reportId = report?.id;
  const lastMessageId = messages.at(-1)?.id;
  const latestFirst = [...messages].reverse();
  const firstReportMessage = new Map<string, string>();
  const latestJobMessage = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const ref of message.refs) {
      if (ref.kind === "report" && !firstReportMessage.has(ref.id)) firstReportMessage.set(ref.id, message.id);
      if (ref.kind === "job") latestJobMessage.set(ref.id, message.id);
    }
  }
  const activeReportMessageId = reportId ? firstReportMessage.get(reportId) : undefined;
  const activePatchMessage = latestFirst.find((message) => message.role === "assistant" && message.refs.some((ref) => ref.kind === "patch" && ref.id === patch?.id));
  const previewIds = [...new Set(latestFirst.filter((message) => message.role === "assistant")
    .flatMap((message) => message.refs.filter((ref) => ref.kind === "report" && ref.id !== reportId).map((ref) => ref.id)))].slice(0, 6).join(",");
  const waitingJob = jobs.find((job) => job.status === "needs_input" && job.question);
  const runningJob = jobs.find(isJobPending);
  const question = waitingJob?.question;
  const disabled = !chat || working || pending || props.composerBlocked;
  const draftText = draft.chatId === chat?.id ? draft.text : "";

  useEffect(() => {
    for (const id of previewIds.split(",").filter(Boolean)) {
      if (requestedPreviews.current.has(id)) continue;
      requestedPreviews.current.add(id);
      void api.report(id).then(
        (result) => setPreviews((current) => ({ ...current, [id]: result })),
        () => setPreviews((current) => ({ ...current, [id]: null })),
      );
    }
  }, [previewIds]);

  useLayoutEffect(() => {
    if (visibleChat.current !== chat?.id) atBottom.current = true;
    visibleChat.current = chat?.id;
    if (atBottom.current && thread.current) thread.current.scrollTop = thread.current.scrollHeight;
  }, [chat?.id, lastMessageId, pending, question?.id, reportId]);

  function submit(text: string) {
    const request = text.trim();
    if (disabled || !request) return;
    atBottom.current = true;
    setDraft({ chatId: chat?.id, text: "" });
    if (question) onAnswer(request);
    else onSend(request);
  }

  function focusActiveReport() {
    const anchor = document.getElementById(activeReportId);
    anchor?.scrollIntoView({ block: "start" });
    anchor?.focus({ preventScroll: true });
  }

  function submitDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submit(draftText);
  }

  const activeReportActions: ReportActions = {
    findingId,
    hoveredFindingId,
    onSelectFinding,
    onHoverFinding,
    onOpenHtml,
    onOpenSheet: mode === "dialog" ? onOpenSheet : undefined,
    onLocateFinding,
  };
  const renderedActiveReport = report && <div id={activeReportId} tabIndex={-1} className="conversation-report-anchor">
    <ReportCard key={report.id} report={report} reportId={report.id} onOpen={() => onOpenReference("report", report.id)} active={activeReportActions} />
  </div>;
  const renderedActivePatch = patch && <PatchCard patch={patch} controls={props} />;
  const placeholder = question ? "Введите ответ" : version ? "Например, проверь схему или объясни замечание" : "Например, создай схему с колонной К-101";
  const format = version?.source_artifact.media_type.split(/[\/+]/)[1].toUpperCase();
  const hasSheetContext = Boolean(version || filename);
  const activeFilename = filename || (version ? "Выбранный лист" : undefined);
  const showEmptyHero = messages.length === 0 && !report && !patch && !pending && !working;
  const suggestions = hasSheetContext ? SHEET_SUGGESTIONS : GENERAL_SUGGESTIONS;

  return <section className={`assistant-conversation assistant-conversation--${mode}`} aria-labelledby={headingId}>
    <header className="conversation-header">
      <div className="conversation-inner">
        <h2 id={headingId}>{mode === "editor" ? "Ассистент" : chat?.title ?? "Инженерный диалог"}</h2>
        {mode === "editor" && chat && <p className="conversation-muted conversation-chat-title" title={chat.title}>{chat.title}</p>}
      </div>
    </header>
    <div className="conversation-thread" ref={thread} role="log" aria-label="Сообщения диалога" aria-relevant="additions text" onScroll={(event) => {
      const target = event.currentTarget;
      atBottom.current = target.scrollHeight - target.scrollTop - target.clientHeight < 72;
    }}>
      <div className={`conversation-inner conversation-timeline${showEmptyHero ? " conversation-timeline--empty" : ""}`}>
        {showEmptyHero && <div className="conversation-empty">
          <div className="conversation-empty-icon" aria-hidden="true">
            <Sparks width={20} height={20} />
          </div>
          <h3>{chat ? "Начните диалог" : "Выберите диалог"}</h3>
          {chat && <p className="conversation-muted">
            {hasSheetContext
              ? "Отправьте запрос о выбранном листе или выберите готовый сценарий."
              : "Опишите схему, задайте вопрос по правилам или прикрепите файл для проверки."}
          </p>}
          {chat && !question && <div className="conversation-suggestions" role="group" aria-label="Примеры запросов">
            {suggestions.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                className="conversation-suggestion-chip"
                disabled={disabled}
                onClick={() => submit(suggestion)}
              >
                {suggestion}
              </button>
            ))}
          </div>}
        </div>}
        {messages.map((message) => {
          const assistant = message.role === "assistant";
          const messageDate = new Date(message.created_at);
          const messageJobId = message.refs.filter((reference) => reference.kind === "job").at(-1)?.id;
          const job = assistant ? jobs.find((item) => item.id === messageJobId) : undefined;
          const superseded = job && jobs.some((item) => item.previous_job_id === job.id);
          return <article className="conversation-message" data-role={message.role} key={message.id}>
            <header>
              <span className="conversation-role">
                <span className="conversation-role-badge" data-role={message.role} aria-hidden={assistant ? "true" : undefined}>
                  {assistant ? "M" : "Вы"}
                </span>
                {assistant && <strong>Ассистент</strong>}
              </span>
              <time dateTime={message.created_at} title={dates.format(messageDate)}>{times.format(messageDate)}</time>
            </header>
            <p className="conversation-message-text">{message.text}</p>
            {message.refs.some((ref) => ref.kind === "version") && <div className="conversation-actions conversation-message-refs">
              {message.refs.filter((ref) => ref.kind === "version").map((ref) => <button className="button" type="button" key={ref.id} onClick={() => onOpenReference("version", ref.id)}>Открыть лист</button>)}
            </div>}
            {assistant && message.refs.filter((ref) => ref.kind === "report").map((ref) => {
              const active = ref.id === reportId;
              if (firstReportMessage.get(ref.id) === message.id) {
                return active ? <div key={ref.id}>{renderedActiveReport}</div>
                  : <ReportCard key={ref.id} report={previews[ref.id] ?? undefined} reportId={ref.id} onOpen={() => onOpenReference("report", ref.id)} />;
              }
              return <div className="conversation-actions" key={ref.id}>
                <button className="button" type="button" onClick={active ? focusActiveReport : () => onOpenReference("report", ref.id)}>Связанный отчёт</button>
              </div>;
            })}
            {assistant && message.refs.filter((ref) => ref.kind === "patch").map((ref) => ref.id === patch?.id ? (
              message === activePatchMessage ? <div key={ref.id}>{renderedActivePatch}</div> : null
            ) : onSelectPatch && <div className="conversation-actions" key={ref.id}>
              <button className="button" type="button" onClick={() => onSelectPatch(ref.id)}>Открыть правку</button>
            </div>)}
            {onRetryJob && job && latestJobMessage.get(job.id) === message.id && !superseded && (job.status === "failed" || job.status === "partial") && <div className="conversation-actions">
              <button className="button" type="button" disabled={working || pending} onClick={() => onRetryJob(job.id)}>Повторить задание</button>
            </div>}
          </article>;
        })}
        {!activeReportMessageId && renderedActiveReport}
        {!activePatchMessage && renderedActivePatch}
        {pending && <div className="conversation-processing" role="status">
          <span>{runningJob?.status === "queued" ? "Запрос в очереди" : runningJob?.stage === "auditing" ? "Проверяю схему" : "Обрабатываю запрос"}</span>
          {runningJob?.status === "queued" && onCancelJob && <button className="button" type="button" disabled={working} onClick={() => onCancelJob(runningJob.id)}>Отменить задание</button>}
        </div>}
      </div>
    </div>
    {chat && <div className="conversation-bottom">
      <div className="conversation-inner">
        {version && <div className="conversation-context" role="group" aria-label="Активный лист">
          <div className="conversation-file">
            <strong title={filename}>{filename || "Выбранный лист"}</strong>
            <small>{format}{props.previewingVersion ? " · прошлая версия" : ""}{props.patchPreview ? " · предпросмотр правки" : ""}</small>
          </div>
          {onOpenSheet && <button className="button" type="button" onClick={onOpenSheet}>{mode === "dialog" ? "Открыть лист" : "О листе"}</button>}
          {report && <button className="button" type="button" onClick={focusActiveReport}>К отчёту</button>}
          {contextLabel && <p className="conversation-context-label conversation-muted">{contextLabel}</p>}
        </div>}
        {contextActions && <div className="conversation-context-extras">{contextActions}</div>}
        {question && <div className="conversation-question">
          <strong>{question.prompt}</strong>
          <div className="conversation-actions">
            {question.options.map((option, index) => <button className="button" key={`${option}-${index}`} type="button" disabled={disabled} onClick={() => submit(option)}>{option}</button>)}
            {onCancelJob && <button className="button" type="button" disabled={working} onClick={() => onCancelJob(waitingJob.id)}>Отменить задание</button>}
          </div>
        </div>}
        {note && <p className="conversation-note" role="status">{note}</p>}
        <form className="conversation-composer" onSubmit={submitDraft} aria-label="Сообщение ассистенту">
          <label htmlFor={inputId} className="visually-hidden">{question ? "Ответ на уточнение" : "Запрос ассистенту"}</label>
          <textarea id={inputId} value={draftText} maxLength={4000} placeholder={placeholder} rows={2}
            onChange={(event) => setDraft({ chatId: chat.id, text: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit(draftText);
              }
            }} />
          <div className="conversation-composer-actions">
            <div className="conversation-composer-tools">
              {onAttach && <button className="button" type="button" disabled={working} onClick={onAttach}>Прикрепить файл</button>}
              {activeFilename && (
                <span className="conversation-sheet-chip" title={activeFilename}>
                  <Page width={13} height={13} aria-hidden="true" />
                  <span className="conversation-sheet-chip-name">{activeFilename}</span>
                  {onClearSheetContext && (
                    <button
                      type="button"
                      className="conversation-sheet-chip-clear"
                      aria-label="Убрать контекст листа"
                      disabled={working}
                      onClick={onClearSheetContext}
                    >
                      ×
                    </button>
                  )}
                </span>
              )}
            </div>
            <button type="submit" className="button button-primary" disabled={disabled || !draftText.trim()}>{question ? "Ответить" : "Отправить"}</button>
          </div>
        </form>
        {cloudMode && !contextActions && <p className="conversation-cloud conversation-muted">Облачная модель принимает учебные данные.</p>}
      </div>
    </div>}
  </section>;
}
