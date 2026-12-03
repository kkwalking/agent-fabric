import { useState } from "react";
import { ApiError, post } from "../api";
import { Icon } from "../components";
import { useT } from "../i18n-react";

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    return error.code ? `${error.message} (${error.code})` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The harnesses a runtime can wrap on this machine.
 *
 * Every one of them runs in a Task — a Task is the unit of work and a runtime
 * is how it runs, so "can this be used for a task" is not a question a user
 * answers when adding one. `mock` and `custom` are deliberately absent: they
 * are wiring for tests and for records made outside the UI, not something to
 * choose from a menu.
 */
const HARNESSES = [
  { kind: "opencode", label: "OpenCode" },
  { kind: "pi", label: "Pi Agent" },
  { kind: "codex", label: "Codex" },
  { kind: "claude-code", label: "Claude Code" },
  { kind: "dsh", label: "DSH (DeepSeek)" },
] as const;

export function AddRuntimeDialog({
  onClose,
  onAdded,
}: {
  onClose: () => void;
  onAdded: () => void;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<string>(HARNESSES[0].kind);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const harnessLabel = HARNESSES.find((h) => h.kind === kind)?.label ?? kind;
  const canAdd = name.trim().length > 0 && !busy;

  const add = async () => {
    if (!canAdd) return;
    setBusy(true);
    setError(null);
    try {
      await post("/api/runtimes", {
        name: name.trim(),
        kind,
        executionBackend: "host",
        description: description.trim() || undefined,
      });
      onAdded();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="modal board-dialog add-runtime-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("runtime.add.title")}
      >
        <header className="board-dialog-head">
          <span className="board-dialog-title">
            <Icon name="box" size={15} />
            {t("runtime.add.title")}
          </span>
          <button
            className="board-dialog-close"
            onClick={onClose}
            disabled={busy}
            aria-label={t("board.detail.close")}
          >
            ✕
          </button>
        </header>

        <div className="board-dialog-body">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void add();
            }}
          >
            <div className="board-dialog-field">
              <span className="board-dialog-label">{t("runtime.add.name")}</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={busy}
                placeholder={t("runtime.add.namePlaceholder", { harness: harnessLabel })}
                autoFocus
              />
            </div>

            <label className="board-dialog-field">
              <span className="board-dialog-label">{t("runtime.add.harness")}</span>
              <select
                value={kind}
                onChange={(event) => setKind(event.target.value)}
                disabled={busy}
              >
                {HARNESSES.map((h) => (
                  <option key={h.kind} value={h.kind}>
                    {h.label}
                  </option>
                ))}
              </select>
              <span className="board-hint">{t("runtime.add.harnessHint")}</span>
            </label>

            <div className="board-dialog-field">
              <span className="board-dialog-label">{t("runtime.add.description")}</span>
              <input
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                disabled={busy}
                placeholder={t("runtime.add.descriptionPlaceholder")}
              />
            </div>
          </form>

          {error && <div className="board-hint warn board-dialog-error">{error}</div>}
        </div>

        <footer className="board-dialog-foot">
          <button className="small" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button className="small primary" onClick={() => void add()} disabled={!canAdd}>
            {busy ? t("common.saving") : t("common.create")}
          </button>
        </footer>
      </div>
    </div>
  );
}
