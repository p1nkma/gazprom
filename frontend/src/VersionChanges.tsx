import { useEffect, useMemo, useState } from "react";
import {
  api,
  type AuditReport,
  type ComparisonValue,
  type FieldDelta,
  type Finding,
  type FindingDelta,
  type Scene,
  type SceneChanges,
  type Version,
  type VersionComparison,
} from "./api";

interface VersionChangesProps {
  version?: Version;
  versions: Version[];
  reports: AuditReport[];
  selectedReportId?: string;
  scene?: Scene;
  currentVersionId?: string;
  onOpenVersion: (id: string) => void;
}

type ReportPair = { before_report_id: string; after_report_id: string };

type ComparisonState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
    status: "ready";
    result: VersionComparison;
    beforeScene?: Scene;
    beforeReport?: AuditReport;
    afterReport?: AuditReport;
    beforeReportUnavailable: boolean;
  };

const originNames: Record<Version["origin"], string> = {
  upload: "Загрузка",
  generated: "Генерация",
  manual: "Ручная правка",
  patch: "Правка аудитора",
  undo: "Отмена правки",
  snapshot: "Снимок черновика",
};

const objectNames: Record<Scene["nodes"][number]["kind"], string> = {
  column: "Колонна",
  vessel: "Ёмкость",
  pump: "Насос",
  level_indicator: "Датчик уровня",
  pressure_indicator: "Датчик давления",
};

const statusNames: Record<Finding["status"], string> = {
  violation: "Нарушение",
  unknown: "Требует проверки",
  pass: "Подтверждено",
  not_applicable: "Не применяется",
};

const fieldNames: Record<string, string> = {
  kind: "Тип",
  ugo_id: "Обозначение",
  tag_raw: "Тег",
  body_bounds: "Границы корпуса",
  body_size: "Размер корпуса",
  fill: "Цвет заливки",
  label_font_family: "Шрифт подписи",
  label_position: "Положение подписи",
  rendered_bounds: "Границы элемента",
  ports: "Точки подключения",
  from: "Начало",
  to: "Конец",
  direction: "Направление",
  points: "Координаты линии",
  viewport: "Кадр",
  frame_complete: "Полнота кадра",
  navigation_main: "Главный переход",
  ratio: "Отношение высоты к ширине",
  width: "Ширина",
  height: "Высота",
  min_ratio: "Минимальное отношение",
  tag: "Тег",
  label: "Подпись",
  column_id: "Колонна",
  instrument_id: "Прибор",
  low: "Нижняя граница",
  high: "Верхняя граница",
};

const valueNames: Record<string, string> = {
  ...objectNames,
  process_flow: "Технологическая связь",
  instrument_attachment: "Привязка прибора",
  forward: "По направлению линии",
  reverse: "Против направления линии",
  none: "Без направления",
};

const ruleNames: Record<string, string> = {
  "demo.column.min_ratio": "Пропорции корпуса",
  "demo.frame.navigation_main": "Зона навигации",
};

const dateFormat = new Intl.DateTimeFormat("ru", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const numberFormat = new Intl.NumberFormat("ru", { maximumFractionDigits: 3 });

function formatDate(value: string) {
  return dateFormat.format(new Date(value));
}

function versionLabel(version: Version) {
  return originNames[version.origin] + " · " + formatDate(version.created_at);
}

function sameAuditContext(before: AuditReport, after: AuditReport) {
  return before.profile_id === after.profile_id &&
    before.ruleset_version === after.ruleset_version &&
    before.catalog_version === after.catalog_version &&
    before.intent_id === after.intent_id &&
    before.intent_revision === after.intent_revision;
}

function newest<T extends { created_at: string }>(items: T[]) {
  return [...items].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

function findReportPair(baseReports: AuditReport[], reports: AuditReport[]) {
  const bases = newest(baseReports);
  for (const after of newest(reports)) {
    const before = bases.find((item) => sameAuditContext(item, after));
    if (before) return { before, after };
  }
  return undefined;
}

function nodeName(scene: Scene | undefined, id: string) {
  const node = scene?.nodes.find((item) => item.id === id);
  if (!node) return id;
  return node.tag_raw ? objectNames[node.kind] + " " + node.tag_raw : objectNames[node.kind];
}

function linkName(scene: Scene | undefined, id: string) {
  const link = scene?.edges.find((item) => item.id === id);
  if (!link) return id;
  const from = link.from ? nodeName(scene, link.from.node_id) : "Без начала";
  const to = link.to ? nodeName(scene, link.to.node_id) : "Без конца";
  return from + " → " + to;
}

function formatValue(value: ComparisonValue, scene?: Scene): string {
  if (value === null) return "Не указано";
  if (typeof value === "boolean") return value ? "Да" : "Нет";
  if (typeof value === "number") return numberFormat.format(value);
  if (typeof value === "string") return Object.hasOwn(valueNames, value) ? valueNames[value] : value;
  if (Array.isArray(value)) return value.length ? value.map((item) => formatValue(item, scene)).join(" · ") : "Пусто";
  if (typeof value.node_id === "string" && typeof value.port_id === "string") {
    return nodeName(scene, value.node_id) + " / " + value.port_id;
  }
  if (typeof value.id === "string" && Array.isArray(value.point)) {
    return value.id + " (" + formatValue(value.point, scene) + ")";
  }
  return Object.entries(value).map(([field, item]) =>
    (fieldNames[field] ?? field) + " " + formatValue(item, scene),
  ).join(" · ");
}

function formatFieldValue(field: string, value: ComparisonValue, scene?: Scene) {
  if (field === "body_size" && Array.isArray(value) && value.length === 2) {
    return value.map((side) => formatValue(side)).join(" × ");
  }
  if (field === "ratio" && typeof value === "number") {
    return numberFormat.format(value) + ":1";
  }
  return formatValue(value, scene);
}

function ChangeFacts({
  fields,
  beforeScene,
  afterScene,
}: {
  fields: FieldDelta[];
  beforeScene?: Scene;
  afterScene?: Scene;
}) {
  return <dl className="change-facts">
    {fields.map((field) => <div key={field.field}>
      <dt>{fieldNames[field.field] ?? field.field}</dt>
      <dd>
        <span className="change-before">{formatFieldValue(field.field, field.before, beforeScene)}</span>
        <span aria-label="изменилось на"> → </span>
        <span className="change-after">{formatFieldValue(field.field, field.after, afterScene)}</span>
      </dd>
    </div>)}
  </dl>;
}

function hasChanges(value: SceneChanges) {
  return value.added.length > 0 || value.removed.length > 0 || value.changed.length > 0;
}

const geometryFields = new Set(["body_bounds", "rendered_bounds", "ports"]);

function ObjectFacts({
  fields,
  beforeScene,
  afterScene,
}: {
  fields: FieldDelta[];
  beforeScene?: Scene;
  afterScene?: Scene;
}) {
  const essential = fields.filter((field) => !geometryFields.has(field.field));
  const details = fields.filter((field) => geometryFields.has(field.field));
  return <>
    {essential.length > 0 && <ChangeFacts fields={essential} beforeScene={beforeScene} afterScene={afterScene} />}
    {details.length > 0 && <details className="change-technical" open={essential.length === 0 || undefined}>
      <summary>Границы и точки подключения</summary>
      <ChangeFacts fields={details} beforeScene={beforeScene} afterScene={afterScene} />
    </details>}
  </>;
}

function SceneDeltas({
  label,
  value,
  getName,
  beforeScene,
  afterScene,
}: {
  label: string;
  value: SceneChanges;
  getName: (scene: Scene | undefined, id: string) => string;
  beforeScene?: Scene;
  afterScene?: Scene;
}) {
  if (!hasChanges(value)) return null;
  return <section className="changes-section">
    <h3>{label}</h3>
    <ul className="changes-list">
      {value.added.map((id) => <li className="change-entry" key={"added:" + id}>
        <span className="change-state">Добавлено</span> <strong>{getName(afterScene, id)}</strong>
      </li>)}
      {value.removed.map((id) => <li className="change-entry" key={"removed:" + id}>
        <span className="change-state">Удалено</span> <strong>{getName(beforeScene, id)}</strong>
      </li>)}
      {value.changed.map((item) => <li className="change-entry" key={"changed:" + item.id}>
        <strong>{getName(afterScene, item.id)}</strong>
        <ObjectFacts fields={item.fields} beforeScene={beforeScene} afterScene={afterScene} />
      </li>)}
    </ul>
  </section>;
}

function findingDeltaName(change: FindingDelta, beforeScene?: Scene, afterScene?: Scene) {
  const finding = change.after ?? change.before;
  if (!finding) return change.id;
  const name = ruleNames[finding.rule_id] ?? finding.explanation;
  const scene = change.after ? afterScene : beforeScene;
  const target = finding.target_ids.filter((id) => scene?.nodes.some((node) => node.id === id))
    .map((id) => nodeName(scene, id)).join(", ");
  return target ? name + " · " + target : name;
}

function findingFacts(change: FindingDelta): FieldDelta[] {
  const before = change.before?.actual ?? {};
  const after = change.after?.actual ?? {};
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => before[field] !== after[field])
    .map((field) => ({ field, before: before[field] ?? null, after: after[field] ?? null }));
}

function AuditDeltas({
  data,
  beforeScene,
  afterScene,
}: {
  data: Extract<ComparisonState, { status: "ready" }>;
  beforeScene?: Scene;
  afterScene?: Scene;
}) {
  const audit = data.result.audit;
  if (!audit) {
    return <p className="comparison-context muted">
      {data.beforeReportUnavailable
        ? "Показаны изменения схемы. Отчёты базовой версии недоступны."
        : "Показаны изменения схемы. Для сравнения нарушений нужны отчёты с одинаковыми настройками проверки."}
    </p>;
  }
  const violations = audit.changes.filter((change) =>
    change.before?.status === "violation" || change.after?.status === "violation",
  );
  return <section className="changes-section">
    <h3>Нарушения в отчётах</h3>
    {data.beforeReport && data.afterReport && <p className="comparison-context muted">
      До {formatDate(data.beforeReport.created_at)} · после {formatDate(data.afterReport.created_at)}
    </p>}
    {violations.length ? <ul className="changes-list">
      {violations.map((change) => {
        const facts = findingFacts(change);
        return <li className="change-entry" key={change.id + ":" + change.occurrence}>
          <strong>{findingDeltaName(change, beforeScene, afterScene)}</strong>
          <p>
            <span className="change-before">{change.before ? statusNames[change.before.status] : "Без результата в базовом отчёте"}</span>
            <span aria-label="изменилось на"> → </span>
            <span className="change-after">{change.after ? statusNames[change.after.status] : "Результат отсутствует в новом отчёте"}</span>
          </p>
          {facts.length > 0 && <ChangeFacts fields={facts} beforeScene={beforeScene} afterScene={afterScene} />}
        </li>;
      })}
    </ul> : <p className="muted">Нарушения в этих отчётах совпадают.</p>}
  </section>;
}

function VersionChanges({
  version, versions, reports, selectedReportId, scene, currentVersionId, onOpenVersion,
}: VersionChangesProps) {
  const parentId = version?.parent_id;
  const parentListed = versions.some((item) => item.id === parentId);
  const [outsideParent, setOutsideParent] = useState<Version>();
  useEffect(() => {
    if (!parentId || parentListed) return;
    let active = true;
    api.version(parentId).then((parent) => {
      if (active) setOutsideParent(parent);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [parentId, parentListed]);
  const available = useMemo(() => {
    const result = [...versions];
    if (version && !result.some((item) => item.id === version.id)) result.push(version);
    if (outsideParent && outsideParent.id === parentId && !result.some((item) => item.id === parentId)) {
      result.push(outsideParent);
    }
    return newest(result);
  }, [version, versions, parentId, outsideParent]);
  const comparable = available.filter((item) => item.id !== version?.id &&
    item.source_artifact.media_type === "image/svg+xml");
  const defaultBase = comparable.find((item) => item.id === version?.parent_id) ??
    comparable.find((item) => version && Date.parse(item.created_at) < Date.parse(version.created_at));
  const [picked, setPicked] = useState<{ targetId: string; baseId: string }>();
  const [retry, setRetry] = useState(0);
  const targetId = version?.source_artifact.media_type === "image/svg+xml" ? version.id : "";
  const baseId = picked?.targetId === targetId && comparable.some((item) => item.id === picked.baseId)
    ? picked.baseId
    : defaultBase?.id ?? "";
  const [request, setRequest] = useState<{
    targetId: string;
    baseId: string;
    state: ComparisonState;
  }>();
  const view = request?.targetId === targetId && request?.baseId === baseId ? request.state : undefined;

  useEffect(() => {
    if (!targetId || !baseId) return;
    const controller = new AbortController();
    const update = (state: ComparisonState) => {
      if (!controller.signal.aborted) setRequest({ targetId, baseId, state });
    };
    update({ status: "loading" });

    async function compare() {
      const [baseline, geometry] = await Promise.allSettled([api.reports(baseId), api.scene(baseId)]);
      if (controller.signal.aborted) return;
      const selected = reports.find((report) => report.id === selectedReportId);
      const candidates = selected ? [selected] : reports;
      const match = baseline.status === "fulfilled" ? findReportPair(baseline.value, candidates) : undefined;
      const pair: ReportPair | undefined = match && {
        before_report_id: match.before.id,
        after_report_id: match.after.id,
      };
      try {
        const result = await api.comparison(targetId, baseId, pair, controller.signal);
        update({
          status: "ready",
          result,
          beforeScene: geometry.status === "fulfilled" ? geometry.value : undefined,
          beforeReport: match?.before,
          afterReport: match?.after,
          beforeReportUnavailable: baseline.status === "rejected",
        });
      } catch (reason) {
        update({
          status: "error",
          message: reason instanceof Error ? reason.message : "Не удалось сравнить версии.",
        });
      }
    }

    void compare();
    return () => controller.abort();
  }, [targetId, baseId, reports, selectedReportId, retry]);

  if (!version) return <p className="version-changes muted">Откройте сохранённый лист, чтобы посмотреть изменения.</p>;

  return <div className="version-changes">
    <section className="changes-section">
      <h2>Версии листа</h2>
      <ul className="version-history">
        {(available.length ? available : [version]).map((item) => <li className="version-entry" key={item.id}>
          {item.id === version.id
            ? <span aria-current="true"><strong>{versionLabel(item)}</strong> <small className="muted">Открыта</small></span>
            : <button className="sidebar-entry" type="button" onClick={() => onOpenVersion(item.id)}>
              <span>{versionLabel(item)}</span>
              {item.id === currentVersionId && <small className="muted">Текущая</small>}
            </button>}
        </li>)}
      </ul>
    </section>
    <section className="changes-section">
      <h2>Сравнение версий</h2>
      {!targetId ? <p className="muted">Сравнение геометрии доступно для листов SVG.</p>
        : comparable.length ? <label className="form-stack">Сравнить с
          <select aria-label="Сравнить с" value={baseId} onChange={(event) => {
            setPicked({ targetId, baseId: event.target.value });
          }}>
            {!baseId && <option value="">Выберите базовую версию</option>}
            {comparable.map((item) => <option value={item.id} key={item.id}>{versionLabel(item)}</option>)}
          </select>
        </label> : <p className="muted">Для сравнения нужна ещё одна сохранённая версия SVG.</p>}
    </section>
    {targetId && baseId && (!view || view.status === "loading") && <p className="comparison-context muted" role="status">Сравниваем версии…</p>}
    {view?.status === "error" && <section className="changes-section">
      <p className="error-text" role="alert">{view.message}</p>
      <button className="button" type="button" onClick={() => setRetry((value) => value + 1)}>Повторить сравнение</button>
    </section>}
    {view?.status === "ready" && <div className="changes-groups">
      {view.result.frame.length > 0 && <section className="changes-section">
        <h3>Кадр</h3>
        <ChangeFacts fields={view.result.frame} />
      </section>}
      <SceneDeltas label="Объекты" value={view.result.objects} getName={nodeName} beforeScene={view.beforeScene} afterScene={scene} />
      <SceneDeltas label="Связи" value={view.result.links} getName={linkName} beforeScene={view.beforeScene} afterScene={scene} />
      {!view.result.frame.length && !hasChanges(view.result.objects) && !hasChanges(view.result.links) &&
        <p className="comparison-context muted">
          Объекты, связи и кадр совпадают.{view.result.source_changed && " Содержимое исходных файлов различается."}
        </p>}
      <AuditDeltas data={view} beforeScene={view.beforeScene} afterScene={scene} />
    </div>}
  </div>;
}

export default VersionChanges;
