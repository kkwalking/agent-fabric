import { useEffect, useState } from "react";
import { get, post } from "../api";
import { ErrorBox, Icon, useAsync } from "../components";
import { checksHarnessAuth, HarnessAuthHint, HarnessModelPicker, useHostHarnesses } from "../components/HostHarnessPicker";
import { WORKSPACES_CHANGED_EVENT } from "../appEvents";
import { useI18n } from "../i18n-react";
import { navigate } from "../router";

type WorkspaceRow = { id: string; name: string; type: string; harness?: string; harnessModel?: string };

export function NewTaskView() {
  const { language, t } = useI18n();
  const zh = language === "zh";
  const workspaces = useAsync<WorkspaceRow[]>((force) => get("/api/workspaces", undefined, force), []);
  const harnesses = useHostHarnesses();
  const [prompt, setPrompt] = useState("");
  const [title, setTitle] = useState("");
  const [workspaceChoice, setWorkspaceChoice] = useState("");
  const [choice, setChoice] = useState("");
  const [model, setModel] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const reload = () => workspaces.reload();
    window.addEventListener(WORKSPACES_CHANGED_EVENT, reload);
    return () => window.removeEventListener(WORKSPACES_CHANGED_EVENT, reload);
  }, []);

  const local = (workspaces.data ?? []).filter(w => w.type === "local");
  const workspace = local.find(w => w.id === workspaceChoice) ?? local[0];
  const available = harnesses.data ?? [];
  const selected = available.find(row => row.id === (choice || workspace?.harness) && row.installed);
  const selectedModel = model ?? (selected?.id === workspace?.harness ? workspace?.harnessModel : undefined) ?? "";
  const blocked = !workspace || !selected || Boolean(workspaces.error || harnesses.error);
  const submit = async () => {
    if (!workspace || !selected || !prompt.trim() || busy || blocked) return;
    setBusy(true); setError(null);
    try {
      const result = await post<{ task: { id: string } }>("/api/runs", {
        prompt: prompt.trim(), title: title.trim() || undefined, workspaceId: workspace.id,
        harness: selected.id, harnessModel: selectedModel || null,
      });
      navigate(`/tasks/${result.task.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e)); setBusy(false);
    }
  };

  return <div className="new-task">
    <header className="new-task-heading">
      <h1>{t("newtask.title")}</h1>
      <p className="sub">{zh ? "在当前执行主机的工作区里，用这台机器上的 Harness 和模型开始任务。" : "Start a task with a Harness and model on the current execution host."}</p>
    </header>
    <ErrorBox message={error ?? workspaces.error ?? harnesses.error} />
    {!workspaces.loading && !workspace && <ErrorBox message={t("newtask.missingWorkspace")} />}
    {!harnesses.loading && !harnesses.error && !available.some(row => row.installed) &&
      <div className="board-hint warn">{zh ? "这台执行主机上没有可选的 Harness。请先安装 CLI，再到设置 → Harness 检查。" : "No Harness is installed on this host. Install a CLI and check Settings → Harness."}</div>}
    <div className="composer new-task-composer">
      <textarea rows={3} autoFocus placeholder={t("newtask.prompt.placeholder")} value={prompt}
        onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit(); }} />
      <input placeholder={t("newtask.title.placeholder")} value={title} onChange={e => setTitle(e.target.value)} />
      <div className="composer-bar">
        {workspace && <select className="pill" value={workspace.id} title={t("newtask.workspace.title")}
          onChange={e => { setWorkspaceChoice(e.target.value); setChoice(""); setModel(undefined); }}>
          {local.map(w => <option key={w.id} value={w.id}>{t("newtask.option.workspace", { name: w.name })}</option>)}
        </select>}
        <select className="pill" value={selected?.id ?? ""} title="Harness" aria-label="Harness"
          onChange={e => { setChoice(e.target.value); setModel(undefined); }}>
          <option value="" disabled>{zh ? "选择 Harness" : "Choose a Harness"}</option>
          {available.map(row => <option key={row.id} value={row.id} disabled={!row.installed}>
            {row.name}{row.installed ? "" : zh ? "（未安装）" : " (not installed)"}
          </option>)}
        </select>
        {selected && <HarnessModelPicker key={selected.id} harness={selected.id} value={selectedModel} onChange={setModel} />}
        {selected && checksHarnessAuth(selected.id) && <HarnessAuthHint key={selected.id} harness={selected.id} />}
        <button className="send" title={t("newtask.submit.title")} disabled={busy || !prompt.trim() || blocked} onClick={() => void submit()}>
          {busy ? <span className="spinner" /> : <Icon name="arrowUp" size={16} />}
        </button>
      </div>
    </div>
    <p className="sub sessions-pointer">{t("newtask.sessions")}{" "}
      <a href="/sessions" onClick={e => { e.preventDefault(); navigate("/sessions"); }}>{t("newtask.sessions.link")}</a>
    </p>
  </div>;
}
