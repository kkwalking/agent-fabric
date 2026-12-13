import {deviceId,device} from "./remoteLink";
import { useEffect, useState } from "react";

/**
 * Minimal history-based routing (v5 §33). The Express server already
 * falls back to index.html for non-/api paths, and Vite's SPA mode does
 * the same in dev, so plain pushState navigation works everywhere.
 */

export function visitDevice(id:string,path:string){
  if(id!==deviceId){
    if(!device || !/^(local|[a-f0-9]{64})$/.test(id))throw Error("invalid-device");
    location.assign("/devices/"+id+path);
  }else navigate(path);
}
const localPath=()=>window.location.pathname.replace(/^\/devices\/(local|[a-f0-9]{64})(?=\/)/,"");
export function navigate(path: string): void {
  if(device && !path.startsWith("/devices/"))path="/devices/"+deviceId+path;
  if (window.location.pathname === path) return;
  window.history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function usePath(): string {
  const [path, setPath] = useState(localPath);
  useEffect(() => {
    const onPop = () => setPath(localPath());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  return path;
}

export interface Route {
  view:
    | "new-task"
    | "tasks"
    | "task"
    | "task-lifecycle"
    | "trash"
    | "runs"
    | "run"
    | "agents"
    | "kanban"
    | "handoffs"
    | "handoff"
    | "settings";
  id?: string;
  /** Which page of the settings panel; only for `settings`. */
  section?: SettingsSection;
}

/**
 * Sections of the settings panel. The list lives here (not in the view) so the
 * URL can be parsed without loading the settings chunk.
 */
export type SettingsSection =
  | "general"
  | "llm"
  | "proxy"
  | "account" | "devices" | "remote" | "daemon"
  | "notifications"
  | "mcp"
  | "sessions"
  | "usage"
  | "trash"
  | "about";

const SETTINGS_SECTIONS: ReadonlyArray<SettingsSection> = [
  "general",
  "llm",
  "proxy",
  "account","devices","remote","daemon",
  "notifications",
  "mcp",
  "sessions",
  "usage",
  "trash",
  "about",
];

const PATH_VIEWS: Record<string, Route["view"]> = {
  // The task list is the home page.
  "/": "tasks",
  "/new": "new-task",
  "/tasks": "tasks",
  "/trash": "trash",
  "/runs": "runs",
  // AGENT_UI_HIDDEN: Agents 页隐藏期间，直接访问 /agents 回落到任务列表；
  // 与 App.tsx 的两处标记一起恢复。
  // "/agents": "agents",
  "/kanban": "kanban",
  // `/board` was the pre-rename URL; keep it landing on the same page instead of
  // dropping an open tab on the task list after the rename.
  "/board": "kanban",
  "/handoffs": "handoffs",
  "/settings": "settings",
};

export function parsePath(path: string): Route {
  const base = PATH_VIEWS[path];
  if (base === "settings") return { view: "settings", section: "general" };
  if (base) return { view: base };
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "tasks" && parts[1]) {
    const id = decodeURIComponent(parts[1]);
    if (parts[2] === "lifecycle") return { view: "task-lifecycle", id };
    return { view: "task", id };
  }
  if (parts[0] === "runs" && parts[1]) return { view: "run", id: decodeURIComponent(parts[1]) };
  if (parts[0] === "handoffs" && parts[1]) return { view: "handoff", id: decodeURIComponent(parts[1]) };
  if (parts[0] === "settings") {
    const section = SETTINGS_SECTIONS.find((id) => id === parts[1]);
    return { view: "settings", section: section ?? "general" };
  }
  // `/proxy` and `/llm` used to be pages of their own; their bookmarks now
  // open the matching settings section instead of dropping the user on the
  // task list.
  if (parts[0] === "proxy") return { view: "settings", section: "proxy" };
  if (parts[0] === "llm") return { view: "settings", section: "llm" };
  if (parts.length === 1 && (parts[0] === "sessions" || parts[0] === "usage")) {
    return { view: "settings", section: parts[0] };
  }
  return { view: "tasks" };
}
