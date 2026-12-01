import { useEffect, useMemo, useState } from "react";
import { Search, WarningTriangle } from "iconoir-react";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  SHORTCUT_CATEGORIES,
  SHORTCUT_COMMANDS,
  eventToShortcutCombo,
  findShortcutConflicts,
  formatShortcut,
  getShortcutCommand,
  loadShortcutBindings,
  normalizeShortcutCombo,
  resetShortcutBindings,
  saveShortcutBindings,
  type ShortcutBindings,
  type ShortcutCommandId,
} from "./shortcuts";

export interface ShortcutSettingsProps {
  bindings?: ShortcutBindings;
  onChange?: (bindings: ShortcutBindings) => void;
}

export function ShortcutSettings({ bindings: controlledBindings, onChange }: ShortcutSettingsProps) {
  const [internalBindings, setInternalBindings] = useState<ShortcutBindings>(() => loadShortcutBindings());
  const [query, setQuery] = useState("");
  const [recordingId, setRecordingId] = useState<ShortcutCommandId | null>(null);

  const bindings = controlledBindings ?? internalBindings;

  function applyBindings(next: ShortcutBindings) {
    if (!controlledBindings) setInternalBindings(next);
    onChange?.(next);
  }

  useEffect(() => {
    if (!recordingId) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();

      if (event.code === "Escape" || event.key === "Escape") {
        setRecordingId(null);
        return;
      }

      const combo = eventToShortcutCombo(event);
      if (!combo) return;

      const next = saveShortcutBindings({ ...bindings, [recordingId]: combo });
      applyBindings(next);
      setRecordingId(null);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [recordingId, bindings]);

  const conflicts = useMemo(() => findShortcutConflicts(bindings), [bindings]);

  const conflictMap = useMemo(() => {
    const map = new Map<ShortcutCommandId, ShortcutCommandId[]>();
    for (const conflict of conflicts) {
      for (const id of conflict.commandIds) {
        map.set(
          id,
          conflict.commandIds.filter((otherId) => otherId !== id),
        );
      }
    }
    return map;
  }, [conflicts]);

  const hasCustomBindings = useMemo(
    () =>
      SHORTCUT_COMMANDS.some(
        (cmd) => normalizeShortcutCombo(bindings[cmd.id]) !== normalizeShortcutCombo(DEFAULT_SHORTCUT_BINDINGS[cmd.id]),
      ),
    [bindings],
  );

  const search = query.trim().toLocaleLowerCase("ru");
  const filteredCommands = useMemo(() => {
    if (!search) return SHORTCUT_COMMANDS;
    return SHORTCUT_COMMANDS.filter((cmd) => {
      const formatted = formatShortcut(bindings[cmd.id]).toLocaleLowerCase("ru");
      return (
        cmd.label.toLocaleLowerCase("ru").includes(search) ||
        cmd.category.toLocaleLowerCase("ru").includes(search) ||
        cmd.id.toLocaleLowerCase().includes(search) ||
        formatted.includes(search)
      );
    });
  }, [bindings, search]);

  function resetOne(id: ShortcutCommandId) {
    const cmd = getShortcutCommand(id);
    if (!cmd) return;
    const next = saveShortcutBindings({ ...bindings, [id]: cmd.defaultCombo });
    applyBindings(next);
    if (recordingId === id) setRecordingId(null);
  }

  function resetAll() {
    const next = resetShortcutBindings();
    applyBindings(next);
    setRecordingId(null);
  }

  return (
    <section className="settings-section shortcut-settings" aria-label="Горячие клавиши">
      <div
        className="shortcut-settings-header"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px 12px",
          padding: "14px 16px",
        }}
      >
        <div>
          <h2 style={{ padding: 0 }}>Горячие клавиши</h2>
          <p style={{ margin: "3px 0 0", color: "var(--muted)", fontSize: "12px" }}>
            Работают в русской (ЙЦУКЕН) и английской раскладках.
          </p>
        </div>
        <button
          type="button"
          className="button"
          disabled={!hasCustomBindings}
          onClick={resetAll}
        >
          Сбросить все
        </button>
      </div>

      <div
        className="shortcut-settings-toolbar"
        style={{
          display: "grid",
          gap: "8px",
          padding: "10px 16px",
          borderTop: "1px solid var(--line)",
          background: "var(--surface)",
        }}
      >
        <label className="catalog-search" style={{ flex: "none" }}>
          <Search width={16} height={16} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Найти команду или сочетание клавиш"
            aria-label="Поиск горячих клавиш"
          />
        </label>

        {conflicts.length > 0 && (
          <div
            role="status"
            className="shortcut-conflict-banner"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              padding: "8px 10px",
              borderRadius: "8px",
              border: "1px solid var(--danger)",
              background: "var(--danger-quiet)",
              color: "var(--danger-text)",
              fontSize: "12px",
            }}
          >
            <WarningTriangle width={16} height={16} aria-hidden="true" />
            <span>
              Обнаружены конфликты сочетаний ({conflicts.length}). Переназначьте пересекающиеся команды.
            </span>
          </div>
        )}
      </div>

      {filteredCommands.length === 0 ? (
        <p className="settings-placeholder" role="status">
          Команды не найдены.
        </p>
      ) : (
        SHORTCUT_CATEGORIES.map((category) => {
          const items = filteredCommands.filter((cmd) => cmd.category === category);
          if (items.length === 0) return null;
          return (
            <div key={category} className="shortcut-group">
              <h3
                style={{
                  margin: 0,
                  padding: "8px 16px",
                  borderTop: "1px solid var(--line)",
                  background: "var(--surface)",
                  color: "var(--muted)",
                  fontSize: "11px",
                  fontWeight: 700,
                  letterSpacing: "0.04em",
                  textTransform: "uppercase",
                }}
              >
                {category}
              </h3>
              {items.map((cmd) => {
                const isRecording = recordingId === cmd.id;
                const currentCombo = bindings[cmd.id] ?? cmd.defaultCombo;
                const isCustom = normalizeShortcutCombo(currentCombo) !== normalizeShortcutCombo(cmd.defaultCombo);
                const collidingIds = conflictMap.get(cmd.id) ?? [];
                const collidingLabels = collidingIds
                  .map((id) => getShortcutCommand(id)?.label ?? id)
                  .join(", ");

                return (
                  <div
                    key={cmd.id}
                    className="settings-row shortcut-row"
                    data-command-id={cmd.id}
                    data-conflict={collidingIds.length > 0 ? "true" : undefined}
                  >
                    <div style={{ display: "grid", gap: "2px", minWidth: 0 }}>
                      <span style={{ fontWeight: 500 }}>{cmd.label}</span>
                      {cmd.hint && (
                        <small style={{ color: "var(--muted)", fontSize: "11px" }}>{cmd.hint}</small>
                      )}
                      {collidingIds.length > 0 && (
                        <small
                          role="alert"
                          style={{
                            color: "var(--danger-text)",
                            fontSize: "11px",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                          }}
                        >
                          <WarningTriangle width={13} height={13} aria-hidden="true" />
                          Конфликт с: {collidingLabels}
                        </small>
                      )}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className={`button${isRecording ? " button-primary" : ""}`}
                        aria-label={`Назначить клавишу: ${cmd.label}`}
                        aria-pressed={isRecording}
                        onClick={() => setRecordingId(isRecording ? null : cmd.id)}
                        style={{
                          minWidth: "112px",
                          fontFamily: isRecording ? "inherit" : "ui-monospace, monospace",
                          fontSize: "12px",
                          borderColor: collidingIds.length > 0 && !isRecording ? "var(--danger)" : undefined,
                        }}
                      >
                        {isRecording ? "Нажмите клавиши…" : formatShortcut(currentCombo)}
                      </button>

                      {isCustom && (
                        <button
                          type="button"
                          className="button"
                          aria-label={`Сбросить: ${cmd.label}`}
                          onClick={() => resetOne(cmd.id)}
                          style={{ fontSize: "12px", color: "var(--muted)" }}
                        >
                          Сбросить
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })
      )}
    </section>
  );
}
