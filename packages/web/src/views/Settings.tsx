import { SettingsDirtyContext, useAutosave } from "../settingsAutosave";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { copyText, get, post, put } from "../api";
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
  { id: "appearance", label: "settings.nav.appearance", icon: "palette" },
  ...(localBridge ? [
    {id:"account",label:"settings.nav.account",icon:"gear"} as const,
    {id:"devices-remote",label:"settings.nav.devicesRemote",icon:"cloud"} as const,
    {id:"daemon",label:"settings.nav.daemon",icon:"cpu"} as const,
  ] : []),
  { id: "llm", label: "settings.nav.llm", icon: "cpu" },
  { id: "proxy", label: "settings.nav.proxy", icon: "cloud" },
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
  const dataSection = ["account","devices-remote","daemon"].includes(current.id) || current.id === "sessions" || current.id === "usage";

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
            {(current.id==="daemon" || current.id==="account" || current.id==="devices-remote") && <RemoteSettings key={current.id} section={current.id}/>}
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
            {config && current.id === "appearance" && <AppearanceSection />}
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

function AppearanceSection() {
  const { t, language, setLanguage } = useI18n();
  const [scale, setScale] = useState(getFontScale);
  const languages: ReadonlyArray<{ id: Language; label: string }> = LANGUAGES;
  return (
    <Page title="settings.nav.appearance">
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

type DelegationView = {
  configured: boolean;
  tokenSha256?: string;
  workspaceIds: string[];
  harnesses: string[];
  sessionWorkspaceIds: string[];
  fileUploads: boolean;
  restartRequired: boolean;
};

type LocalWorkspace = { id: string; name: string; type?: string };

const HARNESS_OPTIONS = [
  { id: "codex", label: "Codex" },
  { id: "claude-code", label: "Claude Code" },
  { id: "pi", label: "Pi" },
] as const;

const LOCAL_HANDOFF_TOOLS: ReadonlyArray<{ name: string; desc: MessageKey }> = [
  { name: "list_workspaces", desc: "mcp.local.tool.workspaces.desc" },
  { name: "generate_handoff", desc: "mcp.local.tool.generate_handoff.desc" },
  { name: "list_handoffs", desc: "mcp.local.tool.list_handoffs.desc" },
  { name: "get_handoff", desc: "mcp.local.tool.get_handoff.desc" },
];

const FULL_BASE_TOOLS: ReadonlyArray<{ name: string; desc: MessageKey }> = [
  { name: "list_workspaces", desc: "mcp.tool.list_workspaces.desc" },
  { name: "submit_task", desc: "mcp.tool.submit_task.desc" },
  { name: "get_task", desc: "mcp.tool.get_task.desc" },
  { name: "cancel_task", desc: "mcp.tool.cancel_task.desc" },
];

const FULL_SESSION_TOOLS: ReadonlyArray<{ name: string; desc: MessageKey }> = [
  { name: "list_sessions", desc: "mcp.tool.list_sessions.desc" },
  { name: "continue_session", desc: "mcp.tool.continue_session.desc" },
  { name: "generate_handoff", desc: "mcp.tool.generate_handoff.desc" },
];

const AGENT_TOOLS: ReadonlyArray<{ name: string; desc: MessageKey }> = [
  { name: "list_workspaces", desc: "mcp.agent.tool.list_workspaces.desc" },
  { name: "submit_task", desc: "mcp.agent.tool.submit_task.desc" },
  { name: "get_task", desc: "mcp.agent.tool.get_task.desc" },
];

function sameIds(a: string[], b: string[]) {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

function McpSection({ config, save }: { config: Record<string, unknown>; save: SaveSection }) {
  const { t } = useI18n();
  const settings = (config.mcp ?? {}) as { localHandoff?: boolean };
  const localEnabled = settings.localHandoff === true;
  const [localSaving, setLocalSaving] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [view, setView] = useState<DelegationView | null>(null);
  const [workspaces, setWorkspaces] = useState<LocalWorkspace[]>([]);
  const [workspaceIds, setWorkspaceIds] = useState<string[]>([]);
  const [harnesses, setHarnesses] = useState<string[]>([]);
  const [sessionWorkspaceIds, setSessionWorkspaceIds] = useState<string[]>([]);
  const [fileUploads, setFileUploads] = useState(false);
  const [rawToken, setRawToken] = useState<string | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [tab, setTab] = useState<"full" | "agent">("full");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const { origin, hostname } = window.location;
  const hostPort = (config.server as { port?: number } | undefined)?.port ?? 7377;
  const localOrigin = ["127.0.0.1", "localhost", "[::1]"].includes(hostname) ? origin : `http://127.0.0.1:${hostPort}`;

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [delegation, rows] = await Promise.all([
          get<DelegationView>("/api/mcp/delegation"),
          get<LocalWorkspace[]>("/api/workspaces"),
        ]);
        if (!alive) return;
        const local = rows.filter((workspace) => workspace.type === "local");
        setView(delegation);
        setWorkspaces(local);
        setWorkspaceIds(delegation.configured
          ? delegation.workspaceIds.filter((id) => local.some((workspace) => workspace.id === id))
          : local.map((workspace) => workspace.id));
        setHarnesses(delegation.configured ? delegation.harnesses : HARNESS_OPTIONS.map((entry) => entry.id));
        setSessionWorkspaceIds(delegation.sessionWorkspaceIds.filter((id) =>
          delegation.workspaceIds.includes(id) && local.some((workspace) => workspace.id === id)));
        setFileUploads(delegation.fileUploads);
        setLoadState("ready");
      } catch (cause) {
        if (!alive) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoadState("error");
      }
    })();
    return () => { alive = false; };
  }, []);

  const dirty = view !== null && (
    !sameIds(workspaceIds, view.workspaceIds.filter((id) => workspaces.some((workspace) => workspace.id === id))) ||
    !sameIds(harnesses, view.harnesses) ||
    !sameIds(sessionWorkspaceIds, view.sessionWorkspaceIds.filter((id) => workspaces.some((workspace) => workspace.id === id))) ||
    fileUploads !== view.fileUploads
  );

  const saveLocal = async (checked: boolean) => {
    setLocalSaving(true);
    setError(null);
    setNotice("");
    try {
      await save({ mcp: { ...settings, localHandoff: checked } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLocalSaving(false);
    }
  };

  const toggleWorkspace = (id: string, checked: boolean) => {
    setWorkspaceIds((previous) => checked ? (previous.includes(id) ? previous : [...previous, id]) : previous.filter((value) => value !== id));
    if (!checked) setSessionWorkspaceIds((previous) => previous.filter((value) => value !== id));
  };

  const toggleHarness = (id: string, checked: boolean) => {
    setHarnesses((previous) => checked ? (previous.includes(id) ? previous : [...previous, id]) : previous.filter((value) => value !== id));
  };

  const toggleSessionWorkspace = (id: string, checked: boolean) => {
    setSessionWorkspaceIds((previous) => checked ? (previous.includes(id) ? previous : [...previous, id]) : previous.filter((value) => value !== id));
  };

  const saveDelegation = async (rotate: boolean) => {
    if (!view) return;
    if (workspaceIds.length === 0) { setError(t("mcp.validation.workspaces")); return; }
    if (harnesses.length === 0) { setError(t("mcp.validation.harnesses")); return; }
    if (rotate && view.configured && !confirm(t("mcp.rotateConfirm"))) return;
    setConfigSaving(true);
    setError(null);
    setNotice("");
    try {
      const saved = await put<DelegationView & { token?: string }>("/api/mcp/delegation", {
        workspaceIds,
        harnesses,
        sessionWorkspaceIds: sessionWorkspaceIds.filter((id) => workspaceIds.includes(id)),
        fileUploads,
        ...(rotate ? { rotateToken: true } : {}),
      });
      setView(saved);
      setWorkspaceIds(saved.workspaceIds);
      setHarnesses(saved.harnesses);
      setSessionWorkspaceIds(saved.sessionWorkspaceIds);
      setFileUploads(saved.fileUploads);
      if (saved.token) {
        setRawToken(saved.token);
        setTokenCopied(false);
      }
      setNotice(saved.token ? t("mcp.tokenGenerated") : t("mcp.saved"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setConfigSaving(false);
    }
  };

  const copy = async (key: string, value: string) => {
    if (await copyText(value)) {
      setCopied(key);
      window.setTimeout(() => setCopied((current) => current === key ? null : current), 1500);
    }
  };

  const copyToken = async () => {
    if (!rawToken) return;
    if (await copyText(rawToken)) setTokenCopied(true);
  };

  const handoffEndpoint = `${localOrigin}/mcp/handoff`;
  const fullEndpoint = `${localOrigin}/mcp`;
  const agentEndpoint = `${localOrigin}/mcp/agent`;

  return (
    <Page title="settings.nav.mcp" description={t("settings.mcp.description")}>
      <div className="mcp-overview">
        <span><b>2</b> {t("mcp.overview.entries")}</span>
        <span><b>3</b> {t("mcp.overview.paths")}</span>
        <span><b>11</b> {t("mcp.overview.tools")}</span>
        <span><b>1</b> {t("mcp.overview.token")}</span>
      </div>

      <ErrorBox message={error} />
      {notice && <p role="status" className="settings-hint mcp-notice">{notice}</p>}

      <div className={`mcp-card${localEnabled ? "" : " is-off"}`}>
        <div className="mcp-card-head">
          <div className="mcp-title-group">
            <div className="mcp-card-title">
              {t("mcp.localTitle")}
              <span className={`mcp-badge${localEnabled ? " ok" : ""}`}>{localEnabled ? t("mcp.localRunning") : t("mcp.localStopped")}</span>
              <span className="mcp-badge">{t("mcp.localLoopback")}</span>
            </div>
            <div className="mcp-card-path">{t("mcp.localPath")}</div>
          </div>
        </div>
        <div className="mcp-card-body">
          <label className="settings-switch mcp-local-switch">
            <input type="checkbox" checked={localEnabled} disabled={localSaving} onChange={(event) => void saveLocal(event.target.checked)} />
            <span>{t("settings.mcp.localHandoff")}</span>
          </label>
          <p className="mcp-hint">{t("mcp.localHint")}</p>
          {localEnabled ? (
            <div className="mcp-dynamic">
              <div className="mcp-endpoint">
                <code>{handoffEndpoint}</code>
                <button className="mcp-copy" type="button" onClick={() => void copy("handoff", handoffEndpoint)}>
                  {copied === "handoff" ? t("mcp.copied") : t("mcp.copy")}
                </button>
              </div>
              <div className="mcp-tools">
                <div className="mcp-tools-head"><span>{t("mcp.toolsProvided")}</span><span className="mcp-count">{t("mcp.count", { n: LOCAL_HANDOFF_TOOLS.length })}</span></div>
                {LOCAL_HANDOFF_TOOLS.map((tool) => (
                  <div className="mcp-tool" key={tool.name}>
                    <div className="mcp-tool-name">{tool.name}</div>
                    <div className="mcp-tool-desc">{t(tool.desc)}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="mcp-off-note">{t("mcp.offNote")}</div>
          )}
        </div>
      </div>

      <div className="mcp-card">
        <div className="mcp-card-head">
          <div className="mcp-title-group">
            <div className="mcp-card-title">
              {t("mcp.tokenCardTitle")}
              <span className="mcp-badge ok">{t("mcp.sharedToken")}</span>
              <span className="mcp-badge warn">{t("mcp.restartBadge")}</span>
            </div>
            <div className="mcp-card-path">{t("mcp.tokenCardPath")}</div>
          </div>
        </div>
        <div className="mcp-card-body">
          <p className="mcp-hint">{t("mcp.tokenCardHint")}</p>
          <div className="mcp-seg" role="group" aria-label={t("mcp.viewLabel")}>
            <button className="mcp-seg-btn" type="button" aria-pressed={tab === "full"} onClick={() => setTab("full")}>
              <span className="mcp-seg-title">{t("mcp.fullTab")} <code>/mcp</code></span>
              <span className="mcp-seg-meta">{t("mcp.fullMeta")}</span>
            </button>
            <button className="mcp-seg-btn" type="button" aria-pressed={tab === "agent"} onClick={() => setTab("agent")}>
              <span className="mcp-seg-title">{t("mcp.agentTab")} <code>/mcp/agent</code></span>
              <span className="mcp-seg-meta">{t("mcp.agentMeta")}</span>
            </button>
          </div>

          {tab === "full" ? (
            <div className="mcp-view">
              <p className="mcp-hint">{t("mcp.fullHint")}</p>
              <div className="mcp-endpoint">
                <code>{fullEndpoint}</code>
                <button className="mcp-copy" type="button" onClick={() => void copy("full", fullEndpoint)}>
                  {copied === "full" ? t("mcp.copied") : t("mcp.copy")}
                </button>
              </div>
              <div className="mcp-tools">
                <div className="mcp-tools-head"><span>{t("mcp.group.base")}</span><span className="mcp-count">{t("mcp.count", { n: FULL_BASE_TOOLS.length })}</span></div>
                {FULL_BASE_TOOLS.map((tool) => (
                  <div className="mcp-tool" key={tool.name}>
                    <div className="mcp-tool-name">{tool.name}</div>
                    <div className="mcp-tool-desc">{t(tool.desc)}</div>
                  </div>
                ))}
              </div>
              <div className="mcp-tools">
                <div className="mcp-tools-head"><span>{t("mcp.group.session")}</span><span className="mcp-count">{t("mcp.count", { n: FULL_SESSION_TOOLS.length })}</span></div>
                {FULL_SESSION_TOOLS.map((tool) => (
                  <div className="mcp-tool" key={tool.name}>
                    <div className="mcp-tool-name">{tool.name}</div>
                    <div className="mcp-tool-desc">{t(tool.desc)}</div>
                  </div>
                ))}
              </div>
              <div className="mcp-tools">
                <div className="mcp-tools-head"><span>{t("mcp.group.optional")}</span><span className="mcp-count">{t("mcp.count", { n: 2 })}</span></div>
                <div className="mcp-tool">
                  <div className="mcp-tool-name">submit_confirmed_task <span className="mcp-tool-tag">Elicitation</span></div>
                  <div className="mcp-tool-desc">{t("mcp.tool.submit_confirmed_task.desc")}</div>
                </div>
                <div className="mcp-tool">
                  <div className="mcp-tool-name">stage_attachment <span className="mcp-tool-tag">fileUploads</span></div>
                  <div className="mcp-tool-desc">{t("mcp.tool.stage_attachment.desc")}</div>
                </div>
              </div>
            </div>
          ) : (
            <div className="mcp-view">
              <p className="mcp-hint">{t("mcp.agentHint")}</p>
              <div className="mcp-endpoint">
                <code>{agentEndpoint}</code>
                <button className="mcp-copy" type="button" onClick={() => void copy("agent", agentEndpoint)}>
                  {copied === "agent" ? t("mcp.copied") : t("mcp.copy")}
                </button>
              </div>
              <div className="mcp-tools">
                <div className="mcp-tools-head"><span>{t("mcp.agentGroup")}</span><span className="mcp-count">{t("mcp.count", { n: AGENT_TOOLS.length })}</span></div>
                {AGENT_TOOLS.map((tool) => (
                  <div className="mcp-tool" key={tool.name}>
                    <div className="mcp-tool-name">{tool.name}</div>
                    <div className="mcp-tool-desc">{t(tool.desc)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {loadState === "loading" && <div className="mcp-config"><p className="mcp-hint" role="status">{t("mcp.loading")}</p></div>}
          {loadState === "error" && <div className="mcp-config"><ErrorBox message={error} /></div>}
          {loadState === "ready" && view && (
            <div className="mcp-config">
              <div className="mcp-config-head">
                <div className="mcp-config-title">{t("mcp.configTitle")}</div>
                <span className="mcp-config-sub">{t("mcp.configSub")}</span>
              </div>
              <div className="mcp-config-panel">
                <div className="mcp-field-row">
                  <div className="mcp-field-title">{t("mcp.accessToken")}</div>
                  <div className="mcp-token-row">
                    <span className={`mcp-badge${view.configured ? " ok" : ""}`}>{view.configured ? t("mcp.configured") : t("mcp.notConfigured")}</span>
                    {view.tokenSha256 && (
                      <span className="mcp-token-meta">
                        {t("mcp.savedHash")} <code>sha256:{view.tokenSha256.slice(0, 8)}…{view.tokenSha256.slice(-4)}</code>
                      </span>
                    )}
                    <button className="mcp-copy primary" type="button" disabled={configSaving} onClick={() => void saveDelegation(true)}>
                      {view.configured ? t("mcp.rotateToken") : t("mcp.generateToken")}
                    </button>
                  </div>
                  <p className="mcp-field-hint mcp-field-hint-top">{t("mcp.tokenHint")}</p>
                  {rawToken && (
                    <div className="mcp-token-reveal">
                      <div className="mcp-reveal-title">{t("mcp.tokenOnce")} <span className="mcp-badge">{t("mcp.onceBadge")}</span></div>
                      <div className="mcp-endpoint">
                        <code>{rawToken}</code>
                        <button className="mcp-copy" type="button" onClick={() => void copyToken()}>
                          {tokenCopied ? t("mcp.copied") : t("mcp.copyToken")}
                        </button>
                      </div>
                      <p className="mcp-reveal-warn">{t("mcp.tokenWarn")}</p>
                      <div className="mcp-reveal-actions">
                        <button className="mcp-copy" type="button" onClick={() => { setRawToken(null); setTokenCopied(false); }}>{t("mcp.dismissToken")}</button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="mcp-config-grid">
                  <div className="mcp-field">
                    <div className="mcp-field-title">{t("mcp.workspacesTitle")}</div>
                    <p className="mcp-field-hint">{t("mcp.workspacesHint")}</p>
                    <div className="mcp-checks col">
                      {workspaces.length === 0 && <p className="mcp-hint">{t("mcp.noWorkspaces")}</p>}
                      {workspaces.map((workspace) => (
                        <label className="mcp-check" key={workspace.id}>
                          <input type="checkbox" checked={workspaceIds.includes(workspace.id)} onChange={(event) => toggleWorkspace(workspace.id, event.target.checked)} />
                          <span><code>{workspace.id}</code><small>{workspace.name}</small></span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className="mcp-field">
                    <div className="mcp-field-title">{t("mcp.harnessesTitle")}</div>
                    <p className="mcp-field-hint">{t("mcp.harnessesHint")}</p>
                    <div className="mcp-checks col">
                      {HARNESS_OPTIONS.map((harness) => (
                        <label className="mcp-check" key={harness.id}>
                          <input type="checkbox" checked={harnesses.includes(harness.id)} onChange={(event) => toggleHarness(harness.id, event.target.checked)} />
                          <span><code>{harness.id}</code><small>{harness.label}</small></span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className="mcp-field full">
                    <div className="mcp-field-title">{t("mcp.sessionTitle")}</div>
                    <p className="mcp-field-hint">{t("mcp.sessionHint")}</p>
                    <div className="mcp-checks col">
                      {workspaces.map((workspace) => {
                        const allowed = workspaceIds.includes(workspace.id);
                        return (
                          <label className={`mcp-check${allowed ? "" : " is-disabled"}`} key={workspace.id}>
                            <input type="checkbox" checked={allowed && sessionWorkspaceIds.includes(workspace.id)} disabled={!allowed}
                              onChange={(event) => toggleSessionWorkspace(workspace.id, event.target.checked)} />
                            <span><code>{workspace.id}</code><small>{workspace.name} · {t("mcp.sessionSuffix")}</small></span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div className="mcp-field full">
                    <div className="mcp-field-title">{t("mcp.optionalTitle")}</div>
                    <div className="mcp-checks inline">
                      <label className="mcp-check">
                        <input type="checkbox" checked={fileUploads} onChange={(event) => setFileUploads(event.target.checked)} />
                        <span><code>fileUploads</code> {t("mcp.fileUploadsLabel")}</span>
                      </label>
                    </div>
                  </div>
                </div>

                <div className="mcp-config-actions">
                  <button className="mcp-copy primary" type="button" disabled={configSaving || (!dirty && view.configured)} onClick={() => void saveDelegation(false)}>
                    {t("mcp.saveConfig")}
                  </button>
                  {configSaving && <span className="mcp-hint" role="status">{t("settings.saving")}</span>}
                </div>

                <div className="mcp-restart-note">
                  <span>{view.restartRequired ? t("mcp.restartPending") : t("mcp.restartNote")}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </Page>
  );
}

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
  const dir = (config as { dataDir?: string }).dataDir;
  return (
    <Page title="settings.nav.about">
      <dl className="settings-facts">
        <dt>{t("general.server")}</dt>
        <dd className="mono">http://{server.host ?? "127.0.0.1"}:{server.port ?? "7377"}</dd>
        <dt>{t("general.dataDir")}</dt>
        <dd className="mono">{dir ?? "~/.fabric"}</dd>
        <dt>{t("general.version")}</dt>
        <dd className="mono">0.2.0</dd>
      </dl>
      <div className="settings-hint settings-about-hint">{t("general.loopback")}</div>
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
