import { describe, expect, it } from "vitest";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  SHORTCUT_COMMANDS,
  SHORTCUT_STORAGE_KEY,
  eventToShortcutCombo,
  findShortcutConflicts,
  formatShortcut,
  isEditableTarget,
  loadShortcutBindings,
  matchShortcutCommand,
  resetShortcutBindings,
  saveShortcutBindings,
  type ShortcutBindings,
} from "./shortcuts";

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("shortcuts registry", () => {
  it("contains all expected commands with Russian labels and valid categories", () => {
    const ids = SHORTCUT_COMMANDS.map((cmd) => cmd.id);
    expect(ids).toEqual([
      "tool.select",
      "tool.hand",
      "tool.connect",
      "tool.branch",
      "tool.label",
      "tool.catalog",
      "action.escape",
      "action.delete",
      "action.duplicate",
      "action.undo",
      "action.redo",
      "action.save",
      "action.rename",
      "action.fit",
      "action.fitSelection",
      "action.zoom100",
      "action.palette",
    ]);
    for (const cmd of SHORTCUT_COMMANDS) {
      expect(["Инструменты", "Правка", "Вид и навигация"]).toContain(cmd.category);
      expect(cmd.label.trim().length).toBeGreaterThan(0);
      expect(DEFAULT_SHORTCUT_BINDINGS[cmd.id]).toBe(cmd.defaultCombo);
    }
  });

  it("matches EN physical codes and keys", () => {
    expect(matchShortcutCommand({ code: "KeyV", key: "v" })).toBe("tool.select");
    expect(matchShortcutCommand({ code: "KeyH", key: "h" })).toBe("tool.hand");
    expect(matchShortcutCommand({ code: "Space", key: " " })).toBe("tool.hand");
    expect(matchShortcutCommand({ code: "KeyC", key: "c" })).toBe("tool.connect");
    expect(matchShortcutCommand({ code: "KeyB", key: "b" })).toBe("tool.branch");
    expect(matchShortcutCommand({ code: "KeyT", key: "t" })).toBe("tool.label");
    expect(matchShortcutCommand({ code: "KeyF", key: "f" })).toBe("tool.catalog");
    expect(matchShortcutCommand({ code: "Escape", key: "Escape" })).toBe("action.escape");
    expect(matchShortcutCommand({ code: "Delete", key: "Delete" })).toBe("action.delete");
    expect(matchShortcutCommand({ code: "Backspace", key: "Backspace" })).toBe("action.delete");
    expect(matchShortcutCommand({ code: "KeyD", key: "d", ctrlKey: true })).toBe("action.duplicate");
    expect(matchShortcutCommand({ code: "KeyZ", key: "z", ctrlKey: true })).toBe("action.undo");
    expect(matchShortcutCommand({ code: "KeyZ", key: "z", ctrlKey: true, shiftKey: true })).toBe("action.redo");
    expect(matchShortcutCommand({ code: "KeyY", key: "y", ctrlKey: true })).toBe("action.redo");
    expect(matchShortcutCommand({ code: "KeyS", key: "s", metaKey: true })).toBe("action.save");
    expect(matchShortcutCommand({ code: "Digit1", key: "!", shiftKey: true })).toBe("action.fit");
    expect(matchShortcutCommand({ code: "Digit2", key: "@", shiftKey: true })).toBe("action.fitSelection");
    expect(matchShortcutCommand({ code: "Digit0", key: ")", shiftKey: true })).toBe("action.zoom100");
    expect(matchShortcutCommand({ code: "KeyK", key: "k", ctrlKey: true })).toBe("action.palette");
    expect(matchShortcutCommand({ code: "F2", key: "F2" })).toBe("action.rename");
  });

  it("matches Russian ЙЦУКЕН characters both with and without event.code", () => {
    // Real browser in RU layout (code + Cyrillic key)
    expect(matchShortcutCommand({ code: "KeyV", key: "м" })).toBe("tool.select");
    expect(matchShortcutCommand({ code: "KeyZ", key: "я", ctrlKey: true })).toBe("action.undo");

    // Synthetic / character-only RU layout events
    expect(matchShortcutCommand({ key: "м" })).toBe("tool.select");
    expect(matchShortcutCommand({ key: "р" })).toBe("tool.hand");
    expect(matchShortcutCommand({ key: "с" })).toBe("tool.connect");
    expect(matchShortcutCommand({ key: "и" })).toBe("tool.branch");
    expect(matchShortcutCommand({ key: "е" })).toBe("tool.label");
    expect(matchShortcutCommand({ key: "а" })).toBe("tool.catalog");
    expect(matchShortcutCommand({ key: "в", ctrlKey: true })).toBe("action.duplicate");
    expect(matchShortcutCommand({ key: "я", ctrlKey: true })).toBe("action.undo");
    expect(matchShortcutCommand({ key: "Я", ctrlKey: true, shiftKey: true })).toBe("action.redo");
    expect(matchShortcutCommand({ key: "н", ctrlKey: true })).toBe("action.redo");
    expect(matchShortcutCommand({ key: "ы", ctrlKey: true })).toBe("action.save");
    expect(matchShortcutCommand({ key: "л", ctrlKey: true })).toBe("action.palette");
    expect(matchShortcutCommand({ key: "!", shiftKey: true })).toBe("action.fit");
    expect(matchShortcutCommand({ key: '"', shiftKey: true })).toBe("action.fitSelection");
    expect(matchShortcutCommand({ key: ")", shiftKey: true })).toBe("action.zoom100");
    expect(eventToShortcutCombo({ key: "№", shiftKey: true })).toBe("Shift+3");
  });

  it("ignores bare modifier key events", () => {
    expect(eventToShortcutCombo({ key: "Shift", shiftKey: true })).toBeNull();
    expect(eventToShortcutCombo({ key: "Control", ctrlKey: true })).toBeNull();
    expect(matchShortcutCommand({ key: "Meta", metaKey: true })).toBeNull();
  });

  it("detects editable targets accurately", () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({ tagName: "DIV" } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(
      isEditableTarget({
        tagName: "SPAN",
        getAttribute: () => "false",
        closest: (selector: string) => (selector.includes("contenteditable") ? null : null),
      } as unknown as EventTarget),
    ).toBe(false);
    expect(
      isEditableTarget({
        tagName: "SPAN",
        closest: (selector: string) => (selector.includes("input") ? { tagName: "INPUT" } : null),
      } as unknown as EventTarget),
    ).toBe(true);
  });

  it("detects shortcut conflicts and prioritizes primary bindings", () => {
    expect(findShortcutConflicts(DEFAULT_SHORTCUT_BINDINGS)).toEqual([]);

    const custom: ShortcutBindings = {
      ...DEFAULT_SHORTCUT_BINDINGS,
      "tool.connect": "v", // conflicts with tool.select ("V")
      "action.save": "Ctrl+Y",
    };

    const conflicts = findShortcutConflicts(custom);
    expect(conflicts).toEqual([{ combo: "V", commandIds: ["tool.select", "tool.connect"] }]);

    // Primary binding "Ctrl+Y" on action.save overrides secondary "Ctrl+Y" on action.redo
    expect(matchShortcutCommand({ code: "KeyY", key: "y", ctrlKey: true }, custom)).toBe("action.save");
  });

  it("loads, saves, and resets bindings in storage", () => {
    const storage = createMemoryStorage();
    expect(loadShortcutBindings(storage)).toEqual(DEFAULT_SHORTCUT_BINDINGS);

    const saved = saveShortcutBindings(
      { ...DEFAULT_SHORTCUT_BINDINGS, "tool.select": "ctrl+m" },
      storage,
    );
    expect(saved["tool.select"]).toBe("Ctrl+M");
    expect(loadShortcutBindings(storage)["tool.select"]).toBe("Ctrl+M");
    expect(matchShortcutCommand({ key: "ь", ctrlKey: true }, saved)).toBe("tool.select");

    // Corrupt storage falls back safely to defaults
    storage.setItem(SHORTCUT_STORAGE_KEY, "{not-json");
    expect(loadShortcutBindings(storage)).toEqual(DEFAULT_SHORTCUT_BINDINGS);

    saveShortcutBindings({ "action.duplicate": "Ctrl+Shift+D" }, storage);
    const reset = resetShortcutBindings(storage);
    expect(reset).toEqual(DEFAULT_SHORTCUT_BINDINGS);
    expect(storage.getItem(SHORTCUT_STORAGE_KEY)).toBeNull();
  });

  it("formats shortcut combos consistently", () => {
    expect(formatShortcut("V")).toBe("V");
    expect(formatShortcut("ctrl+shift+я")).toBe("Ctrl+Shift+Z");
    expect(formatShortcut("Escape")).toBe("Esc");
    expect(formatShortcut("Delete")).toBe("Del");
    expect(formatShortcut("Space")).toBe("Пробел");
    expect(formatShortcut("")).toBe("Не назначено");
  });
});
