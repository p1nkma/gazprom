import { useEffect, useMemo, useState, useSyncExternalStore, type ChangeEvent, type FormEvent } from "react";
import {
  api,
  type ComponentCreateInput,
  type ComponentDefinition,
  type ComponentPort,
  type ComponentUpdateInput,
  type RuntimeSettings,
  type SymbolKind,
} from "./api";
import { COMPONENT_DRAG_TYPE, symbols, UGO_DRAG_TYPE } from "./editorGraph";
import { ShortcutSettings } from "./ShortcutSettings";
import type { ShortcutBindings } from "./shortcuts";
import { SymbolPreviewSvg } from "./SymbolGraphic";
import "./workspace-panels.css";

export type Theme = "light" | "dark" | "system";
export type CanvasPreferences = { showGrid: boolean; showMinimap: boolean; snapToGrid: boolean };

export interface CatalogPanelProps {
  compact?: boolean;
  onInsert?: (kind: SymbolKind) => void;
  onInsertComponent?: (component: ComponentDefinition) => void;
  onOpenFullCatalog?: () => void;
  selectionComponentDraft?: ComponentDefinition | null;
}

export interface SettingsPanelProps {
  settings?: RuntimeSettings;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  preferences: CanvasPreferences;
  onPreferencesChange: (preferences: CanvasPreferences) => void;
  onResetWorkspace: () => void;
  shortcutBindings?: ShortcutBindings;
  onShortcutBindingsChange?: (bindings: ShortcutBindings) => void;
}

type ViewFilter = "all" | "favorites" | "mine" | "recent";
type SortMode = "name" | "category" | "newest";
type ViewMode = "grid" | "list";
type CreateMode = "scratch" | "svg";

const BASE_CATEGORIES = ["Аппараты", "Насосы", "КИП", "Ёмкости", "Арматура"] as const;

const DIRECTION_LABELS: Record<ComponentPort["direction"], string> = {
  in: "Вход",
  out: "Выход",
  control: "КИП / упр.",
  neutral: "Универс.",
};

const PORT_KIND_LABELS: Record<ComponentPort["kind"], string> = {
  process: "Поток",
  instrument: "Сигнал",
};

const ORIGIN_LABELS: Record<ComponentDefinition["origin"], string> = {
  corporate: "Стандарт",
  library: "Библиотека",
  user: "Мой",
};

const ORIGIN_FULL_LABELS: Record<ComponentDefinition["origin"], string> = {
  corporate: "Корпоративный профиль",
  library: "Библиотека УГО",
  user: "Пользовательский",
};

const FAVORITES_KEY = "mnemoschemes.catalog.favorites";
const RECENTS_KEY = "mnemoschemes.catalog.recent";

function createStringListStore(storageKey: string) {
  let sessionValue = "[]";

  function readRaw(): string {
    try {
      return window.localStorage.getItem(storageKey) ?? sessionValue;
    } catch {
      return sessionValue;
    }
  }

  function parseIds(raw: string): string[] {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  }

  function writeIds(next: string[]) {
    sessionValue = JSON.stringify(next);
    try {
      window.localStorage.setItem(storageKey, sessionValue);
    } catch {
      // Keep values in memory for the current session if storage is unavailable.
    }
    window.dispatchEvent(new Event(storageKey));
  }

  function subscribe(notify: () => void) {
    window.addEventListener(storageKey, notify);
    window.addEventListener("storage", notify);
    return () => {
      window.removeEventListener(storageKey, notify);
      window.removeEventListener("storage", notify);
    };
  }

  return { readRaw, parseIds, writeIds, subscribe };
}

const favoritesStore = createStringListStore(FAVORITES_KEY);
const recentsStore = createStringListStore(RECENTS_KEY);

function toggleFavorite(id: string) {
  const current = favoritesStore.parseIds(favoritesStore.readRaw());
  const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
  favoritesStore.writeIds(next);
}

function recordRecent(id: string) {
  const current = recentsStore.parseIds(recentsStore.readRaw());
  const next = [id, ...current.filter((item) => item !== id)].slice(0, 20);
  recentsStore.writeIds(next);
}

function PanelIcon({ name }: { name: "search" | "star" | "folder" | "sun" | "moon" | "grid" | "list" | "plus" | "upload" | "lock" }) {
  const paths = {
    search: <><circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 4 4" /></>,
    star: <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z" />,
    folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />,
    sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>,
    moon: <path d="M20 15.6A8.8 8.8 0 0 1 8.4 4 8.4 8.4 0 1 0 20 15.6Z" />,
    grid: <><rect x="3.5" y="3.5" width="7" height="7" rx="1" /><rect x="13.5" y="3.5" width="7" height="7" rx="1" /><rect x="3.5" y="13.5" width="7" height="7" rx="1" /><rect x="13.5" y="13.5" width="7" height="7" rx="1" /></>,
    list: <><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    upload: <><path d="M12 15V4m0 0-4 4m4-4 4 4" /><path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></>,
    lock: <><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
  };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

type CatalogLoad =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: ComponentDefinition[] };

function normalizeSearch(value: string) {
  return value.toLocaleLowerCase("ru").replaceAll("ё", "е").trim();
}

function defaultPortsForSize(width: number, height: number): ComponentPort[] {
  return [
    { id: "in", name: "Вход", point: [0, Math.round((height / 2) * 10) / 10], direction: "in", kind: "process" },
    { id: "out", name: "Выход", point: [width, Math.round((height / 2) * 10) / 10], direction: "out", kind: "process" },
  ];
}

function validatePorts(ports: ComponentPort[], width: number, height: number): string | null {
  const seen = new Set<string>();
  for (const port of ports) {
    const id = port.id.trim();
    if (!id) return "У каждого порта должен быть идентификатор.";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return `Недопустимый ID порта «${id}» (разрешены латиница, цифры, _ и -).`;
    if (seen.has(id)) return `Дублирующийся ID порта «${id}».`;
    seen.add(id);
    if (!port.name.trim()) return `Укажите название порта «${id}».`;
    const [px, py] = port.point;
    if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || px > width || py < 0 || py > height) {
      return `Координаты порта «${id}» должны быть в пределах [0..${width}, 0..${height}].`;
    }
  }
  return null;
}

interface PortEditorProps {
  ports: ComponentPort[];
  width: number;
  height: number;
  onChange: (ports: ComponentPort[]) => void;
}

function PortTableEditor({ ports, width, height, onChange }: PortEditorProps) {
  function updatePort(index: number, patch: Partial<ComponentPort>) {
    onChange(ports.map((port, idx) => (idx === index ? { ...port, ...patch } : port)));
  }

  function addPort() {
    let idx = ports.length + 1;
    const ids = new Set(ports.map((p) => p.id));
    while (ids.has(`p${idx}`)) idx += 1;
    onChange([
      ...ports,
      {
        id: `p${idx}`,
        name: `Порт ${idx}`,
        point: [Math.round((width / 2) * 10) / 10, 0],
        direction: "neutral",
        kind: "process",
      },
    ]);
  }

  function removePort(index: number) {
    onChange(ports.filter((_, idx) => idx !== index));
  }

  return (
    <div className="catalog-ports-editor">
      <div className="catalog-ports-header">
        <span>Порты подключения ({ports.length})</span>
        <button type="button" className="button catalog-btn-sm" onClick={addPort}>
          + Порт
        </button>
      </div>
      {ports.length === 0 ? (
        <p className="catalog-ports-empty">Порты не заданы.</p>
      ) : (
        <div className="catalog-ports-list">
          {ports.map((port, index) => (
            <div key={index} className="catalog-port-row">
              <input
                type="text"
                value={port.id}
                onChange={(e) => updatePort(index, { id: e.target.value })}
                placeholder="id"
                aria-label={`ID порта ${index + 1}`}
                title="ID порта"
              />
              <input
                type="text"
                value={port.name}
                onChange={(e) => updatePort(index, { name: e.target.value })}
                placeholder="Название"
                aria-label={`Название порта ${index + 1}`}
                title="Название порта"
              />
              <input
                type="number"
                step="any"
                min={0}
                max={width}
                value={port.point[0]}
                onChange={(e) => updatePort(index, { point: [Number(e.target.value) || 0, port.point[1]] })}
                aria-label={`X порта ${index + 1}`}
                title="Координата X"
              />
              <input
                type="number"
                step="any"
                min={0}
                max={height}
                value={port.point[1]}
                onChange={(e) => updatePort(index, { point: [port.point[0], Number(e.target.value) || 0] })}
                aria-label={`Y порта ${index + 1}`}
                title="Координата Y"
              />
              <select
                value={port.direction}
                onChange={(e) => updatePort(index, { direction: e.target.value as ComponentPort["direction"] })}
                aria-label={`Направление порта ${index + 1}`}
              >
                <option value="in">Вход</option>
                <option value="out">Выход</option>
                <option value="control">КИП</option>
                <option value="neutral">Универс.</option>
              </select>
              <select
                value={port.kind}
                onChange={(e) => updatePort(index, { kind: e.target.value as ComponentPort["kind"] })}
                aria-label={`Тип порта ${index + 1}`}
              >
                <option value="process">Поток</option>
                <option value="instrument">Сигнал</option>
              </select>
              <button
                type="button"
                className="button-icon catalog-port-remove"
                aria-label={`Удалить порт ${port.name || port.id}`}
                onClick={() => removePort(index)}
                title="Удалить порт"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface ComponentDraft {
  name: string;
  type_label: string;
  category: string;
  description: string;
  version: string;
  author: string;
  base_kind: SymbolKind;
  element: ComponentDefinition["element"];
  width: number;
  height: number;
  fill: string;
  svg_markup: string;
  svg_import: string;
  ports: ComponentPort[];
  rules_note: string;
}

function emptyDraft(mode: CreateMode): ComponentDraft {
  return {
    name: "",
    type_label: "Пользовательский элемент",
    category: "Аппараты",
    description: "",
    version: "1.0",
    author: "Пользователь",
    base_kind: "vessel",
    element: mode === "svg" ? "custom" : "rect",
    width: 96,
    height: 80,
    fill: "#e3eaf0",
    svg_markup: "",
    svg_import: "",
    ports: defaultPortsForSize(96, 80),
    rules_note: "",
  };
}

function draftFromComponent(component: ComponentDefinition): ComponentDraft {
  return {
    name: component.name,
    type_label: component.type_label,
    category: component.category,
    description: component.description,
    version: component.version,
    author: component.author,
    base_kind: component.base_kind,
    element: component.element,
    width: component.bounds[2],
    height: component.bounds[3],
    fill: component.fill,
    svg_markup: component.svg_markup ?? "",
    svg_import: "",
    ports: component.ports.map((p) => ({ ...p, point: [...p.point] as [number, number] })),
    rules_note: component.rules_note,
  };
}

interface CreateComponentModalProps {
  mode: CreateMode;
  categories: string[];
  initialDraft: ComponentDraft;
  onModeChange: (mode: CreateMode) => void;
  onClose: () => void;
  onCreated: (created: ComponentDefinition) => void;
}

function CreateComponentModal({
  mode,
  categories,
  initialDraft,
  onModeChange,
  onClose,
  onCreated,
}: CreateComponentModalProps) {
  const [draft, setDraft] = useState<ComponentDraft>(initialDraft);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(initialDraft);
    setError(null);
  }, [initialDraft]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function handleSvgFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const baseName = file.name.replace(/\.svg$/i, "").trim();
      setDraft((prev) => ({
        ...prev,
        svg_import: text,
        element: "custom",
        name: prev.name.trim() ? prev.name : baseName.slice(0, 64),
      }));
      setError(null);
    } catch {
      setError("Не удалось прочитать SVG-файл.");
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const name = draft.name.trim();
    if (!name) {
      setError("Укажите название компонента.");
      return;
    }
    const width = Number(draft.width);
    const height = Number(draft.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      setError("Ширина и высота должны быть положительными числами.");
      return;
    }
    if (mode === "svg" && !draft.svg_import.trim()) {
      setError("Загрузите SVG-файл или вставьте SVG-разметку.");
      return;
    }
    const portError = validatePorts(draft.ports, width, height);
    if (portError) {
      setError(portError);
      return;
    }

    setSubmitting(true);
    setError(null);
    const payload: ComponentCreateInput = {
      name,
      type_label: draft.type_label.trim() || "Пользовательский элемент",
      category: draft.category.trim() || "Аппараты",
      description: draft.description.trim(),
      version: draft.version.trim() || "1.0",
      author: draft.author.trim() || "Пользователь",
      base_kind: draft.base_kind,
      element: mode === "svg" ? "custom" : draft.element,
      bounds: [0, 0, width, height],
      fill: /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(draft.fill.trim()) ? draft.fill.trim() : "#e3eaf0",
      ports: draft.ports.map((p) => ({
        ...p,
        id: p.id.trim(),
        name: p.name.trim(),
      })),
      rules_note: draft.rules_note.trim(),
      ...(mode === "svg"
        ? { svg_import: draft.svg_import }
        : draft.svg_markup.trim()
          ? { svg_markup: draft.svg_markup.trim() }
          : {}),
    };

    try {
      const created = await api.createComponent(payload);
      onCreated(created);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Не удалось создать компонент.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="catalog-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        className="catalog-modal"
        role="dialog"
        aria-modal="true"
        aria-label={mode === "svg" ? "Импорт SVG-компонента" : "Создать компонент УГО"}
      >
        <header className="catalog-modal-header">
          <h2>{mode === "svg" ? "Импорт SVG-компонента" : "Создать компонент УГО"}</h2>
          <div className="catalog-modal-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "scratch"}
              className={mode === "scratch" ? "is-active" : ""}
              onClick={() => onModeChange("scratch")}
            >
              С нуля
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "svg"}
              className={mode === "svg" ? "is-active" : ""}
              onClick={() => onModeChange("svg")}
            >
              Импорт SVG
            </button>
          </div>
          <button type="button" className="button-icon" aria-label="Закрыть окно" onClick={onClose}>
            ×
          </button>
        </header>

        <form className="catalog-modal-form" onSubmit={handleSubmit}>
          <div className="catalog-modal-grid">
            <div className="catalog-modal-fields">
              <label className="catalog-field">
                <span>Название *</span>
                <input
                  type="text"
                  required
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder="Например: Теплообменник кожухотрубный"
                />
              </label>

              <div className="catalog-field-row">
                <label className="catalog-field">
                  <span>Тип / обозначение</span>
                  <input
                    type="text"
                    value={draft.type_label}
                    onChange={(e) => setDraft({ ...draft, type_label: e.target.value })}
                  />
                </label>
                <label className="catalog-field">
                  <span>Категория</span>
                  <input
                    type="text"
                    list="catalog-category-suggestions"
                    value={draft.category}
                    onChange={(e) => setDraft({ ...draft, category: e.target.value })}
                  />
                  <datalist id="catalog-category-suggestions">
                    {categories.map((cat) => (
                      <option key={cat} value={cat} />
                    ))}
                  </datalist>
                </label>
              </div>

              <div className="catalog-field-row">
                <label className="catalog-field">
                  <span>Базовый класс УГО</span>
                  <select
                    value={draft.base_kind}
                    onChange={(e) => {
                      const nextKind = e.target.value as SymbolKind;
                      const [sw, sh] = symbols[nextKind].size;
                      setDraft((prev) => ({
                        ...prev,
                        base_kind: nextKind,
                        fill: symbols[nextKind].fill,
                        width: prev.svg_import || prev.svg_markup ? prev.width : sw,
                        height: prev.svg_import || prev.svg_markup ? prev.height : sh,
                      }));
                    }}
                  >
                    <option value="vessel">Ёмкость / аппарат</option>
                    <option value="column">Колонна</option>
                    <option value="pump">Насос / агрегат</option>
                    <option value="level_indicator">Датчик уровня (КИП)</option>
                    <option value="pressure_indicator">Датчик давления (КИП)</option>
                  </select>
                </label>

                <label className="catalog-field">
                  <span>Форма</span>
                  <select
                    value={mode === "svg" ? "custom" : draft.element}
                    disabled={mode === "svg"}
                    onChange={(e) => setDraft({ ...draft, element: e.target.value as ComponentDefinition["element"] })}
                  >
                    <option value="rect">Прямоугольная</option>
                    <option value="circle">Круглая</option>
                    <option value="custom">Свободная (SVG)</option>
                  </select>
                </label>
              </div>

              <div className="catalog-field-row catalog-field-row--3">
                <label className="catalog-field">
                  <span>Ширина</span>
                  <input
                    type="number"
                    min={10}
                    max={800}
                    value={draft.width}
                    onChange={(e) => setDraft({ ...draft, width: Number(e.target.value) || 80 })}
                  />
                </label>
                <label className="catalog-field">
                  <span>Высота</span>
                  <input
                    type="number"
                    min={10}
                    max={800}
                    value={draft.height}
                    onChange={(e) => setDraft({ ...draft, height: Number(e.target.value) || 60 })}
                  />
                </label>
                <label className="catalog-field">
                  <span>Заливка</span>
                  <div className="catalog-color-input">
                    <input
                      type="color"
                      value={/^#[0-9a-fA-F]{6}$/.test(draft.fill) ? draft.fill : "#e3eaf0"}
                      onChange={(e) => setDraft({ ...draft, fill: e.target.value })}
                      aria-label="Цвет заливки"
                    />
                    <input
                      type="text"
                      value={draft.fill}
                      onChange={(e) => setDraft({ ...draft, fill: e.target.value })}
                      aria-label="HEX-цвет заливки"
                    />
                  </div>
                </label>
              </div>

              {mode === "svg" && (
                <div className="catalog-svg-import-box">
                  <label className="button catalog-file-btn">
                    <PanelIcon name="upload" />
                    <span>Выбрать SVG-файл</span>
                    <input type="file" accept=".svg,image/svg+xml" onChange={handleSvgFile} hidden />
                  </label>
                  <label className="catalog-field">
                    <span>Или вставьте SVG-код</span>
                    <textarea
                      rows={4}
                      value={draft.svg_import}
                      onChange={(e) => setDraft({ ...draft, svg_import: e.target.value })}
                      placeholder='<svg viewBox="0 0 96 80">...</svg>'
                    />
                  </label>
                </div>
              )}

              <label className="catalog-field">
                <span>Описание</span>
                <textarea
                  rows={2}
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  placeholder="Назначение элемента на мнемосхеме"
                />
              </label>

              <PortTableEditor
                ports={draft.ports}
                width={draft.width}
                height={draft.height}
                onChange={(ports) => setDraft({ ...draft, ports })}
              />
            </div>

            <aside className="catalog-modal-preview">
              <span>Предпросмотр</span>
              <div className="catalog-detail-figure">
                <SymbolPreviewSvg
                  kind={draft.base_kind}
                  bounds={[0, 0, draft.width, draft.height]}
                  fill={draft.fill}
                  svgMarkup={draft.svg_markup || null}
                />
              </div>
              <p className="catalog-preview-note">
                {mode === "svg"
                  ? "После сохранения сервер очистит SVG от небезопасных тегов и нормализует его в область 96×80."
                  : "Порты сохраняются в координатах [0..ширина, 0..высота] и масштабируются при изменении размера узла."}
              </p>
              <button
                type="button"
                className="button catalog-btn-sm"
                onClick={() => setDraft({ ...draft, ports: defaultPortsForSize(draft.width, draft.height) })}
              >
                Сбросить порты (вход/выход)
              </button>
            </aside>
          </div>

          {error && (
            <p className="catalog-error-banner" role="alert">
              {error}
            </p>
          )}

          <footer className="catalog-modal-footer">
            <button type="button" className="button" onClick={onClose} disabled={submitting}>
              Отмена
            </button>
            <button type="submit" className="button button-primary" disabled={submitting}>
              {submitting ? "Сохраняем…" : "Создать компонент"}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}

interface ComponentInspectorProps {
  component: ComponentDefinition;
  categories: string[];
  canInsert: boolean;
  onInsert: (component: ComponentDefinition) => void;
  onCloned: (created: ComponentDefinition) => void;
  onUpdated: (updated: ComponentDefinition) => void;
  onDeleted: (deletedId: string) => void;
}

function ComponentInspector({
  component,
  categories,
  canInsert,
  onInsert,
  onCloned,
  onUpdated,
  onDeleted,
}: ComponentInspectorProps) {
  const [editDraft, setEditDraft] = useState<ComponentDraft>(() => draftFromComponent(component));
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setEditDraft(draftFromComponent(component));
    setConfirmDelete(false);
    setStatusMessage(null);
    setErrorMessage(null);
  }, [component]);

  async function handleClone() {
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const cloned = await api.cloneComponent(component.id);
      onCloned(cloned);
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : "Не удалось создать копию.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    const name = editDraft.name.trim();
    if (!name) {
      setErrorMessage("Укажите название компонента.");
      return;
    }
    const width = Number(editDraft.width);
    const height = Number(editDraft.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      setErrorMessage("Ширина и высота должны быть положительными.");
      return;
    }
    const portError = validatePorts(editDraft.ports, width, height);
    if (portError) {
      setErrorMessage(portError);
      return;
    }

    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    const body: ComponentUpdateInput = {
      name,
      type_label: editDraft.type_label.trim() || component.type_label,
      category: editDraft.category.trim() || component.category,
      description: editDraft.description.trim(),
      version: editDraft.version.trim() || "1.0",
      author: editDraft.author.trim() || "Пользователь",
      bounds: [0, 0, width, height],
      fill: /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(editDraft.fill.trim()) ? editDraft.fill.trim() : component.fill,
      ports: editDraft.ports.map((p) => ({
        ...p,
        id: p.id.trim(),
        name: p.name.trim(),
      })),
    };

    try {
      const updated = await api.updateComponent(component.id, body);
      onUpdated(updated);
      setStatusMessage("Изменения сохранены.");
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : "Не удалось сохранить изменения.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    setBusy(true);
    setErrorMessage(null);
    try {
      await api.deleteComponent(component.id);
      onDeleted(component.id);
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : "Не удалось удалить компонент.");
      setBusy(false);
    }
  }

  return (
    <section className="catalog-details" aria-label="Карточка обозначения">
      <div className="catalog-detail-figure">
        <SymbolPreviewSvg
          kind={component.base_kind}
          bounds={component.readonly ? component.bounds : [0, 0, editDraft.width, editDraft.height]}
          fill={component.readonly ? component.fill : editDraft.fill}
          svgMarkup={component.svg_markup}
        />
      </div>

      <div className="catalog-detail-head">
        <h2>{component.name}</h2>
        <span className={`catalog-origin-badge is-${component.origin}`}>
          {component.readonly && <PanelIcon name="lock" />}
          {ORIGIN_LABELS[component.origin]}
        </span>
      </div>
      <p className="catalog-code">{component.ugo_id}</p>

      {component.readonly ? (
        <>
          <dl className="panel-facts">
            <div><dt>Тип</dt><dd>{component.type_label}</dd></div>
            <div><dt>Категория</dt><dd>{component.category}</dd></div>
            <div><dt>Источник</dt><dd>{ORIGIN_FULL_LABELS[component.origin]} · {component.author}</dd></div>
            <div><dt>Версия</dt><dd>{component.version}</dd></div>
            <div><dt>Габариты</dt><dd>{component.bounds[2]} × {component.bounds[3]}</dd></div>
            {component.description && <div><dt>Описание</dt><dd>{component.description}</dd></div>}
            {component.rules_note && <div><dt>Правила аудита</dt><dd>{component.rules_note}</dd></div>}
          </dl>

          <div className="catalog-ports-readonly">
            <h3>Порты ({component.ports.length})</h3>
            <table>
              <thead>
                <tr>
                  <th>Порт</th>
                  <th>Коорд.</th>
                  <th>Тип</th>
                </tr>
              </thead>
              <tbody>
                {component.ports.map((port) => (
                  <tr key={port.id}>
                    <td>
                      <strong>{port.name}</strong>
                      <small>{port.id}</small>
                    </td>
                    <td>{Math.round(port.point[0])}, {Math.round(port.point[1])}</td>
                    <td>{DIRECTION_LABELS[port.direction]} · {PORT_KIND_LABELS[port.kind]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {errorMessage && <p className="catalog-error-banner" role="alert">{errorMessage}</p>}

          <div className="catalog-detail-actions">
            {canInsert && (
              <button className="button button-primary" type="button" onClick={() => onInsert(component)}>
                Вставить на лист
              </button>
            )}
            <button className="button" type="button" disabled={busy} onClick={handleClone}>
              Создать копию
            </button>
          </div>
        </>
      ) : (
        <form className="catalog-inspector-form" onSubmit={handleSave}>
          <label className="catalog-field">
            <span>Название</span>
            <input
              type="text"
              value={editDraft.name}
              onChange={(e) => setEditDraft({ ...editDraft, name: e.target.value })}
            />
          </label>
          <div className="catalog-field-row">
            <label className="catalog-field">
              <span>Тип</span>
              <input
                type="text"
                value={editDraft.type_label}
                onChange={(e) => setEditDraft({ ...editDraft, type_label: e.target.value })}
              />
            </label>
            <label className="catalog-field">
              <span>Категория</span>
              <input
                type="text"
                list="catalog-inspector-categories"
                value={editDraft.category}
                onChange={(e) => setEditDraft({ ...editDraft, category: e.target.value })}
              />
              <datalist id="catalog-inspector-categories">
                {categories.map((cat) => (
                  <option key={cat} value={cat} />
                ))}
              </datalist>
            </label>
          </div>
          <div className="catalog-field-row">
            <label className="catalog-field">
              <span>Версия</span>
              <input
                type="text"
                value={editDraft.version}
                onChange={(e) => setEditDraft({ ...editDraft, version: e.target.value })}
              />
            </label>
            <label className="catalog-field">
              <span>Автор</span>
              <input
                type="text"
                value={editDraft.author}
                onChange={(e) => setEditDraft({ ...editDraft, author: e.target.value })}
              />
            </label>
          </div>
          <div className="catalog-field-row catalog-field-row--3">
            <label className="catalog-field">
              <span>Ширина</span>
              <input
                type="number"
                min={10}
                max={800}
                value={editDraft.width}
                onChange={(e) => setEditDraft({ ...editDraft, width: Number(e.target.value) || 80 })}
              />
            </label>
            <label className="catalog-field">
              <span>Высота</span>
              <input
                type="number"
                min={10}
                max={800}
                value={editDraft.height}
                onChange={(e) => setEditDraft({ ...editDraft, height: Number(e.target.value) || 60 })}
              />
            </label>
            <label className="catalog-field">
              <span>Заливка</span>
              <input
                type="color"
                value={/^#[0-9a-fA-F]{6}$/.test(editDraft.fill) ? editDraft.fill : "#e3eaf0"}
                onChange={(e) => setEditDraft({ ...editDraft, fill: e.target.value })}
                aria-label="Цвет заливки"
              />
            </label>
          </div>
          <label className="catalog-field">
            <span>Описание</span>
            <textarea
              rows={2}
              value={editDraft.description}
              onChange={(e) => setEditDraft({ ...editDraft, description: e.target.value })}
            />
          </label>

          <PortTableEditor
            ports={editDraft.ports}
            width={editDraft.width}
            height={editDraft.height}
            onChange={(ports) => setEditDraft({ ...editDraft, ports })}
          />

          {statusMessage && <p className="catalog-status-banner" role="status">{statusMessage}</p>}
          {errorMessage && <p className="catalog-error-banner" role="alert">{errorMessage}</p>}

          <div className="catalog-detail-actions">
            {canInsert && (
              <button className="button button-primary" type="button" onClick={() => onInsert(component)}>
                Вставить на лист
              </button>
            )}
            <button className="button" type="submit" disabled={busy}>
              {busy ? "Сохраняем…" : "Сохранить"}
            </button>
            <button className="button" type="button" disabled={busy} onClick={handleClone}>
              Копия
            </button>
            {!confirmDelete ? (
              <button className="button catalog-btn-danger" type="button" disabled={busy} onClick={() => setConfirmDelete(true)}>
                Удалить
              </button>
            ) : (
              <div className="catalog-delete-confirm">
                <button className="button catalog-btn-danger" type="button" disabled={busy} onClick={handleDelete}>
                  Подтвердить
                </button>
                <button type="button" className="button" disabled={busy} onClick={() => setConfirmDelete(false)}>
                  Отмена
                </button>
              </div>
            )}
          </div>
        </form>
      )}
    </section>
  );
}

export function CatalogPanel({
  compact = false,
  onInsert,
  onInsertComponent,
  onOpenFullCatalog,
  selectionComponentDraft,
}: CatalogPanelProps) {
  const [load, setLoad] = useState<CatalogLoad>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [viewFilter, setViewFilter] = useState<ViewFilter>("all");
  const [sortBy, setSortBy] = useState<SortMode>("name");
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [selectedId, setSelectedId] = useState<string>();
  const [modalState, setModalState] = useState<{ mode: CreateMode; draft: ComponentDraft } | null>(null);

  const favorites = favoritesStore.parseIds(
    useSyncExternalStore(favoritesStore.subscribe, favoritesStore.readRaw),
  );
  const recents = recentsStore.parseIds(
    useSyncExternalStore(recentsStore.subscribe, recentsStore.readRaw),
  );

  useEffect(() => {
    const controller = new AbortController();
    api.components(controller.signal).then(
      (items) => setLoad({ status: "ready", items }),
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setLoad({ status: "error", message: error instanceof Error ? error.message : "Не удалось загрузить каталог." });
        }
      },
    );
    return () => controller.abort();
  }, [attempt]);

  useEffect(() => {
    if (!selectionComponentDraft) return;
    setModalState({
      mode: "scratch",
      draft: draftFromComponent(selectionComponentDraft),
    });
  }, [selectionComponentDraft]);

  const items = load.status === "ready" ? load.items : [];
  const canInsert = Boolean(onInsert || onInsertComponent);

  const allCategories = useMemo(() => {
    const extra = new Set<string>();
    for (const item of items) {
      if (!BASE_CATEGORIES.includes(item.category as (typeof BASE_CATEGORIES)[number])) {
        extra.add(item.category);
      }
    }
    return [...BASE_CATEGORIES, ...[...extra].sort((a, b) => a.localeCompare(b, "ru"))];
  }, [items]);

  const scoped = useMemo(() => {
    return items.filter((item) => {
      if (viewFilter === "favorites") return favorites.includes(item.id) || favorites.includes(item.ugo_id);
      if (viewFilter === "mine") return item.origin === "user";
      if (viewFilter === "recent") return recents.includes(item.id) || recents.includes(item.ugo_id);
      return true;
    });
  }, [items, viewFilter, favorites, recents]);

  const visible = useMemo(() => {
    const search = normalizeSearch(query);
    const filtered = scoped.filter((item) => {
      if (category !== "all" && item.category !== category) return false;
      if (!search) return true;
      const haystack = normalizeSearch(
        `${item.name} ${item.ugo_id} ${item.type_label} ${item.category} ${item.description} ${item.author} ${item.bounds.slice(2).join(" ")} ${item.ports.map((p) => `${p.name} ${p.id}`).join(" ")}`,
      );
      return haystack.includes(search);
    });

    if (viewFilter === "recent") {
      const order = new Map<string, number>();
      recents.forEach((id, idx) => order.set(id, idx));
      return [...filtered].sort((a, b) => {
        const ia = order.get(a.id) ?? order.get(a.ugo_id) ?? Number.MAX_SAFE_INTEGER;
        const ib = order.get(b.id) ?? order.get(b.ugo_id) ?? Number.MAX_SAFE_INTEGER;
        return ia - ib;
      });
    }

    return [...filtered].sort((a, b) => {
      if (sortBy === "category") {
        return a.category.localeCompare(b.category, "ru") || a.name.localeCompare(b.name, "ru");
      }
      if (sortBy === "newest") {
        return b.updated_at.localeCompare(a.updated_at) || b.created_at.localeCompare(a.created_at);
      }
      return a.name.localeCompare(b.name, "ru");
    });
  }, [scoped, category, query, viewFilter, recents, sortBy]);

  const selected = visible.find((item) => item.id === selectedId) ?? visible[0];

  function handleInsert(component: ComponentDefinition) {
    recordRecent(component.id);
    if (onInsertComponent) {
      onInsertComponent(component);
    } else if (onInsert) {
      onInsert(component.base_kind);
    }
  }

  function handleCreated(created: ComponentDefinition) {
    setLoad((prev) => (prev.status === "ready" ? { status: "ready", items: [...prev.items, created] } : prev));
    setCategory("all");
    setViewFilter("all");
    setSelectedId(created.id);
    setModalState(null);
  }

  function handleUpdated(updated: ComponentDefinition) {
    setLoad((prev) =>
      prev.status === "ready"
        ? { status: "ready", items: prev.items.map((item) => (item.id === updated.id ? updated : item)) }
        : prev,
    );
  }

  function handleDeleted(deletedId: string) {
    setLoad((prev) =>
      prev.status === "ready"
        ? { status: "ready", items: prev.items.filter((item) => item.id !== deletedId) }
        : prev,
    );
    if (selectedId === deletedId) setSelectedId(undefined);
  }

  function openCreateModal(mode: CreateMode) {
    setModalState({ mode, draft: emptyDraft(mode) });
  }

  const filterPills: { id: ViewFilter; label: string }[] = compact
    ? [
        { id: "all", label: "Все" },
        { id: "favorites", label: "Избранное" },
        { id: "recent", label: "Недавние" },
      ]
    : [
        { id: "all", label: "Все" },
        { id: "favorites", label: "Избранное" },
        { id: "mine", label: "Мои компоненты" },
        { id: "recent", label: "Недавние" },
      ];

  const emptyMessage =
    viewFilter === "favorites" && scoped.length === 0
      ? "Избранных обозначений пока нет."
      : viewFilter === "mine" && scoped.length === 0
        ? "Пользовательских компонентов пока нет. Нажмите «+ Создать компонент»."
        : viewFilter === "recent" && scoped.length === 0
          ? "Недавно использованных компонентов пока нет."
          : "Обозначения не найдены.";

  return (
    <section
      className={compact ? "catalog-panel catalog-panel--compact" : "workspace-page catalog-panel"}
      aria-label="Библиотека УГО"
    >
      {!compact && (
        <header className="panel-page-heading catalog-page-heading">
          <div>
            <h1>Библиотека УГО</h1>
            <p>Корпоративные стандарты, отраслевая библиотека и пользовательские компоненты</p>
          </div>
          <div className="catalog-heading-actions">
            <button type="button" className="button button-primary" onClick={() => openCreateModal("scratch")}>
              <PanelIcon name="plus" />
              Создать компонент
            </button>
            <button type="button" className="button" onClick={() => openCreateModal("svg")}>
              <PanelIcon name="upload" />
              Импорт SVG
            </button>
          </div>
        </header>
      )}

      <div className="catalog-toolbar">
        <div className="catalog-pills" role="group" aria-label="Фильтр библиотеки">
          {filterPills.map((pill) => (
            <button
              key={pill.id}
              type="button"
              className="catalog-filter"
              aria-pressed={viewFilter === pill.id}
              onClick={() => setViewFilter(pill.id)}
            >
              {pill.id === "favorites" && <PanelIcon name="star" />}
              {pill.label}
            </button>
          ))}
        </div>

        <label className="catalog-search">
          <PanelIcon name="search" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Найти по названию или коду"
            aria-label="Поиск по библиотеке УГО"
          />
        </label>

        {!compact && (
          <div className="catalog-toolbar-right">
            <select
              className="catalog-sort"
              aria-label="Сортировка"
              value={sortBy}
              onChange={(event) => setSortBy(event.target.value as SortMode)}
            >
              <option value="name">По названию</option>
              <option value="category">По категории</option>
              <option value="newest">Сначала новые</option>
            </select>
            <div className="catalog-view-toggle" role="group" aria-label="Вид списка">
              <button
                type="button"
                aria-label="Плитка"
                aria-pressed={viewMode === "grid"}
                onClick={() => setViewMode("grid")}
              >
                <PanelIcon name="grid" />
              </button>
              <button
                type="button"
                aria-label="Список"
                aria-pressed={viewMode === "list"}
                onClick={() => setViewMode("list")}
              >
                <PanelIcon name="list" />
              </button>
            </div>
          </div>
        )}
      </div>

      {load.status === "loading" && <p className="panel-empty" role="status">Загружаем библиотеку…</p>}
      {load.status === "error" && (
        <div className="panel-empty">
          <p role="alert">{load.message}</p>
          <button
            className="button"
            type="button"
            onClick={() => {
              setLoad({ status: "loading" });
              setAttempt((current) => current + 1);
            }}
          >
            Повторить загрузку
          </button>
        </div>
      )}

      {load.status === "ready" && (
        <div className="catalog-body">
          <aside className="catalog-categories" aria-label="Категории обозначений">
            <h2>Категории</h2>
            <button type="button" aria-pressed={category === "all"} onClick={() => setCategory("all")}>
              <PanelIcon name="folder" />
              <span>Все категории</span>
              <small>{scoped.length}</small>
            </button>
            {allCategories.map((cat) => (
              <button type="button" key={cat} aria-pressed={category === cat} onClick={() => setCategory(cat)}>
                <PanelIcon name="folder" />
                <span>{cat}</span>
                <small>{scoped.filter((item) => item.category === cat).length}</small>
              </button>
            ))}
          </aside>

          <div className="catalog-results">
            {visible.length === 0 ? (
              <p className="panel-empty" role="status">{emptyMessage}</p>
            ) : !compact && viewMode === "list" ? (
              <ul className="catalog-list" aria-label="Обозначения">
                {visible.map((item) => {
                  const isFav = favorites.includes(item.id) || favorites.includes(item.ugo_id);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className="catalog-list-item"
                        aria-label={item.name}
                        aria-pressed={item.id === selected?.id}
                        draggable={canInsert}
                        onDragStart={(event) => {
                          if (!canInsert) return;
                          recordRecent(item.id);
                          event.dataTransfer.setData(UGO_DRAG_TYPE, item.base_kind);
                          event.dataTransfer.setData(COMPONENT_DRAG_TYPE, JSON.stringify(item));
                          event.dataTransfer.effectAllowed = "copy";
                        }}
                        onClick={() => setSelectedId(item.id)}
                      >
                        <span className="catalog-list-figure" aria-hidden="true">
                          <SymbolPreviewSvg
                            kind={item.base_kind}
                            bounds={item.bounds}
                            fill={item.fill}
                            svgMarkup={item.svg_markup}
                          />
                        </span>
                        <span className="catalog-list-meta" aria-hidden="true">
                          <strong>{item.name}</strong>
                          <small>{item.type_label} · {item.category}</small>
                        </span>
                        <span className={`catalog-origin-badge is-${item.origin}`} aria-hidden="true">
                          {ORIGIN_LABELS[item.origin]}
                        </span>
                        <small className="catalog-list-ports" aria-hidden="true">{item.ports.length} порт.</small>
                      </button>
                      <button
                        type="button"
                        className="catalog-star"
                        aria-pressed={isFav}
                        aria-label={`Избранное: ${item.name}`}
                        onClick={() => toggleFavorite(item.id)}
                      >
                        <PanelIcon name="star" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul className="catalog-grid" aria-label="Обозначения">
                {visible.map((item) => {
                  const isFav = favorites.includes(item.id) || favorites.includes(item.ugo_id);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className="catalog-item"
                        aria-label={item.name}
                        aria-pressed={item.id === selected?.id}
                        draggable={canInsert}
                        onDragStart={(event) => {
                          if (!canInsert) return;
                          recordRecent(item.id);
                          event.dataTransfer.setData(UGO_DRAG_TYPE, item.base_kind);
                          event.dataTransfer.setData(COMPONENT_DRAG_TYPE, JSON.stringify(item));
                          event.dataTransfer.effectAllowed = "copy";
                        }}
                        onClick={() => setSelectedId(item.id)}
                      >
                        <span className="catalog-item-figure" aria-hidden="true">
                          <SymbolPreviewSvg
                            kind={item.base_kind}
                            bounds={item.bounds}
                            fill={item.fill}
                            svgMarkup={item.svg_markup}
                          />
                        </span>
                        <span>{item.name}</span>
                        {!compact && (
                          <span className={`catalog-origin-badge is-${item.origin}`} aria-hidden="true">
                            {ORIGIN_LABELS[item.origin]}
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="catalog-star"
                        aria-pressed={isFav}
                        aria-label={`Избранное: ${item.name}`}
                        onClick={() => toggleFavorite(item.id)}
                      >
                        <PanelIcon name="star" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {!compact && selected && (
            <ComponentInspector
              component={selected}
              categories={allCategories}
              canInsert={canInsert}
              onInsert={handleInsert}
              onCloned={handleCreated}
              onUpdated={handleUpdated}
              onDeleted={handleDeleted}
            />
          )}

          {compact && (
            <section className="catalog-details catalog-details--compact" aria-label="Карточка обозначения">
              {selected && (
                <>
                  <div className="catalog-detail-head">
                    <h2>{selected.name}</h2>
                    <span className={`catalog-origin-badge is-${selected.origin}`}>
                      {ORIGIN_LABELS[selected.origin]}
                    </span>
                  </div>
                  <p className="catalog-code">{selected.ugo_id}</p>
                  <dl className="panel-facts">
                    <div>
                      <dt>Точки подключения</dt>
                      <dd>{selected.ports.map((p) => p.name).join(", ") || "—"}</dd>
                    </div>
                    <div>
                      <dt>Категория</dt>
                      <dd>{selected.category}</dd>
                    </div>
                  </dl>
                </>
              )}
              <div className="catalog-compact-actions">
                <button type="button" className="button" onClick={() => openCreateModal("scratch")}>
                  + Создать компонент
                </button>
                {onOpenFullCatalog && (
                  <button type="button" className="button" onClick={onOpenFullCatalog}>
                    Полный каталог
                  </button>
                )}
                {canInsert && selected && (
                  <button className="button button-primary" type="button" onClick={() => handleInsert(selected)}>
                    Вставить на лист
                  </button>
                )}
              </div>
            </section>
          )}
        </div>
      )}

      {modalState && (
        <CreateComponentModal
          mode={modalState.mode}
          categories={allCategories}
          initialDraft={modalState.draft}
          onModeChange={(mode) => setModalState((prev) => (prev ? { ...prev, mode } : null))}
          onClose={() => setModalState(null)}
          onCreated={handleCreated}
        />
      )}
    </section>
  );
}

export function SettingsPanel({
  settings,
  theme,
  onThemeChange,
  preferences,
  onPreferencesChange,
  onResetWorkspace,
  shortcutBindings,
  onShortcutBindingsChange,
}: SettingsPanelProps) {
  return (
    <section className="workspace-page settings-panel" aria-label="Настройки">
      <header className="panel-page-heading"><h1>Настройки</h1></header>
      <div className="settings-sections">
        <section className="settings-section">
          <h2>Оформление</h2>
          <div className="settings-row">
            <span>Тема интерфейса</span>
            <div className="theme-options" role="group" aria-label="Тема интерфейса">
              <button type="button" aria-pressed={theme === "light"} onClick={() => onThemeChange("light")}>
                <PanelIcon name="sun" /> Светлая
              </button>
              <button type="button" aria-pressed={theme === "dark"} onClick={() => onThemeChange("dark")}>
                <PanelIcon name="moon" /> Тёмная
              </button>
              <button type="button" aria-pressed={theme === "system"} onClick={() => onThemeChange("system")}>Системная</button>
            </div>
          </div>
        </section>
        <section className="settings-section">
          <h2>Холст</h2>
          {([
            ["showGrid", "Показывать сетку"],
            ["showMinimap", "Показывать мини-карту"],
            ["snapToGrid", "Привязка к сетке"],
          ] as const).map(([key, label]) => (
            <label key={key} className="settings-row">
              <span>{label}</span>
              <input
                type="checkbox"
                checked={preferences[key]}
                onChange={(event) => onPreferencesChange({ ...preferences, [key]: event.target.checked })}
              />
            </label>
          ))}
        </section>
        <ShortcutSettings bindings={shortcutBindings} onChange={onShortcutBindingsChange} />
        <section className="settings-section">
          <h2>Рабочее пространство</h2>
          <div className="settings-row">
            <span>Расположение и размеры панелей</span>
            <button type="button" className="button" onClick={onResetWorkspace}>Сбросить</button>
          </div>
        </section>
        <section className="settings-section">
          <h2>Хранилище и версии</h2>
          <div className="settings-row"><span>Хранение проекта</span><span>Локальный сервер · SQLite и файлы</span></div>
          <div className="settings-row"><span>Сохранение схемы</span><span>По команде инженера, с новой версией</span></div>
        </section>
        <section className="settings-section">
          <h2>ИИ и модели</h2>
          {settings ? (
            <dl className="settings-facts">
              <div className="settings-row"><dt>Режим обработки</dt><dd>{settings.cloud_mode ? "Облачный" : "Локальный"}</dd></div>
              <div className="settings-row">
                <dt>Провайдер</dt><dd>{({ demo_parser: "Учебный парсер", yandex: "Yandex Cloud", polza: "Polza.ai" })[settings.model_provider]}</dd>
              </div>
              {settings.model_name && <div className="settings-row"><dt>Модель</dt><dd>{settings.model_name}</dd></div>}
              <div className="settings-row">
                <dt>Статус</dt><dd>{settings.model_available ? "Доступен" : "Недоступен"}</dd>
              </div>
            </dl>
          ) : (
            <p className="settings-placeholder">Параметры сервера пока недоступны.</p>
          )}
        </section>
        <section className="settings-section">
          <h2>Исходные файлы</h2>
          {settings ? (
            <dl className="settings-facts">
              <div className="settings-row">
                <dt>Разрешённые материалы</dt>
                <dd>{settings.synthetic_only ? "Только синтетические материалы" : "Синтетические материалы и исходные PNG"}</dd>
              </div>
            </dl>
          ) : (
            <p className="settings-placeholder">Политика загрузки пока недоступна.</p>
          )}
        </section>
      </div>
    </section>
  );
}
