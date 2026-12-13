import { SettingsDirtyContext, useAutosave } from "../settingsAutosave";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { get, post, put } from "../api";
import { ErrorBox, Field, Icon, Modal, type IconName } from "../components";
import { useI18n } from "../i18n-react";
import { LlmView } from "./Llm";
import { TrashView } from "./Trash";
import { SessionsView } from "./Sessions";
import { UsageView } from "./Usage";
import { LANGUAGES, type Language, type MessageKey } from "../i18n";
import { FONT_SCALE_OPTIONS, getFontScale, setFontScale } from "../fontScale";
import type { SettingsSection } from "../router";

interface SectionDef {
  id: SettingsSection;
  label: MessageKey;
  icon: IconName;
}

import { RemoteSettings } from "../remote";
import { localBridge } from "../remoteLink";

const SECTIONS: SectionDef[] = [
  { id: "general", label: "settings.nav.general", icon: "gear" },
  ...(localBridge ? [
    {id:"account",label:"settings.nav.account",icon:"gear"} as const,
    {id:"devices",label:"settings.nav.devices",icon:"cloud"} as const,
    {id:"remote",label:"settings.nav.remote",icon:"cloud"} as const,
    {id:"daemon",label:"settings.nav.daemon",icon:"cpu"} as const,
  ] : []),
  { id: "llm", label: "settings.nav.llm", icon: "cpu" },
  { id: "proxy", label: "settings.nav.proxy", icon: "cloud" },
  { id: "notifications", label: "settings.nav.notifications", icon: "bell" },
  { id: "mcp", label: "settings.nav.mcp", icon: "terminal" },
  { id: "sessions", label: "nav.sessions", icon: "terminal" },
  { id: "usage", label: "nav.usage", icon: "chart" },
  { id: "trash", label: "settings.nav.trash", icon: "archive" },
  { id: "about", label: "settings.nav.about", icon: "cpu" },
];

/** Proxy test result from `POST /api/proxy/test`. */
interface ProxyTestResult {
  ok: boolean;
  proxyUrl: string;
  status?: number;
  latencyMs: number;
  error?: string;
}

type SaveSection = (section: Record<string, unknown>) => Promise<Record<string, unknown>>;

interface SettingsProps {
  /** The section to open; the URL carries it so a reload stays on the page. */
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
  onClose: () => void;
}

export function SettingsView({ section, onSection, onClose }: SettingsProps) {
  const { t } = useI18n();
  const [config, setConfig] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const navRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Shown when closing with unsaved edits: the edits are not thrown away by a
  // stray Escape or a click outside the dialog.
  const [dirty, setDirty] = useState(false);
  const [discardAction, setDiscardAction] = useState<(() => void) | null>(null);
  const leave = useCallback((action: () => void) => {
    if (dirty) setDiscardAction(() => action);
    else action();
  }, [dirty]);
  const requestClose = useCallback(() => leave(onClose), [leave, onClose]);

  const load = useCallback(async () => {
    try {
      setConfig(await get<Record<string, unknown>>("/api/config", undefined, true));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Escape closes the panel; the keyboard focus starts on the selected section.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Escape first dismisses the unsaved-changes question, if it is open.
      if (e.key === "Escape" && !panelRef.current?.querySelector(".modal-overlay")) {
        requestClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestClose]);

  useEffect(() => { navRef.current?.focus(); }, []);

  const saves = useRef<Promise<void>>(Promise.resolve());
  const saveSection: SaveSection = useCallback((sectionValue) => {
    const operation = saves.current.then(async () => {
      const saved = await put<Record<string, unknown>>("/api/config", sectionValue);
      setConfig(saved);
      return saved;
    });
    saves.current = operation.then(() => {}, () => {});
    return operation;
  }, []);

  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  const dataSection = ["account","devices","remote","daemon"].includes(current.id) || current.id === "sessions" || current.id === "usage";

  return (
    <SettingsDirtyContext.Provider value={setDirty}>
    <div className="settings-overlay" role="dialog" aria-modal="true" aria-label={t("settings.title")}>
      <div className="settings-mask" onClick={requestClose} />
      <div className="settings-panel" ref={panelRef}>
        <nav className="settings-nav" aria-label={t("settings.title")}>
          <div className="settings-nav-title">{t("settings.title")}</div>
          <div className="settings-nav-list">
            {SECTIONS.map((entry, index) => (
              <button
                key={entry.id}
                ref={index === 0 ? navRef : undefined}
                className={`settings-nav-cell ${entry.id === section ? "active" : ""}`}
                aria-current={entry.id === section ? "page" : undefined}
                onClick={() => { if (entry.id !== section) leave(() => onSection(entry.id)); }}
              >
                <Icon name={entry.icon} size={15} />
                <span className="settings-nav-label">{t(entry.label)}</span>
              </button>
            ))}
          </div>
        </nav>

        <div className="settings-content">
          <header className="settings-header">
            <button className="settings-close" onClick={requestClose}
              aria-label={t("settings.close")} title={t("settings.close")}>
              <Icon name="close" size={16} />
            </button>
          </header>

          <div className="settings-body">
            {!dataSection && error && <ErrorBox message={error} />}
            {!dataSection && !config && !error && <div className="settings-loading" role="status" />}
            {(current.id==="daemon" || current.id==="remote" || current.id==="account" || current.id==="devices") && <RemoteSettings key={current.id} section={current.id}/>}
            {current.id === "sessions" && (
              <section className="settings-page settings-page-wide" aria-labelledby="settings-data-title">
                <h2 id="settings-data-title" className="settings-page-title">{t("sessions.title")}</h2>
                <p className="settings-page-desc">{t("sessions.subtitle")}</p>
                <SessionsView />
              </section>
            )}
            {current.id === "usage" && (
              <section className="settings-page settings-page-wide" aria-labelledby="settings-data-title">
                <h2 id="settings-data-title" className="settings-page-title">{t("usage.title")}</h2>
                <p className="settings-page-desc">{t("usage.subtitle")}</p>
                <UsageView />
              </section>
            )}
            {config && current.id === "general" && <GeneralSection config={config} />}
            {/* Providers and models live in the same file as the other pages
                (its `providers` section), so they are a section here rather
                than a separate view with its own idea of where they live. */}
            {config && current.id === "llm" && (
              <div className="settings-page settings-page-wide">
                <h2 className="settings-page-title">{t("settings.nav.llm")}</h2>
                <p className="settings-page-desc">{t("llm.description")}</p>
                <LlmView embedded />
              </div>
            )}
            {config && current.id === "proxy" && <ProxySection config={config} save={saveSection} />}
            {config && current.id === "notifications" && (
              <NotificationsSection config={config} save={saveSection} />
            )}
            {config && current.id === "mcp" && <McpSection config={config} save={saveSection} />}
            {config && current.id === "trash" && (
              <div className="settings-page settings-page-wide">
                <h2 className="settings-page-title">{t("settings.nav.trash")}</h2>
                <p className="settings-page-desc">{t("trash.sub")}</p>
                <TrashView embedded />
              </div>
            )}
            {config && current.id === "about" && <AboutSection config={config} />}
          </div>
        </div>
      </div>

      {/* Closing with unsaved edits asks instead of discarding them: an Escape
          or a click on the mask is easy to do by accident, and the edit is gone. */}
      {discardAction && (
        <Modal title={t("settings.unsavedTitle")} onClose={() => setDiscardAction(null)}>
          <p>{t("settings.unsavedBody")}</p>
          <div className="modal-actions">
            <button onClick={() => setDiscardAction(null)}>{t("settings.keepEditing")}</button>
            <button className="danger" onClick={() => { setDiscardAction(null); discardAction(); }}>{t("settings.discardAndClose")}</button>
          </div>
        </Modal>
      )}
    </div>
    </SettingsDirtyContext.Provider>
  );
}

function Page(props: { title: MessageKey; description?: string; children: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="settings-page">
      <h2 className="settings-page-title">{t(props.title)}</h2>
      {props.description && <p className="settings-page-desc">{props.description}</p>}
      {props.children}
    </div>
  );
}

function AutosaveStatus({ dirty, saving, hint, error, retry }: {
  dirty: boolean; saving: boolean; hint: MessageKey; error: string | null; retry?: () => void;
}) {
  const { t } = useI18n();
  const reportDirty = useContext(SettingsDirtyContext);
  useEffect(() => {
    reportDirty?.(dirty);
    return () => reportDirty?.(false);
  }, [dirty, reportDirty]);
  return (
    <div className="settings-save-row">
      <span className="settings-hint" role="status">{t(saving ? "settings.saving" : hint)}</span>
      {error && <div className="settings-error-line" role="alert">{t("settings.saveFailed")} {error}</div>}
      {error && retry && <button className="btn-outline" onClick={retry}>{t("settings.retrySave")}</button>}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Sections                                                            */
/* ------------------------------------------------------------------ */

function GeneralSection({ config }: { config: Record<string, unknown> }) {
  const { t, language, setLanguage } = useI18n();
  const [scale, setScale] = useState(getFontScale);
  const server = (config.server ?? {}) as { host?: string; port?: number };
  const languages: ReadonlyArray<{ id: Language; label: string }> = LANGUAGES;
  const dir = (config as { dataDir?: string }).dataDir;
  return (
    <Page title="settings.nav.general">
      <div className="settings-field-row">
        <div className="settings-field-label">{t("general.language")}</div>
        <div className="settings-segmented" role="group" aria-label={t("general.language")}>
          {languages.map((entry) => (
            <button
              key={entry.id}
              aria-pressed={entry.id === language}
              onClick={() => setLanguage(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </div>
      </div>
      <div className="settings-hint settings-field-hint">{t("general.language.hint")}</div>

      <div className="settings-field-row">
        <div className="settings-field-label">{t("general.fontSize")}</div>
        <div className="settings-segmented" role="group" aria-label={t("general.fontSize")}>
          {FONT_SCALE_OPTIONS.map((value) => (
            <button key={value} aria-pressed={scale === value} onClick={() => {
              setFontScale(value);
              setScale(value);
            }}>
              {value}%
            </button>
          ))}
        </div>
      </div>
      <div className="settings-hint settings-field-hint">{t("general.fontSize.hint")}</div>

      <dl className="settings-facts">
        <dt>{t("general.server")}</dt>
        <dd className="mono">http://{server.host ?? "127.0.0.1"}:{server.port ?? "7377"}</dd>
        <dt>{t("general.dataDir")}</dt>
        <dd className="mono">{dir ?? "~/.fabric"}</dd>
        <dt>{t("general.version")}</dt>
        <dd className="mono">0.1.0</dd>
      </dl>
      <div className="settings-hint settings-field-hint">{t("general.loopback")}</div>
    </Page>
  );
}

function ProxySection(props: { config: Record<string, unknown>; save: SaveSection }) {
  const { t } = useI18n();
  const stored = (props.config.proxy ?? {}) as { enabled?: boolean; scheme?: string; host?: string; port?: number };
  const initial = {
    enabled: Boolean(stored.enabled),
    scheme: stored.scheme === "socks5" ? "socks5" : ("http" as "http" | "socks5"),
    host: stored.host ?? "",
    port: stored.port != null ? String(stored.port) : "",
  };
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<ProxyTestResult | null>(null);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const port = Number(form.port);
  const portValid = Number.isInteger(port) && port >= 1 && port <= 65535;

  const patch = (next: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...next }));
    setFormError(null);
  };

  const save = async () => {
    if ((form.enabled && !form.host.trim()) || ((form.enabled || form.port.trim()) && !portValid)) {
      setFormError(t("proxy.required"));
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      await props.save({
        proxy: {
          enabled: form.enabled,
          scheme: form.scheme,
          host: form.host.trim(),
          ...(portValid ? { port } : {}),
        },
      });
      setForm((current) => current === form
        ? { ...form, host: form.host.trim(), port: portValid ? String(port) : "" }
        : current);
    } catch (e) {
      // The panel's error banner is not where the user is looking: the click was
      // here, so the failure has to land here too. Swallowing it made Save look
      // like it worked while nothing was written.
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  useAutosave(dirty ? JSON.stringify(form) : null, busy, () => void save());

  const runTest = async () => {
    const host = form.host.trim();
    if (!host || !portValid) {
      setTest({ ok: false, proxyUrl: "", latencyMs: 0, error: t("proxy.testNeedsInput") });
      return;
    }
    setTesting(true);
    setTest(null);
    try {
      setTest(await post<ProxyTestResult>("/api/proxy/test", { scheme: form.scheme, host, port }));
    } catch (e) {
      setTest({ ok: false, proxyUrl: "", latencyMs: 0, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Page title="settings.nav.proxy" description={t("proxy.description")}>
      <label className="settings-switch">
        <input type="checkbox" checked={form.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
        <span>{t("proxy.enabled")}</span>
      </label>
      <Field label={t("proxy.scheme")}>
        <select value={form.scheme} onChange={(e) => patch({ scheme: e.target.value as "http" | "socks5" })}>
          <option value="http">http</option>
          <option value="socks5">socks5</option>
        </select>
      </Field>
      <div className="form-grid-2">
        <Field label={t("proxy.host")}>
          <input className="mono" value={form.host} placeholder="127.0.0.1" onChange={(e) => patch({ host: e.target.value })} />
        </Field>
        <Field label={t("proxy.port")}>
          <input
            className="mono"
            value={form.port}
            placeholder="7890"
            inputMode="numeric"
            onChange={(e) => patch({ port: e.target.value })}
          />
        </Field>
      </div>
      <div className="settings-inline-actions">
        <button className="btn-outline" onClick={() => void runTest()} disabled={testing}>
          {testing ? t("proxy.testing") : t("proxy.test")}
        </button>
        {test && (
          <span className={test.ok ? "settings-result ok" : "settings-result bad"}>
            {test.ok
              ? t("proxy.testOk", { status: test.status ?? "?", latency: test.latencyMs, proxyUrl: test.proxyUrl })
              : t("proxy.testFailed", { error: test.error ?? "—" })}
          </span>
        )}
      </div>
      <div className="settings-hint">{t("proxy.hint")}</div>
      <AutosaveStatus dirty={dirty} saving={busy} hint="settings.autoNextTask" error={formError} retry={() => void save()} />
    </Page>
  );
}

function McpSection({ config, save }: { config: Record<string, unknown>; save: SaveSection }) {
  const { t } = useI18n();
  const settings = (config.mcp ?? {}) as { localHandoff?: boolean };
  const enabled = settings.localHandoff === true;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { origin, hostname } = window.location;
  const hostPort = (config.server as { port?: number } | undefined)?.port ?? 7377;
  const localOrigin = ["127.0.0.1", "localhost", "[::1]"].includes(hostname) ? origin : `http://127.0.0.1:${hostPort}`;
  const endpoint = `${localOrigin}/mcp/handoff`;

  const saveMcp = async (checked: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await save({ mcp: { ...settings, localHandoff: checked } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Page title="settings.nav.mcp" description={t("settings.mcp.description")}>
      <label className="settings-switch">
        <input type="checkbox" checked={enabled} disabled={saving} onChange={(event) => void saveMcp(event.target.checked)} />
        <span>{t("settings.mcp.localHandoff")}</span>
      </label>
      <p className="settings-hint">{t("settings.mcp.scope")}</p>
      {enabled && <Field label={t("settings.mcp.endpoint")}><code>{endpoint}</code></Field>}
      <AutosaveStatus dirty={false} saving={saving} hint="settings.autoLive" error={error} />
    </Page>
  );
}

/**
 * Notification header lines, edited as `name: value` text.
 *
 * The read gives every value as a fixed mask; sending the mask back means
 * "unchanged" (the server restores the stored value under that exact name), so
 * a masked line is passed through verbatim and any other value replaces it.
 */
function NotificationsSection(props: { config: Record<string, unknown>; save: SaveSection }) {
  const { t } = useI18n();
  const raw = (props.config.notifications ?? {}) as {
    enabled?: boolean;
    url?: string;
    urlSet?: boolean;
    headers?: Record<string, string>;
    timeoutMs?: number;
  };
  const initial = {
    enabled: Boolean(raw.enabled),
    url: "",
    clearUrl: false,
    headers: headerLines(raw.headers ?? {}),
    timeout: raw.timeoutMs != null ? String(raw.timeoutMs) : "",
  };
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const dirty =
    form.enabled !== initial.enabled ||
    form.url !== "" ||
    form.clearUrl ||
    form.timeout !== initial.timeout ||
    form.headers !== initial.headers;

  const save = async () => {
    const url = form.url.trim();
    const timeout = form.timeout.trim() ? Number(form.timeout) : undefined;
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 100)) {
      setFormError(t("settings.notifications.badTimeout"));
      return;
    }
    if (form.enabled && !url && (!raw.urlSet || form.clearUrl)) {
      setFormError(t("notifications.needUrl"));
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const headers = parseHeaderLines(form.headers, (line) =>
        t("settings.notifications.badHeader", { line })
      );
      const saved = await props.save({
        notifications: {
          enabled: form.enabled,
          ...(form.clearUrl ? { url: "" } : url ? { url } : raw.urlSet ? { url: raw.url } : {}),
          ...(headers ? { headers } : {}),
          ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
        },
      });
      const updated = saved.notifications as typeof raw | undefined;
      setForm((current) => current === form ? {
        enabled: Boolean(updated?.enabled),
        url: "",
        clearUrl: false,
        headers: headerLines(updated?.headers ?? {}),
        timeout: updated?.timeoutMs != null ? String(updated.timeoutMs) : "",
      } : current);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  useAutosave(dirty ? JSON.stringify(form) : null, busy, () => void save());

  return (
    <Page title="settings.nav.notifications" description={t("notifications.description")}>
      <label className="settings-switch">
        <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
        <span>{t("notifications.enabled")}</span>
      </label>

      <Field label={t("notifications.url")}>
        <input
          className="mono"
          value={form.url}
          placeholder={
            raw.urlSet && !form.clearUrl
              ? t("notifications.url.masked", { masked: raw.url ?? "" })
              : t("notifications.url.placeholder")
          }
          onChange={(e) => setForm({ ...form, url: e.target.value, clearUrl: false })}
        />
      </Field>
      <div className="settings-inline-actions">
        <span className="settings-hint">
          {raw.urlSet && !form.clearUrl
            ? t("notifications.url.masked", { masked: raw.url ?? "" })
            : t("notifications.url.unset")}
        </span>
        {raw.urlSet && !form.clearUrl && (
          <button className="btn-outline" onClick={() => setForm({ ...form, enabled: false, url: "", clearUrl: true })}>
            {t("notifications.clear")}
          </button>
        )}
      </div>
      <div className="settings-hint">{t("notifications.url.hint")}</div>

      <Field label={t("notifications.headers")}>
        <textarea
          rows={3}
          className="mono"
          value={form.headers}
          onChange={(e) => setForm({ ...form, headers: e.target.value })}
        />
      </Field>
      <div className="settings-hint">{t("notifications.headers.hint")}</div>

      <Field label={t("notifications.timeout")}>
        <input
          className="mono"
          value={form.timeout}
          placeholder="5000"
          inputMode="numeric"
          onChange={(e) => setForm({ ...form, timeout: e.target.value })}
        />
      </Field>

      <AutosaveStatus dirty={dirty} saving={busy} hint="settings.autoNextTask" error={formError} retry={() => void save()} />
    </Page>
  );
}

function headerLines(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

/**
 * Parses `name: value` lines; `null` when there are none (nothing to send).
 *
 * The message for a malformed line comes from the caller's dictionary rather
 * than a module-level variable assigned during render: a module `let` written on
 * every render keeps whichever language rendered last, so a second form (or the
 * English copy) reported the other language's wording.
 */
function parseHeaderLines(text: string, badLine: (line: string) => string): Record<string, string> | null {
  const entries = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const at = line.indexOf(":");
      if (at < 0) throw new Error(badLine(line));
      return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    });
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

/** Read-only facts: where things live, and the environment variables that override them. */
function AboutSection({ config }: { config: Record<string, unknown> }) {
  const { t } = useI18n();
  const envRows: Array<[string, MessageKey]> = [
    ["AGENTFABRIC_API", "settings.env.api"],
    ["AGENTFABRIC_DATA_DIR", "settings.env.dataDir"],
    ["AGENTFABRIC_HOST / AGENTFABRIC_PORT", "settings.env.hostPort"],
    ["AGENTFABRIC_OPENCODE_BIN", "settings.env.opencodeBin"],
    ["AGENTFABRIC_WEB_DIR", "settings.env.webDir"],
  ];
  const server = (config.server ?? {}) as { host?: string; port?: number };
  return (
    <Page title="settings.nav.about">
      <dl className="settings-facts">
        <dt>{t("general.server")}</dt>
        <dd className="mono">http://{server.host ?? "127.0.0.1"}:{server.port ?? "7377"}</dd>
        <dt>{t("general.version")}</dt>
        <dd className="mono">0.1.0</dd>
      </dl>
      <h3 className="settings-subtitle">{t("general.env")}</h3>
      <table className="settings-env">
        <tbody>
          {envRows.map(([name, description]) => (
            <tr key={name}>
              <td className="mono">{name}</td>
              <td className="muted">{t(description)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="settings-hint">{t("general.env.hint")}</div>
    </Page>
  );
}
