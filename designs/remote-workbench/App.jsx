import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import mark from "./mark.svg";

const icons = {
  terminal: "M5 7l4 4-4 4m8 2h6",
  mac: "M4 4h16v13H4z M2 20h20",
  mini: "M5 5h14q3 0 3 3v8q0 3-3 3H5q-3 0-3-3V8q0-3 3-3z M6 15h.1 M16 15h2",
  plus: "M12 5v14M5 12h14",
  check: "M4 12l5 5L20 6",
  up: "M5 11l7-7 7 7M12 4v16",
  folder: "M3 6h6l2 2h10v11H3z",
  gear: "M3 7h9m4 0h5M3 17h5m4 0h9M16 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M12 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  arrow: "M9 6l6 6-6 6",
  back: "M19 12H5m6 6-6-6 6-6",
  close: "M6 6l12 12M6 18L18 6",
  down: "M6 9l6 6 6-6",
  signal: "M4 19v-2m5 2v-6m5 6V9m5 10V5",
  reload: "M4 10a8 8 0 1 1 1 7M4 4v6h6",
  link: "M9 15l6-6M10 7l2-2a5 5 0 0 1 7 7l-2 2M14 17l-2 2a5 5 0 0 1-7-7l2-2",
  phone: "M7 2h10q1 0 1 2v16q0 2-1 2H7q-1 0-1-2V4q0-2 1-2zM11 19h2",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3",
};
function I({ n, size = 17 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={icons[n]} />
    </svg>
  );
}
const hosts = ["Mac mini", "MacBook Air"];
const initial = [
  {
    ws: "agent-fabric",
    title: "验证看板终端断线恢复",
    agent: "Codex",
    msg: "检查中继重启后能否接回原终端，保留原来的进程。",
    body: "已记录终端进程号和断线前的输出。正在重启测试中继，恢复连接后会对比两次的进程号。",
    status: "运行中",
    time: "刚刚",
  },
  {
    ws: "agent-fabric",
    title: "检查侧栏导航",
    agent: "Claude Code",
    msg: "确认侧栏收起时点击 Logo 不会跳回任务列表。",
    body: "展开和收起两种状态都已验证。点击图标后，当前会话保持打开。",
    status: "已完成",
    time: "18 分钟前",
  },
  {
    ws: "code-vision",
    title: "排查分支列表加载失败",
    agent: "Codex",
    msg: "检查本地分支列表加载逻辑。",
    body: "请求返回了 400。请先在主机确认仓库和账号，再决定是否重新运行。",
    status: "失败",
    time: "1 小时前",
  },
  {
    ws: "bruce-go",
    title: "梳理只读搜索流程",
    agent: "Pi",
    msg: "搜索结果在哪里截断？",
    body: "搜索结果在工具返回前按文件数和字节数截断。",
    status: "已完成",
    time: "昨天",
    local: true,
  },
];
function Status({ value }) {
  return (
    <span
      className={
        "status " +
        (value === "已完成" || value === "已连接"
          ? "green"
          : value === "运行中"
            ? "blue"
            : value === "失败"
              ? "red"
              : "")
      }
    >
      <i />
      {value}
    </span>
  );
}
function App() {
  const [view, setView] = useState(0),
    [local, setLocal] = useState(false),
    [menu, setMenu] = useState(false),
    [dialog, setDialog] = useState("");
  const [paired, setPaired] = useState(true),
    [offline, setOffline] = useState(false),
    [phone, setPhoneTask] = useState(null);
  const [snapshot, setSnapshot] = useState(initial),
    [records, setRecords] = useState(initial),
    [curr, setSelected] = useState([1, 3]),
    [draft, setDraft] = useState({}),
    [msg, setMessage] = useState("");
  const [ws, setWorkspace] = useState("agent-fabric"),
    [clock, setSeconds] = useState(900),
    [epoch, setNoticeId] = useState(0);
  const tasks =
    offline && view !== 1
      ? snapshot
          .map((t, i) => (t.local ? records[i] : t))
          .concat(records.slice(snapshot.length))
      : records;
  const host = hosts[+local],
    id = view === 2 ? phone : curr[+local],
    task = tasks[id],
    disabled = !local && (offline || !paired);
  const key = (view === 2 ? "phone" : host) + id,
    input = draft[key] || "";
  const note = (text) => {
    setMessage(text);
    setNoticeId((x) => x + 1);
  };
  useEffect(() => {
    const timer = setTimeout(() => setMessage(""), 2800);
    return () => clearTimeout(timer);
  }, [epoch]);
  useEffect(() => {
    if (!["invite", "confirm"].includes(dialog)) return;
    const t = setInterval(() => setSeconds((n) => Math.max(0, n - 1)), 1000);
    return () => clearInterval(t);
  }, [dialog]);
  useEffect(() => {
    function esc(e) {
      if (e.key === "Escape") {
        setMenu(false);
        setDialog("");
      }
    }
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);
  function goto(v) {
    setView(v);
    setMenu(false);
    setDialog("");
    setMessage("");
    if (v === 2) setPhoneTask(null);
  }
  function select(i) {
    if (view === 2) setPhoneTask(i);
    else setSelected(curr.map((x, j) => (j === +local ? i : x)));
    setMenu(false);
  }
  function changeHost(to) {
    goto(0);
    setLocal(to);
    if (!to && !paired) setDialog("unpaired");
  }
  function patch(changes) {
    setRecords(records.map((x, i) => (i === id ? { ...x, ...changes } : x)));
  }
  function submit(e) {
    e.preventDefault();
    if (!input.trim() || disabled || task?.status === "运行中") return;
    const changes = {
      msg: input.trim(),
      body: "已收到指令，正在准备工作区。",
      status: "运行中",
      time: "刚刚",
    };
    if (task)
      patch({
        ...changes,
        prev: [
          ...(task.prev || []),
          {
            msg: task.msg,
            body: task.body,
            agent: task.agent,
            time: task.time,
          },
        ],
      });
    else {
      setRecords([
        ...records,
        {
          ...changes,
          local,
          ws: local ? "bruce-go" : ws,
          title: input.trim().slice(0, 18),
          agent: "Codex",
        },
      ]);
      select(tasks.length);
    }
    setDraft({ ...draft, [key]: "" });
    note(host + " 已接收 · 演示数据");
  }
  function reconnect() {
    setOffline(false);
    note("已重新连接 Mac mini，已同步原任务的最新状态。");
  }
  function interrupt() {
    setSnapshot(records);
    setOffline(true);
    setMenu(false);
    setDialog("");
  }
  const status = (x) => (offline && !x.local ? "上次 · " + x.status : x.status);
  const bar = (
    <header>
      <div className="identity">
        <I n="mac" size={19} /> <small>远程访问 · 交互原型</small>
      </div>
      <nav>
        {["Air 工作台", "Mac mini 主机", "手机跟进"].map((x, i) => (
          <button key={i} aria-pressed={view === i} onClick={() => goto(i)}>
            {x}
          </button>
        ))}
      </nav>
      <div className="tools">
        <button disabled={!paired} onClick={offline ? reconnect : interrupt}>
          <I n="signal" />
          {offline ? "模拟恢复" : "模拟断线"}
        </button>
        <button
          onClick={() => location.reload()}
          title="重置演示"
          aria-label="重置演示"
        >
          <I n="reload" />
        </button>
      </div>
    </header>
  );
  const picker = (
    <div className="picker">
      <button
        className="host"
        onClick={() => setMenu(!menu)}
        aria-expanded={menu}
      >
        <I n={local ? "mac" : "mini"} size={20} />
        <span>
          <b>{host}</b>
          <small>
            {local
              ? "本机"
              : !paired
                ? "未配对"
                : offline
                  ? "远程 · 连接中断"
                  : "远程 · 已连接"}
          </small>
        </span>
        <I n="down" />
      </button>
      {menu && (
        <div className="list">
          <small>打开工作台</small>
          {hosts.map((name, i) => (
            <button key={name} onClick={() => changeHost(!!i)}>
              <I n={i ? "mac" : "mini"} />
              {name} <small>{i ? "本机" : paired ? "远程" : "未配对"}</small>
              {+local === i && <I n="check" />}
            </button>
          ))}
          <hr />
          <button onClick={() => goto(1)}>
            <I n="gear" />
            查看主机端设置
          </button>
          <div className="compact">
            <hr />
            <button disabled={disabled} onClick={() => select(-1)}>
              <I n="plus" />
              新会话
            </button>
            {!disabled &&
              tasks.map(
                (x, i) =>
                  !!x.local === local && (
                    <button key={i} onClick={() => select(i)}>
                      {x.title}
                    </button>
                  ),
              )}
          </div>
        </div>
      )}
    </div>
  );
  const rail = (
    <aside>
      <div className="brand">
        <img src={mark} alt="" />
        AgentFabric
      </div>
      <button className="new" disabled={disabled} onClick={() => select(-1)}>
        <I n="plus" />
        新会话
      </button>
      <div className="tree" hidden={!local && !paired}>
        <b>工作区</b>
        {[
          ...new Set(tasks.filter((t) => !!t.local === local).map((t) => t.ws)),
        ].map((w) => (
          <div key={w}>
            <div className="folder">
              <I n="folder" />
              {w}
            </div>
            {tasks.map(
              (x, i) =>
                x.ws === w &&
                !!x.local === local && (
                  <button
                    key={i}
                    className={i === id ? "current" : ""}
                    onClick={() => select(i)}
                  >
                    <span>{x.title}</span>
                    {x.status === "运行中" && <i />}
                  </button>
                ),
            )}
          </div>
        ))}
      </div>
      {picker}
    </aside>
  );
  const banner = disabled && (
    <div className="alert">
      <span>
        <b>{paired ? "与 Mac mini 的连接已中断" : "此 Mac 的访问权限已撤销"}</b>
        <small>
          {paired
            ? "显示上次同步的内容。已接收的任务不会因断线停止。"
            : "重新配对后才能打开主机工作台。"}
        </small>
      </span>
      <button onClick={paired ? reconnect : () => goto(1)}>
        {paired ? "重新连接" : "查看主机端"}
      </button>
    </div>
  );
  useEffect(() => {
    const el = document.querySelector("article .thread");
    if (el) el.scrollTop = el.scrollHeight;
  }, [task?.msg, id, view]);
  const thread = (
    <div className="thread" key={id}>
      {task ? (
        <>
          {[...(task.prev || []), task].map((t, i) => (
            <React.Fragment key={i}>
              <div className="bubble">{t.msg}</div>
              <div className="row">
                <b>{t.agent}</b>
                <small>
                  {view === 2 || !local ? "Mac mini" : host} · {t.time}
                </small>
              </div>
              <p>{t.body}</p>
            </React.Fragment>
          ))}
          {task.title === initial[0].title && !task.prev && (
            <details open>
              <summary>终端恢复测试</summary>
              <div className="log">
                <div>
                  <I n="check" />
                  已连接测试终端 <code>PID 4281</code>
                </div>
                <div>
                  <I n="check" />
                  已保存断线前的输出
                </div>
                <div>
                  <I n="terminal" />
                  {task.status === "已停止"
                    ? "测试已停止"
                    : task.status === "已完成"
                      ? "已恢复原终端"
                      : "等待重新连接测试中继"}
                </div>
              </div>
            </details>
          )}
          <div className="progress">
            <Status value={status(task)} />
            {view === 0 && task.status === "运行中" && (
              <button disabled={disabled} onClick={() => setDialog("stop")}>
                停止运行
              </button>
            )}
          </div>
        </>
      ) : (
        <h1>新建任务</h1>
      )}
    </div>
  );
  const composer = (
    <form onSubmit={submit}>
      <textarea
        rows="2"
        value={input}
        disabled={task?.status === "运行中"}
        placeholder={
          task?.status === "运行中"
            ? "运行结束后可继续对话"
            : disabled
              ? "可保留草稿，恢复连接后再发送"
              : task
                ? "继续这段对话…"
                : "描述这个任务…"
        }
        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
      />
      <div className="row">
        <I n={local ? "mac" : "mini"} />
        <b>{host} 执行</b>
        <span className="sep">/</span>
        {task ? (
          task.ws
        ) : (
          <select
            aria-label="工作区"
            value={local ? "bruce-go" : ws}
            onChange={(e) => setWorkspace(e.target.value)}
          >
            {(local ? ["bruce-go"] : ["agent-fabric", "code-vision"]).map(
              (x) => (
                <option key={x}>{x}</option>
              ),
            )}
          </select>
        )}
        <small>{task?.agent || "Codex"}</small>
        <button
          className="send"
          aria-label="发送"
          disabled={disabled || !input.trim() || task?.status === "运行中"}
        >
          <I n="up" />
        </button>
      </div>
    </form>
  );
  const desk = (
    <section className="shell" data-screen-label="MacBook Air 工作台">
      {rail}
      <main onClick={() => setMenu(false)}>
        <div className="title">
          <button
            onClick={(e) => {
              e.stopPropagation();
              setMenu(!menu);
            }}
          >
            <I n={local ? "mac" : "mini"} />
            {host}
            <I n="down" size={13} />
          </button>
          <button
            className="compact"
            disabled={disabled}
            aria-label="新会话"
            onClick={() => select(-1)}
          >
            <I n="plus" />
          </button>
          <span className="sep">/</span>
          <b>{!local && !paired ? "工作台已锁定" : task?.title || "新会话"}</b>
          {!local && (
            <button className="connection" onClick={() => setDialog("info")}>
              <Status
                value={disabled ? (paired ? "连接中断" : "未配对") : "已连接"}
              />
              {!disabled && "32 ms"}
            </button>
          )}
        </div>
        {banner}
        {!local && !paired ? (
          <div className="blank">工作台已锁定</div>
        ) : (
          <article>
            {thread}
            {composer}
          </article>
        )}
      </main>
    </section>
  );
  const config = (
    <section className="config" data-screen-label="Mac mini 主机端">
      <div className="row">
        <I n="mini" size={23} />
        <b>Mac mini</b>
        <small>主机本地设置</small>
      </div>
      <h1>远程访问</h1>
      <div className="path">
        <div>
          <I n="mac" size={34} />
          <b>MacBook Air</b>
          <small>输入和显示</small>
        </div>
        <hr />
        <div>
          <I n="link" size={28} />
          <b>自建 Relay</b>
          <small>转发桌面流量</small>
        </div>
        <hr />
        <div>
          <I n="mini" size={34} />
          <b>Mac mini</b>
          <small>存储会话和执行 Agent</small>
        </div>
      </div>
      <div className="item">
        <span>
          <b>桌面连接</b>
          <small>relay.example.com · 桌面端到主机加密</small>
        </span>
        <Status
          value={!paired ? "等待配对" : offline ? "连接中断" : "已连接"}
        />
      </div>
      <div className="item">
        <span>
          <b>{paired ? "MacBook Air" : "配对一台 Mac"}</b>
          <small>
            {paired
              ? "完整工作台权限，包含终端和主机设置。"
              : "生成一次性邀请，在 Air 上核对主机身份。"}
          </small>
        </span>
        {paired ? (
          <button className="red" onClick={() => setDialog("revoke")}>
            撤销访问
          </button>
        ) : (
          <button
            className="primary"
            onClick={() => {
              setSeconds(900);
              setDialog("invite");
            }}
          >
            生成配对码
          </button>
        )}
      </div>
      <div className="item">
        <span>
          <b>手机浏览器</b>
          <small>只读 · 仅 agent-fabric 工作区 · 仅限可信中继</small>
        </span>
        <button onClick={() => goto(2)}>查看手机端</button>
      </div>
      <h2>保存在 Mac mini 的会话</h2>
      {[...tasks].map(
        (x, i) =>
          !x.local && (
            <div key={i} className="item">
              <span>
                <b>{x.title}</b>
                <small>
                  {x.agent} · {x.ws} · {x.msg}
                </small>
              </span>
              <Status value={x.status} />
              {x.status === "运行中" && (
                <button
                  onClick={() => {
                    setRecords(
                      records.map((v, j) =>
                        j === i
                          ? {
                              ...v,
                              status: "已完成",
                              body:
                                i === 0 && !x.prev
                                  ? "重连后进程号仍为 4281。原终端已恢复，测试通过。"
                                  : "本轮任务已在 Mac mini 完成。",
                            }
                          : v,
                      ),
                    );
                    note("本轮已在 Mac mini 完成");
                  }}
                >
                  模拟完成
                </button>
              )}
            </div>
          ),
      )}
    </section>
  );
  const mobile = (
    <section className="mobile" data-screen-label="手机只读跟进">
      <div className="phone">
        <div className="item">
          <b>Mac mini</b>
          <Status value={offline ? "连接中断" : "已连接"} />
        </div>
        {phone === null ? (
          <>
            <h1>任务进度</h1>
            <small>agent-fabric · 只读</small>
            {tasks.map(
              (x, i) =>
                !x.local &&
                x.ws === "agent-fabric" && (
                  <button
                    className="item"
                    key={i}
                    onClick={() => setPhoneTask(i)}
                  >
                    <span>
                      <b>{x.title}</b>
                      <small>
                        {x.agent} · {x.time}
                      </small>
                      <Status value={status(x)} />
                    </span>
                    <I n="arrow" />
                  </button>
                ),
            )}
          </>
        ) : (
          <>
            <button onClick={() => setPhoneTask(null)}>
              <I n="back" />
              任务进度
            </button>
            <h2>{task.title}</h2>
            {thread}
          </>
        )}
      </div>
    </section>
  );
  const modal = dialog && (
    <div className="shade" onClick={() => setDialog("")}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          aria-label="关闭"
          className="close"
          onClick={() => setDialog("")}
        >
          <I n="close" />
        </button>
        {dialog === "info" && (
          <>
            <h2>连接详情</h2>
            <p>
              MacBook Air 负责输入和显示。会话记录、项目文件和 Agent 进程都在
              Mac mini 上。
            </p>
            <div className="item">
              <b>桌面连接</b>
              <Status value={disabled ? "不可用" : "已连接"} />
            </div>
            <div className="item">
              中继 <code>relay.example.com</code>
            </div>
            <div className="item">
              主机身份 <span>{paired ? "已配对" : "未配对"}</span>
            </div>
            <p>切回本机工作台不会迁移或停止远程任务。</p>
            <button className="primary" onClick={() => changeHost(true)}>
              返回 Air 本机工作台
            </button>
          </>
        )}
        {dialog === "stop" && (
          <>
            <h2>停止 {host} 上的运行？</h2>
            <p>{task.title}</p>
            <p>已经写入工作区的修改会保留。</p>
            <button
              className="danger"
              onClick={() => {
                patch({
                  status: "已停止",
                  body: "本次运行已停止，工作区改动已保留。",
                });
                setDialog("");
              }}
            >
              停止运行
            </button>
          </>
        )}
        {dialog === "revoke" && (
          <>
            <h2>撤销 MacBook Air 的访问？</h2>
            <p>
              Air 将立即断开，旧凭据失效。已接收的任务继续在 Mac mini
              上运行，手机授权不变。
            </p>
            <button
              className="danger"
              onClick={() => {
                setPaired(false);
                setOffline(false);
                setDialog("");
                setDraft(
                  Object.fromEntries(
                    Object.entries(draft).filter(([k]) =>
                      k.startsWith("MacBook"),
                    ),
                  ),
                );
                note("已撤销 Air 授权，可重新配对。");
              }}
            >
              确认撤销
            </button>
          </>
        )}
        {dialog === "unpaired" && (
          <>
            <h2>等待配对</h2>
            <p>请在 Mac mini 上打开「设置 → 远程访问」，生成一次性邀请。</p>
            <button className="primary" onClick={() => goto(1)}>
              演示主机端设置
            </button>
          </>
        )}
        {dialog === "invite" && (
          <>
            <h2>在 Mac mini 上邀请 Air</h2>
            <p>将一次性配对码复制到自己的 MacBook Air。请勿分享给他人。</p>
            <code className="code">af1.demo…81D2</code>
            <p>
              演示码 · {Math.floor(clock / 60)} 分{" "}
              {String(clock % 60).padStart(2, "0")} 秒后失效
            </p>
            <button
              className="primary"
              disabled={!clock}
              onClick={() => setDialog("confirm")}
            >
              模拟在 Air 上粘贴
            </button>
          </>
        )}
        {dialog === "confirm" && (
          <>
            <h2>在 Air 上连接 Mac mini？</h2>
            <p>relay.example.com · 主机指纹尾号 81D2</p>
            <p>
              这台 Air 将拥有 Mac mini
              的完整工作台权限，包括终端、文件和设置。仅连接你信任的主机。
            </p>
            <button
              className="primary"
              disabled={!clock}
              onClick={() => {
                setPaired(true);
                changeHost(false);
                setDialog("");
                note("已配对，已从 Mac mini 载入会话。");
              }}
            >
              确认并打开工作台
            </button>
          </>
        )}
      </div>
    </div>
  );
  return (
    <>
      {bar}
      <div className="stage">
        {view === 0 ? desk : view === 1 ? config : mobile}
      </div>
      <footer>
        仅模拟交互，不连接真实设备 <span>·</span>{" "}
        {view === 0
          ? "发送消息后，可切到 Mac mini 主机查看"
          : view === 1
            ? "模拟完成任务后，回到 Air 查看同一会话"
            : "只读示例，手机权限独立于 Air"}
      </footer>
      {modal}
      {msg && (
        <div role="status" className="toast">
          {msg}
        </div>
      )}
    </>
  );
}
createRoot(document.getElementById("root")).render(<App />);
