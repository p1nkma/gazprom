/**
 * Unified keyboard shortcut registry with layout-independent (EN/RU) matching,
 * conflict detection, and localStorage persistence.
 */

export type ShortcutCategory = "Инструменты" | "Правка" | "Вид и навигация";

export const SHORTCUT_CATEGORIES: readonly ShortcutCategory[] = [
  "Инструменты",
  "Правка",
  "Вид и навигация",
];

export type ShortcutCommandId =
  | "tool.select"
  | "tool.hand"
  | "tool.connect"
  | "tool.branch"
  | "tool.label"
  | "tool.catalog"
  | "action.escape"
  | "action.delete"
  | "action.duplicate"
  | "action.undo"
  | "action.redo"
  | "action.save"
  | "action.fit"
  | "action.fitSelection"
  | "action.zoom100"
  | "action.palette"
  | "action.rename";

export interface ShortcutCommand {
  id: ShortcutCommandId;
  category: ShortcutCategory;
  label: string;
  defaultCombo: string;
  secondaryCombos?: readonly string[];
  hint?: string;
}

export type ShortcutBindings = Record<ShortcutCommandId, string>;

export interface ShortcutConflict {
  combo: string;
  commandIds: ShortcutCommandId[];
}

export interface ShortcutKeyEventLike {
  key?: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export const SHORTCUT_STORAGE_KEY = "case8.shortcuts.v1";

export const SHORTCUT_COMMANDS: readonly ShortcutCommand[] = [
  { id: "tool.select", category: "Инструменты", label: "Выбор", defaultCombo: "V" },
  {
    id: "tool.hand",
    category: "Инструменты",
    label: "Рука (панорамирование)",
    defaultCombo: "H",
    secondaryCombos: ["Space"],
    hint: "Удержание Пробел",
  },
  { id: "tool.connect", category: "Инструменты", label: "Соединение", defaultCombo: "C" },
  { id: "tool.branch", category: "Инструменты", label: "Ответвление", defaultCombo: "B" },
  { id: "tool.label", category: "Инструменты", label: "Подпись", defaultCombo: "T" },
  { id: "tool.catalog", category: "Инструменты", label: "Библиотека УГО", defaultCombo: "F" },
  { id: "action.escape", category: "Правка", label: "Снять выделение / отмена", defaultCombo: "Escape" },
  {
    id: "action.delete",
    category: "Правка",
    label: "Удалить",
    defaultCombo: "Delete",
    secondaryCombos: ["Backspace"],
    hint: "Также Backspace",
  },
  { id: "action.duplicate", category: "Правка", label: "Дублировать", defaultCombo: "Ctrl+D" },
  { id: "action.undo", category: "Правка", label: "Отменить", defaultCombo: "Ctrl+Z" },
  {
    id: "action.redo",
    category: "Правка",
    label: "Повторить",
    defaultCombo: "Ctrl+Shift+Z",
    secondaryCombos: ["Ctrl+Y"],
    hint: "Также Ctrl+Y",
  },
  { id: "action.save", category: "Правка", label: "Сохранить версию", defaultCombo: "Ctrl+S" },
  { id: "action.rename", category: "Правка", label: "Переименовать обозначение", defaultCombo: "F2" },
  { id: "action.fit", category: "Вид и навигация", label: "Вписать лист", defaultCombo: "Shift+1" },
  { id: "action.fitSelection", category: "Вид и навигация", label: "Показать выделение", defaultCombo: "Shift+2" },
  { id: "action.zoom100", category: "Вид и навигация", label: "Масштаб 100%", defaultCombo: "Shift+0" },
  { id: "action.palette", category: "Вид и навигация", label: "Палитра команд", defaultCombo: "Ctrl+K" },
];

export const DEFAULT_SHORTCUT_BINDINGS: ShortcutBindings = SHORTCUT_COMMANDS.reduce(
  (acc, cmd) => {
    acc[cmd.id] = cmd.defaultCombo;
    return acc;
  },
  {} as ShortcutBindings,
);

const COMMAND_BY_ID = new Map<ShortcutCommandId, ShortcutCommand>(
  SHORTCUT_COMMANDS.map((cmd) => [cmd.id, cmd]),
);

const CODE_TO_KEY: Record<string, string> = {
  Space: "Space",
  Escape: "Escape",
  Delete: "Delete",
  Backspace: "Backspace",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Tab: "Tab",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
};

for (let code = 65; code <= 90; code += 1) {
  const ch = String.fromCharCode(code);
  CODE_TO_KEY[`Key${ch}`] = ch;
}
for (let digit = 0; digit <= 9; digit += 1) {
  CODE_TO_KEY[`Digit${digit}`] = String(digit);
  CODE_TO_KEY[`Numpad${digit}`] = String(digit);
}
for (let fn = 1; fn <= 12; fn += 1) {
  CODE_TO_KEY[`F${fn}`] = `F${fn}`;
}

/**
 * Russian ЙЦУКЕН character -> canonical QWERTY key mapping.
 */
const RU_CHAR_TO_KEY: Record<string, string> = {
  й: "Q",
  ц: "W",
  у: "E",
  к: "R",
  е: "T",
  н: "Y",
  г: "U",
  ш: "I",
  щ: "O",
  з: "P",
  х: "[",
  ъ: "]",
  ф: "A",
  ы: "S",
  в: "D",
  а: "F",
  п: "G",
  р: "H",
  о: "J",
  л: "K",
  д: "L",
  ж: ";",
  э: "'",
  я: "Z",
  ч: "X",
  с: "C",
  м: "V",
  и: "B",
  т: "N",
  ь: "M",
  б: ",",
  ю: ".",
  ё: "`",
  "!": "1",
  '"': "2",
  "@": "2",
  "№": "3",
  "#": "3",
  $: "4",
  "%": "5",
  ":": "6",
  "^": "6",
  "?": "7",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
};

const IGNORED_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "OS",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "ContextMenu",
  "Dead",
  "Process",
  "Unidentified",
  "",
]);

const KEY_ALIASES: Record<string, string> = {
  esc: "Escape",
  escape: "Escape",
  del: "Delete",
  delete: "Delete",
  backspace: "Backspace",
  space: "Space",
  spacebar: "Space",
  " ": "Space",
  пробел: "Space",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
};

const DISPLAY_LABELS: Record<string, string> = {
  Escape: "Esc",
  Delete: "Del",
  Space: "Пробел",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

function normalizeSingleKey(rawKey: string, shiftKey?: boolean): string | null {
  if (!rawKey) return null;
  if (IGNORED_KEYS.has(rawKey)) return null;

  const fromCode = CODE_TO_KEY[rawKey];
  if (fromCode) return fromCode;

  const lower = rawKey.toLowerCase();
  const alias = KEY_ALIASES[lower];
  if (alias) return alias;

  if (/^f([1-9]|1[0-2])$/i.test(rawKey)) {
    return rawKey.toUpperCase();
  }

  // On RU layout, Shift+4 produces ";"
  if (rawKey === ";" && shiftKey) {
    return "4";
  }

  const ruMapped = RU_CHAR_TO_KEY[lower];
  if (ruMapped) return ruMapped;

  if (/^[a-z0-9]$/i.test(rawKey)) {
    return rawKey.toUpperCase();
  }

  if (rawKey.length === 1) {
    return rawKey;
  }

  return rawKey;
}

/**
 * Converts a keyboard event (real DOM or synthetic) into a canonical shortcut
 * combo string like "Ctrl+Shift+Z" or "V". Returns null for modifier-only events.
 */
export function eventToShortcutCombo(event: ShortcutKeyEventLike): string | null {
  const fromCode = event.code ? CODE_TO_KEY[event.code] : undefined;
  const key = fromCode ?? (event.key ? normalizeSingleKey(event.key, event.shiftKey) : null);
  if (!key) return null;

  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

/**
 * Normalizes a string combo representation (e.g. "ctrl+shift+я" -> "Ctrl+Shift+Z").
 */
export function normalizeShortcutCombo(combo: string): string {
  const trimmed = combo.trim();
  if (!trimmed) return "";

  const tokens = trimmed.split("+").map((part) => part.trim()).filter(Boolean);
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key: string | null = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "ctrl" || lower === "control" || lower === "cmd" || lower === "meta") {
      ctrl = true;
    } else if (lower === "alt" || lower === "option") {
      alt = true;
    } else if (lower === "shift") {
      shift = true;
    } else {
      key = normalizeSingleKey(token, shift) ?? token;
    }
  }

  if (!key) return "";
  const parts: string[] = [];
  if (ctrl) parts.push("Ctrl");
  if (alt) parts.push("Alt");
  if (shift) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

/**
 * Formats a shortcut combo for user-facing display.
 */
export function formatShortcut(combo: string): string {
  const normalized = normalizeShortcutCombo(combo);
  if (!normalized) return "Не назначено";
  const parts = normalized.split("+");
  const last = parts[parts.length - 1];
  parts[parts.length - 1] = DISPLAY_LABELS[last] ?? last;
  return parts.join("+");
}

interface TargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  nodeType?: number;
  parentElement?: TargetLike | null;
  closest?: (selector: string) => unknown;
  getAttribute?: (name: string) => string | null;
}

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/**
 * Returns true when the event target is an editable form control or contenteditable element.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;

  if (typeof Element !== "undefined" && target instanceof Element) {
    return Boolean(target.closest(EDITABLE_SELECTOR));
  }

  const candidate = target as TargetLike;
  if (typeof candidate.closest === "function") {
    return Boolean(candidate.closest(EDITABLE_SELECTOR));
  }

  if (candidate.nodeType === 3 && candidate.parentElement) {
    return isEditableTarget(candidate.parentElement as unknown as EventTarget);
  }

  if (typeof candidate.tagName === "string" && EDITABLE_TAGS.has(candidate.tagName.toUpperCase())) {
    return true;
  }

  if (candidate.isContentEditable) return true;
  if (typeof candidate.getAttribute === "function") {
    const ce = candidate.getAttribute("contenteditable");
    if (ce !== null && ce !== "false") return true;
  }

  return false;
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function mergeShortcutBindings(partial?: Partial<Record<string, string>> | null): ShortcutBindings {
  const merged: ShortcutBindings = { ...DEFAULT_SHORTCUT_BINDINGS };
  if (!partial) return merged;
  for (const cmd of SHORTCUT_COMMANDS) {
    const raw = partial[cmd.id];
    if (typeof raw === "string") {
      const normalized = normalizeShortcutCombo(raw);
      if (normalized) merged[cmd.id] = normalized;
    }
  }
  return merged;
}

export function loadShortcutBindings(
  storage: Pick<Storage, "getItem"> | null | undefined = getDefaultStorage(),
): ShortcutBindings {
  if (!storage) return { ...DEFAULT_SHORTCUT_BINDINGS };
  try {
    const raw = storage.getItem(SHORTCUT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SHORTCUT_BINDINGS };
    const parsed = JSON.parse(raw) as Partial<Record<string, string>>;
    return mergeShortcutBindings(parsed);
  } catch {
    return { ...DEFAULT_SHORTCUT_BINDINGS };
  }
}

export function saveShortcutBindings(
  bindings: Partial<ShortcutBindings>,
  storage: Pick<Storage, "setItem"> | null | undefined = getDefaultStorage(),
): ShortcutBindings {
  const next = mergeShortcutBindings(bindings);
  if (storage) {
    try {
      storage.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota or restricted context errors
    }
  }
  return next;
}

export function resetShortcutBindings(
  storage: Pick<Storage, "removeItem"> | null | undefined = getDefaultStorage(),
): ShortcutBindings {
  if (storage) {
    try {
      storage.removeItem(SHORTCUT_STORAGE_KEY);
    } catch {
      // Ignore restricted context errors
    }
  }
  return { ...DEFAULT_SHORTCUT_BINDINGS };
}

/**
 * Finds all shortcut combos assigned to more than one command.
 */
export function findShortcutConflicts(bindings: ShortcutBindings): ShortcutConflict[] {
  const byCombo = new Map<string, ShortcutCommandId[]>();
  for (const cmd of SHORTCUT_COMMANDS) {
    const normalized = normalizeShortcutCombo(bindings[cmd.id] ?? "");
    if (!normalized) continue;
    const list = byCombo.get(normalized);
    if (list) list.push(cmd.id);
    else byCombo.set(normalized, [cmd.id]);
  }
  const conflicts: ShortcutConflict[] = [];
  for (const [combo, commandIds] of byCombo.entries()) {
    if (commandIds.length > 1) {
      conflicts.push({ combo, commandIds });
    }
  }
  return conflicts;
}

export function getShortcutCommand(id: ShortcutCommandId): ShortcutCommand | undefined {
  return COMMAND_BY_ID.get(id);
}

/**
 * Matches a keyboard event against primary bindings first, then command secondary combos.
 */
export function matchShortcutCommand(
  event: ShortcutKeyEventLike,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): ShortcutCommandId | null {
  const combo = eventToShortcutCombo(event);
  if (!combo) return null;

  for (const cmd of SHORTCUT_COMMANDS) {
    if (normalizeShortcutCombo(bindings[cmd.id] ?? "") === combo) {
      return cmd.id;
    }
  }

  for (const cmd of SHORTCUT_COMMANDS) {
    if (!cmd.secondaryCombos) continue;
    if (cmd.secondaryCombos.some((alt) => normalizeShortcutCombo(alt) === combo)) {
      return cmd.id;
    }
  }

  return null;
}
