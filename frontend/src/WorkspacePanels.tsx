import { useEffect, useState, useSyncExternalStore } from "react";
import { api, type CatalogEntry, type RuntimeSettings, type SymbolCatalog } from "./api";
import "./workspace-panels.css";

export type Theme = "light" | "dark" | "system";
export type CanvasPreferences = { showGrid: boolean; showMinimap: boolean; snapToGrid: boolean };
type CatalogGroup = "all" | "apparatus" | "pumps" | "instruments";

const symbolInfo: Record<CatalogEntry["kind"], { name: string; group: Exclude<CatalogGroup, "all"> }> = {
  column: { name: "Колонна", group: "apparatus" },
  vessel: { name: "Ёмкость", group: "apparatus" },
  pump: { name: "Насос", group: "pumps" },
  level_indicator: { name: "Индикатор уровня", group: "instruments" },
  pressure_indicator: { name: "Индикатор давления", group: "instruments" },
};

const catalogGroups: { id: CatalogGroup; label: string }[] = [
  { id: "all", label: "Все категории" },
  { id: "apparatus", label: "Аппараты" },
  { id: "pumps", label: "Насосы" },
  { id: "instruments", label: "КИП" },
];

const portNames: Record<string, string> = {
  in: "Вход",
  out: "Выход",
  "level-tap": "Отбор уровня",
  attachment: "Присоединение",
  signal: "Сигнал",
};

const favoritesKey = "mnemoschemes.catalog.favorites";
let sessionFavorites = "[]";

function readFavorites() {
  try {
    return window.localStorage.getItem(favoritesKey) ?? sessionFavorites;
  } catch {
    return sessionFavorites;
  }
}

function subscribeToFavorites(notify: () => void) {
  window.addEventListener(favoritesKey, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(favoritesKey, notify);
    window.removeEventListener("storage", notify);
  };
}

function favoriteIds(value: string): string[] {
  try {
    const stored: unknown = JSON.parse(value);
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function toggleFavorite(id: string) {
  const favorites = favoriteIds(readFavorites());
  sessionFavorites = JSON.stringify(favorites.includes(id) ? favorites.filter((item) => item !== id) : [...favorites, id]);
  try {
    window.localStorage.setItem(favoritesKey, sessionFavorites);
  } catch {
    // Keep favorites available in the active page if storage is unavailable.
  }
  window.dispatchEvent(new Event(favoritesKey));
}

function PanelIcon({ name }: { name: "search" | "star" | "folder" | "sun" | "moon" }) {
  const paths = {
    search: <><circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 4 4" /></>,
    star: <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z" />,
    folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />,
    sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>,
    moon: <path d="M20 15.6A8.8 8.8 0 0 1 8.4 4 8.4 8.4 0 1 0 20 15.6Z" />,
  };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function SymbolPreview({ kind }: { kind: CatalogEntry["kind"] }) {
  const symbols = {
    column: <>
      <rect x="36" y="12" width="24" height="56" rx="8" />
      <path d="M36 40H26m34 0h10m-10 14h10" />
      <path d="M40 25h16m-16 10h16m-16 10h16m-16 10h16" strokeDasharray="2.5 2.5" />
    </>,
    vessel: <><rect x="23" y="25" width="50" height="30" rx="14" /><path d="M23 40H13m60 0h10M48 25V14M32 29v22m32-22v22" /></>,
    pump: <><circle cx="48" cy="42" r="18" /><path d="M30 42H18m48 0h12M48 24V15m-5 20 12 7-12 7Z" /></>,
    level_indicator: <>
      <circle cx="53" cy="40" r="17" /><path d="M19 40h17" />
      <text x="53" y="44" textAnchor="middle" fill="currentColor" stroke="none">LI</text>
    </>,
    pressure_indicator: <>
      <circle cx="53" cy="40" r="17" /><path d="M19 40h17" />
      <text x="53" y="44" textAnchor="middle" fill="currentColor" stroke="none">PI</text>
    </>,
  };
  return <svg className="catalog-symbol" viewBox="0 0 96 80" fill="none" stroke="currentColor"
    strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{symbols[kind]}</svg>;
}

type CatalogLoad = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; catalog: SymbolCatalog };

function normalizeSearch(value: string) {
  return value.toLocaleLowerCase("ru").replaceAll("ё", "е").trim();
}

export function CatalogPanel({ compact = false, onInsert }: { compact?: boolean; onInsert?: (kind: CatalogEntry["kind"]) => void }) {
  const [load, setLoad] = useState<CatalogLoad>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<CatalogGroup>("all");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const favorites = favoriteIds(useSyncExternalStore(subscribeToFavorites, readFavorites));

  useEffect(() => {
    const controller = new AbortController();
    api.catalog(controller.signal).then(
      (catalog) => setLoad({ status: "ready", catalog }),
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setLoad({ status: "error", message: error instanceof Error ? error.message : "Не удалось загрузить каталог." });
        }
      },
    );
    return () => controller.abort();
  }, [attempt]);

  const catalog = load.status === "ready" ? load.catalog : undefined;
  const entries = catalog?.entries ?? [];
  const search = normalizeSearch(query);
  const scoped = entries.filter((entry) => !favoritesOnly || favorites.includes(entry.ugo_id));
  const visible = scoped.filter((entry) => {
    const info = symbolInfo[entry.kind];
    return (group === "all" || info.group === group)
      && normalizeSearch(`${info.name} ${entry.ugo_id} ${entry.bounds.slice(2).join(" ")} ${entry.ports.map(({ id }) => portNames[id] ?? id).join(" ")}`).includes(search);
  });
  const selected = visible.find((entry) => entry.ugo_id === selectedId) ?? visible[0];

  return (
    <section className={compact ? "catalog-panel catalog-panel--compact" : "workspace-page catalog-panel"} aria-label="Библиотека УГО">
      {!compact && <header className="panel-page-heading">
        <h1>Библиотека УГО</h1>
        <p>Условные графические обозначения учебного профиля</p>
      </header>}
      <div className="catalog-toolbar">
        <label className="catalog-search">
          <PanelIcon name="search" />
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
            placeholder="Найти по названию или коду" aria-label="Поиск по библиотеке УГО" />
        </label>
        <button className="catalog-filter" type="button" aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly(!favoritesOnly)}>
          <PanelIcon name="star" />
          Избранное
        </button>
      </div>
      {load.status === "loading" && <p className="panel-empty" role="status">Загружаем библиотеку…</p>}
      {load.status === "error" && <div className="panel-empty">
        <p role="alert">{load.message}</p>
        <button className="button" type="button" onClick={() => {
          setLoad({ status: "loading" });
          setAttempt((current) => current + 1);
        }}>Повторить загрузку</button>
      </div>}
      {catalog && <div className="catalog-body">
        <aside className="catalog-categories" aria-label="Категории обозначений">
          <h2>Категории</h2>
          {catalogGroups.map(({ id, label }) => (
            <button type="button" key={id} aria-pressed={group === id} onClick={() => setGroup(id)}>
              <PanelIcon name="folder" /><span>{label}</span>
              <small>{scoped.filter((entry) => id === "all" || symbolInfo[entry.kind].group === id).length}</small>
            </button>
          ))}
        </aside>
        <div className="catalog-results">
          {visible.length ? <ul className="catalog-grid" aria-label="Обозначения">
            {visible.map((entry) => <li key={entry.ugo_id}>
              <button type="button" className="catalog-item" aria-pressed={entry.ugo_id === selected?.ugo_id} draggable={Boolean(onInsert)}
                onDragStart={(event) => { if (onInsert) { event.dataTransfer.setData("application/x-case8-ugo", entry.kind); event.dataTransfer.effectAllowed = "copy"; } }}
                onClick={() => setSelectedId(entry.ugo_id)}>
                <span className="catalog-item-figure"><SymbolPreview kind={entry.kind} /></span>
                <span>{symbolInfo[entry.kind].name}</span>
              </button>
              <button type="button" className="catalog-star" aria-pressed={favorites.includes(entry.ugo_id)}
                aria-label={`Избранное: ${symbolInfo[entry.kind].name}`} onClick={() => toggleFavorite(entry.ugo_id)}>
                <PanelIcon name="star" />
              </button>
            </li>)}
          </ul> : <p className="panel-empty" role="status">
            {favoritesOnly && scoped.length === 0 ? "Избранных обозначений пока нет." : "Обозначения не найдены."}
          </p>}
        </div>
        {selected && <section className="catalog-details" aria-label="Карточка обозначения">
          {!compact && <div className="catalog-detail-figure"><SymbolPreview kind={selected.kind} /></div>}
          <h2>{symbolInfo[selected.kind].name}</h2>
          <p className="catalog-code">{selected.ugo_id}</p>
          <dl className="panel-facts">
            <div>
              <dt>Точки подключения</dt>
              <dd>{selected.ports.map(({ id }) => portNames[id] ?? id).join(", ")}</dd>
            </div>
            <div><dt>Источник</dt><dd>{selected.source.document}</dd></div>
            {!compact && <div><dt>Версия каталога</dt><dd>{catalog.catalog_version}</dd></div>}
          </dl>
          {onInsert && <button className="button button-primary" type="button" onClick={() => onInsert(selected.kind)}>Вставить на лист</button>}
        </section>}
      </div>}
    </section>
  );
}

export function SettingsPanel({ settings, theme, onThemeChange, preferences, onPreferencesChange, onResetWorkspace }: {
  settings?: RuntimeSettings;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  preferences: CanvasPreferences;
  onPreferencesChange: (preferences: CanvasPreferences) => void;
  onResetWorkspace: () => void;
}) {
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
        <section className="settings-section"><h2>Холст</h2>
          {([['showGrid', 'Показывать сетку'], ['showMinimap', 'Показывать мини-карту'], ['snapToGrid', 'Привязка к сетке']] as const).map(([key, label]) => (
            <label key={key} className="settings-row"><span>{label}</span><input type="checkbox" checked={preferences[key]}
              onChange={(event) => onPreferencesChange({ ...preferences, [key]: event.target.checked })} /></label>
          ))}</section>
        <section className="settings-section"><h2>Рабочее пространство</h2>
          <div className="settings-row"><span>Расположение и размеры панелей</span><button type="button" className="button" onClick={onResetWorkspace}>Сбросить</button></div>
        </section>
        <section className="settings-section"><h2>Хранилище и версии</h2>
          <div className="settings-row"><span>Хранение проекта</span><span>Локальный сервер · SQLite и файлы</span></div>
          <div className="settings-row"><span>Сохранение схемы</span><span>По команде инженера, с новой версией</span></div>
        </section>
        <section className="settings-section">
          <h2>ИИ и модели</h2>
          {settings ? <dl className="settings-facts">
            <div className="settings-row"><dt>Режим обработки</dt><dd>{settings.cloud_mode ? "Облачный" : "Локальный"}</dd></div>
            <div className="settings-row">
              <dt>Провайдер</dt><dd>{({ demo_parser: "Учебный парсер", yandex: "Yandex Cloud", polza: "Polza.ai" })[settings.model_provider]}</dd>
            </div>
            {settings.model_name && <div className="settings-row"><dt>Модель</dt><dd>{settings.model_name}</dd></div>}
            <div className="settings-row">
              <dt>Статус</dt><dd>{settings.model_available ? "Доступен" : "Недоступен"}</dd>
            </div>
          </dl> : <p className="settings-placeholder">Параметры сервера пока недоступны.</p>}
        </section>
        <section className="settings-section">
          <h2>Исходные файлы</h2>
          {settings ? <dl className="settings-facts">
            <div className="settings-row">
              <dt>Разрешённые материалы</dt>
              <dd>{settings.synthetic_only ? "Только синтетические материалы" : "Синтетические материалы и исходные PNG"}</dd>
            </div>
          </dl> : <p className="settings-placeholder">Политика загрузки пока недоступна.</p>}
        </section>
      </div>
    </section>
  );
}
