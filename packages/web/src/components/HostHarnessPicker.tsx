import { get } from "../api";
import { useAsync } from "../components";
import { useI18n } from "../i18n-react";

export interface HostHarnessRow { id: string; name: string; kind: string; installed: boolean }
type ModelOption = { value: string; label: string; group?: string };

export function useHostHarnesses() {
  return useAsync<HostHarnessRow[]>((force) => get("/api/harnesses", undefined, force), []);
}

export function HarnessModelPicker({ harness, value, onChange, resume, disabled }: {
  harness: string; value: string; onChange: (value: string) => void; resume?: boolean; disabled?: boolean;
}) {
  const { language } = useI18n();
  const zh = language === "zh";
  const models = useAsync<ModelOption[]>((force) => get(`/api/harnesses/${encodeURIComponent(harness)}/models`, undefined, force), [harness]);
  return <>
    <select className="pill" aria-label={zh ? "模型" : "Model"} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
      <option value="">{resume ? (zh ? "跟随当前会话" : "Keep session model") : (zh ? "跟随 Harness 默认" : "Harness default")}</option>
      {value && !models.data?.some(row => row.value === value) && <option value={value}>{value}</option>}
      {models.data?.map(row => <option key={row.value} value={row.value}>{row.group ? row.group + " / " : ""}{row.label}</option>)}
    </select>
    {models.error && <small role="status">{zh ? "无法读取此主机上的模型列表" : "Could not read models on this host"}</small>}
  </>;
}

export function HarnessAuthHint({ harness }: { harness: string }) {
  const { language } = useI18n();
  const auth = useAsync<{ loggedIn?: boolean; hint?: string; detail?: string }>(
    (force) => get(`/api/harness/${encodeURIComponent(harness)}/auth-status`, undefined, force), [harness]
  );
  const zh = language === "zh";
  if (auth.loading) return null;
  if (auth.error) return <small>{zh ? "未确认登录状态" : "Sign-in not verified"}</small>;
  if (auth.data?.loggedIn === false) return <small title={auth.data.hint}>{zh ? "此执行主机未登录" : "Not signed in on this host"}</small>;
  if (auth.data?.loggedIn === true) return <small title={auth.data.detail}>{zh ? "已登录" : "Signed in"}</small>;
  return null;
}
export const checksHarnessAuth = (kind: string) => ["codex", "claude-code", "dsh"].includes(kind);
