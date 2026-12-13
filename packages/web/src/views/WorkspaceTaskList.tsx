import {devicePath} from "../remoteLink";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionInboxAction, SessionInboxSection } from "../../../core/src/types";
import { del, fmtDateTime, fmtRelative, get, patch, put } from "../api";
import {
  TASKS_CHANGED_EVENT,
  WORKSPACES_CHANGED_EVENT,
  notifyTasksChanged,
  notifyWorkspacesChanged,
} from "../appEvents";
import { Icon } from "../components";
import { useT } from "../i18n-react";
import { navigate } from "../router";

/**
 * The sidebar's workspace tree: every Task, grouped by the Workspace it
 * runs in, most recent first.
 *
 * The list is the primary navigation: opening the app shows it, and clicking a
 * row opens that Task. Each workspace shows its most recent few tasks with an
 * "expand" control, so a long history does not turn the rail into a scroll bar.
 */

/**
 * How many sessions a workspace shows, and how many more each click adds.
 *
 * A workspace collects every task that ever ran in it, so the list has to open
 * small. The first view is deliberately short; "show N more" then pages by ten,
 * matching how the reference UI reveals a long history without dumping it.
 */
const INITIAL_VISIBLE = 6;
const EXPAND_STEP = 10;
const INBOX_SECTIONS = ["pending", "running", "later", "done"] as const;
const INBOX_RUN_EVENTS = new Set(["run.started", "run.phase", "run.completed", "run.failed", "run.cancelled", "run.timeout"]);
const INBOX_ACTIONS = ["pending", "later", "done"] as const;

/**
 * Pinned sessions, kept in this browser.
 *
 * Pinning is a reading preference ("keep this one on top for me"), not a fact
 * about the task, so it does not belong in the store: no other client needs it
 * and the server would have to grow a field that only this list reads.
 */
const PINNED_KEY = "agentfabric.pinnedTasks";

function readPinned(): Set<string> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(PINNED_KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function writePinned(pinned: Set<string>): void {
  try {
    window.localStorage.setItem(PINNED_KEY, JSON.stringify([...pinned]));
  } catch {
    /* a preference that cannot be stored must not break the rail */
  }
}

interface TaskRow {
  id: string;
  title: string;
  workspaceId?: string;
  createdAt?: string;
  metadata?: { lastActivityAt?: string };
  inboxStatus?: SessionInboxSection;
  inboxAt?: string;
}

interface WorkspaceRow {
  id: string;
  name: string;
  path?: string;
  type?: string;
}

interface Group {
  /** Workspace id, or "" for tasks that were never given one. */
  key: string;
  label: string;
  tasks: TaskRow[];
  /** Newest activity in the group, for ordering the groups themselves. */
  latest: number;
  inboxStatus?: SessionInboxSection;
}

/**
 * The workspace (folder) a Task is listed under: the workspace it runs in.
 * A task without a workspace joins the catch-all group.
 */
function folderFor(task: TaskRow): string {
  return task.workspaceId ?? "";
}

/**
 * The heading for a folder key produced by `folderFor`.
 *
 * A key with no workspace row behind it is a dangling reference, and its raw
 * form (`ws_mvw…`) is an id, not a label — printing one puts a group headed by a
 * database key in the sidebar. `missing` is what such a group is called now; the
 * workspace delete detaches its tasks first (`WorkspaceService.remove`), so the
 * case only remains for records written before that.
 */
function folderLabel(key: string, byId: Map<string, WorkspaceRow>, unfiled: string, missing: string): string {
  if (!key) return unfiled;
  const workspace = byId.get(key);
  if (!workspace) return missing;
  // A workspace may have been created with the directory path as its name. A
  // heading is a label, not a location: show the last path segment, and keep
  // the full path in the tooltip.
  const name = workspace.name ?? "";
  if (name.includes("/") && workspace.path === name) {
    const segment = name.replace(/\/+$/, "").split("/").pop();
    if (segment) return segment;
  }
  return name || missing;
}

/** The hover text for a folder heading: the full name or path behind it. */
function tooltipFor(key: string, byId: Map<string, WorkspaceRow>): string {
  const workspace = byId.get(key);
  const full = workspace?.path ?? workspace?.name ?? key;
  return workspace?.name && workspace.path && workspace.name !== workspace.path
    ? `${workspace.name} — ${workspace.path}`
    : full;
}

/** Sorts by the newest sign of life a Task has: last activity, else creation. */
function taskTime(task: TaskRow): number {
  for (const raw of [task.inboxAt, task.metadata?.lastActivityAt, task.createdAt]) {
    if (!raw) continue;
    const time = Date.parse(raw);
    if (!Number.isNaN(time)) return time;
  }
  return 0;
}

/** The timestamp shown next to a row, in the same order as `taskTime`. */
function taskStamp(task: TaskRow): string | undefined {
  return task.inboxAt ?? task.metadata?.lastActivityAt ?? task.createdAt;
}

export function WorkspaceTaskList({
  activeTaskId,
  mode = "workspace",
}: {
  activeTaskId?: string;
  mode?: "workspace" | "inbox";
} = {}) {
  const t = useT();
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  // How many sessions each workspace is currently showing (absent = collapsed).
  const [shown, setShown] = useState<Record<string, number>>({});
  // Which groups are collapsed outright, hiding even the first few.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  // The workspace whose ··· menu is open.
  const [groupMenuKey, setGroupMenuKey] = useState<string | null>(null);
  const [renamingGroup, setRenamingGroup] = useState<Group | null>(null);
  const [groupRenameDraft, setGroupRenameDraft] = useState("");
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState<Group | null>(null);
  const groupMenuRef = useRef<HTMLDivElement | null>(null);
  const [pinned, setPinned] = useState<Set<string>>(readPinned);
  // The row whose ··· menu is open, and the row being renamed.
  const [menuTaskId, setMenuTaskId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<TaskRow | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteTask, setConfirmDeleteTask] = useState<TaskRow | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [movingTaskId, setMovingTaskId] = useState<string | null>(null);
  const listPath = mode === "inbox" ? "/api/session-inbox" : "/api/tasks";
  const requestVersion = useRef(0);
  const desiredPath = useRef(listPath);
  desiredPath.current = listPath;
  const menuRootRef = useRef<HTMLDivElement | null>(null);

  // A click anywhere outside the open menu closes it; Escape does too. The
  // menu is inside a scrolling rail, so a scrim would clip it.
  useEffect(() => {
    if (!menuTaskId && !groupMenuKey) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuTaskId && !menuRootRef.current?.contains(target)) setMenuTaskId(null);
      if (groupMenuKey && !groupMenuRef.current?.contains(target)) setGroupMenuKey(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuTaskId(null);
      setGroupMenuKey(null);
      setConfirmDeleteGroup(null);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuTaskId, groupMenuKey]);

  /**
   * Reloads everything the tree is built from, bypassing the GET cache.
   *
   * Tasks alone is not enough: renaming or deleting a workspace changes the
   * labels and the grouping, which come from `/api/workspaces`. Refreshing only
   * the tasks left the old label on screen after a rename.
   */
  const reload = useCallback(async (force = true) => {
    if (desiredPath.current !== listPath) return;
    const version = ++requestVersion.current;
    try {
      const [taskRows, workspaceRows] = await Promise.all([
        get<TaskRow[]>(listPath, undefined, force),
        get<WorkspaceRow[]>("/api/workspaces", undefined, force),
      ]);
      if (version !== requestVersion.current || desiredPath.current !== listPath) return;
      setTasks(taskRows);
      setWorkspaces(workspaceRows);
      setError(null);
    } catch (error) {
      if (version === requestVersion.current && desiredPath.current === listPath) setError(error instanceof Error ? error.message : String(error));
    }
  }, [listPath]);

  useEffect(() => {
    setMenuTaskId(null);
    setGroupMenuKey(null);
  }, [mode]);
  useEffect(() => {
    void reload(mode === "inbox");
    const changed = () => { void reload(); };
    window.addEventListener(TASKS_CHANGED_EVENT, changed);
    window.addEventListener(WORKSPACES_CHANGED_EVENT, changed);
    return () => {
      ++requestVersion.current;
      window.removeEventListener(TASKS_CHANGED_EVENT, changed);
      window.removeEventListener(WORKSPACES_CHANGED_EVENT, changed);
    };
  }, [activeTaskId, mode, reload]);

  useEffect(() => {
    if (mode !== "inbox") return;
    const stream = new EventSource(devicePath("/api/events/stream"));
    let timer: number | undefined;
    const refresh = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; void reload(); }, 180);
    };
    stream.onopen = refresh; // Also catches up after a reconnect.
    stream.onmessage = ({ data }) => {
      if (INBOX_RUN_EVENTS.has((JSON.parse(data) as { type: string }).type)) refresh();
    };
    stream.addEventListener("inbox-changed", refresh);
    return () => {
      stream.close();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [mode, reload]);

  const moveInInbox = async (task: TaskRow, state: SessionInboxAction) => {
    setMenuTaskId(null);
    setMovingTaskId(task.id);
    setRowError(null);
    try {
      await patch(`/api/tasks/${task.id}/inbox`, { state });
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
    } finally {
      await reload();
      setMovingTaskId(null);
    }
  };

  const togglePinned = (id: string) => {
    setPinned((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writePinned(next);
      return next;
    });
    setMenuTaskId(null);
  };

  const copyId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setRowError(null);
    } catch {
      // Clipboard access can be denied; saying so beats a silent no-op.
      setRowError(t("sidebar.copyFailed"));
    }
    setMenuTaskId(null);
  };

  const removeTask = async (id: string) => {
    setMenuTaskId(null);
    setConfirmDeleteTask(null);
    try {
      await del(`/api/tasks/${id}`);
      // The task list page shows the same rows; tell it rather than leaving it
      // to notice on its next 5s cache expiry.
      notifyTasksChanged({ taskId: id });
      await reload();
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
    }
  };

  /** Renames the workspace record; its directory on disk is not touched. */
  const submitGroupRename = async () => {
    if (!renamingGroup) return;
    const name = groupRenameDraft.trim();
    if (!name) return;
    try {
      await put(`/api/workspaces/${renamingGroup.key}`, { name });
      setRenamingGroup(null);
      // Other surfaces show the same name (the New Task picker, the board's
      // project list): announce the rename or they keep the old one until their
      // own poll or cache expiry catches up.
      notifyWorkspacesChanged();
      await reload();
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
    }
  };

  /**
   * Deletes the workspace record only. Its sessions are kept — they lose their
   * `workspaceId`, so they gather under "Unfiled" instead of disappearing, which
   * is what the confirmation says. The directory on disk is left alone: deleting
   * a record must never delete someone's files.
   */
  const removeGroup = async (group: Group) => {
    setConfirmDeleteGroup(null);
    try {
      // `DELETE /api/workspaces/:id` detaches the tasks itself, so this is one
      // request instead of one per task — and no caller can skip the detach.
      await del(`/api/workspaces/${group.key}`);
      notifyWorkspacesChanged();
      notifyTasksChanged();
      await reload();
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
      await reload();
    }
  };

  const submitRename = async () => {
    if (!renaming) return;
    const title = renameDraft.trim();
    if (!title) return;
    try {
      await patch(`/api/tasks/${renaming.id}`, { title });
      setRenaming(null);
      await reload();
    } catch (e) {
      setRowError(e instanceof Error ? e.message : String(e));
    }
  };

  const workspacesById = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);

  const groups = useMemo<Group[]>(() => {
    const sortTasks = (a: TaskRow, b: TaskRow) =>
      Number(pinned.has(b.id)) - Number(pinned.has(a.id)) || taskTime(b) - taskTime(a);
    if (mode === "inbox") {
      const buckets = new Map<SessionInboxSection, TaskRow[]>(INBOX_SECTIONS.map((state) => [state, []]));
      for (const task of tasks) if (task.inboxStatus) buckets.get(task.inboxStatus)?.push(task);
      return INBOX_SECTIONS.map((state) => {
        const rows = buckets.get(state)!.sort(sortTasks);
        return {
          key: `inbox:${state}`, inboxStatus: state, label: t(`sidebar.inbox.${state}`), tasks: rows,
          latest: rows.length ? taskTime(rows[0]) : 0,
        };
      });
    }
    const byId = workspacesById;
    const buckets = new Map<string, TaskRow[]>();
    // A workspace exists as a record before it has sessions. Showing it with a
    // zero count is what makes "New workspace" in the header visibly do
    // something, and gives the group menu a place to rename/delete it.
    for (const workspace of byId.values()) buckets.set(workspace.id, []);
    for (const task of tasks) {
      const key = folderFor(task);
      const bucket = buckets.get(key);
      if (bucket) bucket.push(task);
      else buckets.set(key, [task]);
    }
    const built: Group[] = [];
    for (const [key, bucket] of buckets) {
      // Pinned sessions float to the top of their workspace, then recency.
      bucket.sort(sortTasks);
      built.push({
        key,
        label: folderLabel(key, byId, t("sidebar.noWorkspace"), t("sidebar.missingWorkspace")),
        tasks: bucket,
        latest: bucket.length > 0 ? taskTime(bucket[0]) : 0,
      });
    }
    // Most recently active workspace first; the workspace-less bucket always
    // sits last because it is a catch-all rather than a place work happens.
    built.sort((a, b) => {
      if (a.key === "") return 1;
      if (b.key === "") return -1;
      return b.latest - a.latest;
    });
    return built;
  }, [tasks, workspacesById, pinned, mode, t]);

  if (error) {
    return (
      <div className="ws-tree-error" role="alert" title={error}>
        {t("sidebar.loadFailed")}
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <div className="ws-tree-empty">
        {t("sidebar.noTasks")}
      </div>
    );
  }

  return (
    <div className={`ws-tree${mode === "inbox" ? " session-inbox" : ""}`}>
      {rowError && (
        <div className="ws-tree-error" role="alert" onClick={() => setRowError(null)} title={t("sidebar.dismiss")}>
          {rowError}
        </div>
      )}
      {groups.map((group) => {
        const isCollapsed = collapsed[group.key] ?? (group.inboxStatus === "later" || group.inboxStatus === "done");
        // A workspace opens with its first few sessions; each "show more" adds
        // another page of ten. A workspace smaller than one page shows all of it.
        const limit = shown[group.key] ?? INITIAL_VISIBLE;
        const visible = group.tasks.slice(0, limit);
        const hidden = group.tasks.length - visible.length;
        const groupMenuOpen = groupMenuKey === group.key;
        // Only a real workspace can be renamed or deleted: the catch-all bucket
        // is a view over unassigned tasks.
        // A retired volume is read-only history: it can be expanded, never mutated.
        const editable = group.key !== "" && workspacesById.get(group.key)?.type !== "volume";
        return (
          <section className="ws-group" key={group.key || "(none)"} data-inbox-section={group.inboxStatus}>
            <div
              ref={groupMenuOpen ? groupMenuRef : undefined}
              className={`ws-group-head ${isCollapsed ? "collapsed" : ""} ${groupMenuOpen ? "menu-open" : ""}`}
            >
              {/* A workspace heading is a *folder*, not a session: it carries a
                  folder icon (as the reference UI does) and the chevron that
                  says whether it is open, so the eye can tell the two levels
                  apart at a glance. Sessions below stay icon-less and indented. */}
              <button
                className="ws-group-toggle"
                onClick={() => {
                  setCollapsed((prev) => ({ ...prev, [group.key]: !isCollapsed }));
                  setGroupMenuKey(null);
                }}
                aria-expanded={!isCollapsed}
                title={isCollapsed ? t("sidebar.expandGroup") : t("sidebar.collapseGroup")}
              >
                {/* The folder icon is the disclosure affordance: open folder
                    when the group is expanded, closed when collapsed. A
                    separate chevron beside it was a second arrow saying the
                    same thing. */}
                {group.inboxStatus
                  ? <Icon name="chevron" size={13} className={`inbox-chevron${isCollapsed ? "" : " expanded"}`} />
                  : <Icon name={isCollapsed ? "folder" : "folderOpen"} size={14} className="ws-group-folder" />}
                <span className="ws-group-name">{group.label}</span>
                <span className="ws-group-count">{group.tasks.length}</span>
              </button>
              {!group.inboxStatus && <button
                className="ws-group-more"
                aria-label={t("sidebar.groupActions")}
                title={t("sidebar.groupActions")}
                onClick={() => setGroupMenuKey((open) => (open === group.key ? null : group.key))}
              >
                <Icon name="more" size={14} />
              </button>}
              {groupMenuOpen && (
                <div className="ws-task-menu ws-group-menu" role="menu">
                  <button role="menuitem" onClick={() => {
                    setGroupMenuKey(null);
                    setCollapsed((prev) => ({ ...prev, [group.key]: !isCollapsed }));
                  }}>
                    <Icon name={isCollapsed ? "folderOpen" : "folder"} size={13} />
                    {isCollapsed ? t("sidebar.expandGroup") : t("sidebar.collapseGroup")}
                  </button>
                  {editable && (
                    <button role="menuitem" onClick={() => {
                      setGroupMenuKey(null);
                      setRenamingGroup(group);
                      setGroupRenameDraft(group.label);
                    }}>
                      <Icon name="edit" size={13} />
                      {t("sidebar.renameWorkspace")}
                    </button>
                  )}
                  {editable && (
                    <button role="menuitem" className="danger" onClick={() => {
                      setGroupMenuKey(null);
                      setConfirmDeleteGroup(group);
                    }}>
                      <Icon name="trash" size={13} />
                      {t("sidebar.deleteWorkspace")}
                    </button>
                  )}
                </div>
              )}
            </div>
            {!isCollapsed && visible.map((task) => {
              const isPinned = pinned.has(task.id);
              const menuOpen = menuTaskId === task.id;
              const stamp = taskStamp(task);
              const context = group.inboxStatus
                ? folderLabel(folderFor(task), workspacesById, t("sidebar.noWorkspace"), t("sidebar.missingWorkspace"))
                : undefined;
              return (
                <div
                  key={task.id}
                  data-task-id={task.id}
                  ref={menuOpen ? menuRootRef : undefined}
                  className={`ws-task-row ${task.id === activeTaskId ? "active" : ""} ${menuOpen ? "menu-open" : ""}`}
                >
                  <button
                    className="ws-task"
                    onClick={() => navigate(`/tasks/${task.id}`)}
                    title={[task.title, context, fmtDateTime(stamp)].filter(Boolean).join("\n")}
                    aria-current={task.id === activeTaskId ? "page" : undefined}
                  >
                    <span className="ws-task-title">{task.title}</span>
                    {context && <span className="ws-task-context">{context}</span>}
                  </button>
                  {isPinned && (
                    <span className="ws-pin" title={t("sidebar.pinned")}>
                      <Icon name="star" size={12} />
                    </span>
                  )}
                  <span className="ws-task-time">{fmtRelative(t, stamp, { compact: true })}</span>
                  <button
                    className="ws-task-more"
                    aria-label={t("sidebar.rowActions")}
                    title={t("sidebar.rowActions")}
                    onClick={() => setMenuTaskId((open) => (open === task.id ? null : task.id))}
                  >
                    <Icon name="more" size={14} />
                  </button>
                  {menuOpen && (
                    <div className="ws-task-menu" role="menu">
                      {group.inboxStatus && group.inboxStatus !== "running" && INBOX_ACTIONS
                        .filter((state) => state !== group.inboxStatus)
                        .map((state) => (
                          <button key={state} role="menuitem" disabled={movingTaskId !== null}
                            data-inbox-action={state} onClick={() => void moveInInbox(task, state)}>
                            {t(`sidebar.inbox.move.${state}`)}
                          </button>
                        ))}
                      <button role="menuitem" onClick={() => { setMenuTaskId(null); togglePinned(task.id); }}>
                        <Icon name="star" size={13} />
                        {isPinned ? t("sidebar.unpin") : t("sidebar.pin")}
                      </button>
                      <button role="menuitem" onClick={() => { setMenuTaskId(null); setRenaming(task); setRenameDraft(task.title); }}>
                        <Icon name="edit" size={13} />
                        {t("sidebar.rename")}
                      </button>
                      <button role="menuitem" onClick={() => void copyId(task.id)}>
                        <Icon name="close" size={13} />
                        {t("sidebar.copyId")}
                      </button>
                      <button
                        role="menuitem"
                        className="danger"
                        onClick={() => {
                          setMenuTaskId(null);
                          setConfirmDeleteTask(task);
                        }}
                      >
                        <Icon name="trash" size={13} />
                        {t("sidebar.delete")}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            {!isCollapsed && hidden > 0 && (
              <button
                className="ws-more"
                onClick={() => setShown((prev) => ({ ...prev, [group.key]: limit + EXPAND_STEP }))}
              >
                {t("sidebar.expandRest").replace("{n}", String(Math.min(hidden, EXPAND_STEP)))}
                {hidden > EXPAND_STEP ? ` (${hidden})` : ""}
              </button>
            )}
            {!isCollapsed && hidden === 0 && group.tasks.length > INITIAL_VISIBLE && (
              <button className="ws-more" onClick={() => setShown((prev) => ({ ...prev, [group.key]: INITIAL_VISIBLE }))}>
                {t("sidebar.collapseRest")}
              </button>
            )}
          </section>
        );
      })}

      {renamingGroup && (
        <div className="ws-rename" role="dialog" aria-modal="true" aria-label={t("sidebar.renameWorkspace")}>
          <label className="ws-rename-label">{t("sidebar.renameWorkspaceTitle")}</label>
          <input
            autoFocus
            value={groupRenameDraft}
            onChange={(e) => setGroupRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitGroupRename();
              if (e.key === "Escape") setRenamingGroup(null);
            }}
          />
          <div className="ws-rename-actions">
            <button onClick={() => setRenamingGroup(null)}>{t("sidebar.cancel")}</button>
            <button className="primary" disabled={!groupRenameDraft.trim()} onClick={() => void submitGroupRename()}>
              {t("sidebar.save")}
            </button>
          </div>
        </div>
      )}

      {confirmDeleteTask && (
        <div
          className="ws-rename"
          role="dialog"
          aria-modal="true"
          aria-label={t("sidebar.delete")}
        >
          <p className="ws-rename-label">
            {t("sidebar.deleteConfirm").replace("{title}", confirmDeleteTask.title)}
          </p>
          <div className="ws-rename-actions">
            <button onClick={() => setConfirmDeleteTask(null)}>{t("sidebar.cancel")}</button>
            <button className="danger" onClick={() => void removeTask(confirmDeleteTask.id)}>
              {t("sidebar.delete")}
            </button>
          </div>
        </div>
      )}

      {confirmDeleteGroup && (
        <div className="ws-rename" role="dialog" aria-modal="true" aria-label={t("sidebar.deleteWorkspace")}>
          <p className="ws-rename-label">
            {t("sidebar.deleteWorkspaceConfirm")
              .replace("{name}", confirmDeleteGroup.label)
              .replace("{n}", String(confirmDeleteGroup.tasks.filter((x) => x.workspaceId === confirmDeleteGroup.key).length))}
          </p>
          <div className="ws-rename-actions">
            <button onClick={() => setConfirmDeleteGroup(null)}>{t("sidebar.cancel")}</button>
            <button className="danger" onClick={() => void removeGroup(confirmDeleteGroup)}>
              {t("sidebar.deleteWorkspace")}
            </button>
          </div>
        </div>
      )}

      {renaming && (
        <div className="ws-rename" role="dialog" aria-modal="true" aria-label={t("sidebar.rename")}>
          <label className="ws-rename-label">{t("sidebar.renameTitle")}</label>
          <input
            autoFocus
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitRename();
              if (e.key === "Escape") setRenaming(null);
            }}
          />
          <div className="ws-rename-actions">
            <button onClick={() => setRenaming(null)}>{t("sidebar.cancel")}</button>
            <button className="primary" disabled={!renameDraft.trim()} onClick={() => void submitRename()}>
              {t("sidebar.save")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
