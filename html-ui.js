// 原生 HTML 看板：通过 Rune Embeds + ui.embed 渲染，结构与配色对齐 Deepseek 原型。
// 插件宿主 → 页面：opencode:message CustomEvent（携带 __butlerState）
// 页面 → 插件宿主：把交互事件压入 window.__butlerQueue，由插件侧 EvalAsync 定期取走

const HTML_CSS = `
:root {
  --bg: #f7f6f2;
  --card: #ffffff;
  --line: #e8e5de;
  --line-soft: #f0ede7;
  --ink: #1e2421;
  --ink-2: #57605a;
  --ink-3: #8c948e;
  --accent: #0f766e;
  --accent-soft: #e6f4f1;
  --success: #15803d;
  --success-soft: #e7f6ec;
  --warn: #b45309;
  --warn-soft: #fef3c7;
  --danger: #b91c1c;
  --danger-soft: #fee2e2;
  --info: #1d4ed8;
  --info-soft: #dbeafe;
  --planned: #64748b;
  --planned-soft: #eef2f6;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif;
  font-size: 13px; line-height: 1.5; -webkit-font-smoothing: antialiased; }
button, input { font: inherit; color: inherit; }
button { cursor: pointer; }
.app { padding: 20px 22px; display: flex; flex-direction: column; gap: 14px; min-height: 100vh; }
.row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.spacer { flex: 1; min-width: 0; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 11px; padding: 15px 16px; }
.section-title { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; min-width: 0; }
.bar { width: 3px; border-radius: 2px; flex: none; align-self: stretch; min-height: 14px; }
.note { color: var(--ink-3); font-size: 11px; }

.header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.header h1 { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: -0.01em; }
.date-pill { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 6px;
  background: var(--accent-soft); color: var(--accent); font-size: 11px; font-weight: 500; white-space: nowrap; }
.subtitle { color: var(--ink-2); font-size: 12px; margin-top: 3px; }
.actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.btn { border: 1px solid var(--line); background: var(--card); color: var(--ink-2);
  border-radius: 7px; padding: 5px 11px; font-size: 12px; white-space: nowrap; transition: background .12s, border-color .12s; }
.btn:hover { background: var(--bg); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 500; }
.btn.primary:hover { filter: brightness(1.06); }
.btn.active { background: var(--accent-soft); border-color: var(--accent-soft); color: var(--accent); }
.btn.sm { padding: 4px 9px; font-size: 11px; }

.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.kpi { display: flex; align-items: stretch; gap: 10px; }
.kpi .bar { width: 4px; min-height: 44px; }
.kpi-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.kpi-label { color: var(--ink-2); font-size: 12px; }
.kpi-value { font-size: 26px; font-weight: 650; line-height: 1.15; font-variant-numeric: tabular-nums; }
.kpi-sub { color: var(--ink-3); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kpi-badge { width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center;
  font-size: 14px; font-weight: 600; flex: none; }

.analytics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.analytics > .card { display: flex; flex-direction: column; gap: 9px; }
.big-num { font-size: 26px; font-weight: 650; font-variant-numeric: tabular-nums; line-height: 1.1; }
.progress { display: flex; height: 8px; border-radius: 5px; overflow: hidden; background: var(--line-soft); gap: 2px; }
.progress > span { display: block; height: 100%; }
.legend { display: flex; flex-wrap: wrap; gap: 8px 12px; }
.legend-item { display: flex; align-items: center; gap: 5px; font-size: 11px; color: var(--ink-2); }
.dot { width: 6px; height: 6px; border-radius: 3px; flex: none; }
.week-bars { display: flex; align-items: end; gap: 6px; height: 60px; }
.week-day { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 3px; }
.week-day .n { font-size: 10px; color: var(--ink-3); font-variant-numeric: tabular-nums; }
.week-day .col { width: 100%; border-radius: 3px; background: var(--line); min-height: 3px; }
.week-day .lbl { font-size: 10px; color: var(--ink-3); }

.addbar { display: flex; align-items: center; gap: 10px; padding: 8px 12px; }
.addbar .plus { font-size: 17px; color: var(--ink-3); line-height: 1; }
.addbar input { flex: 1; min-width: 0; border: none; outline: none; background: transparent; font-size: 13px; }
.addbar input::placeholder { color: var(--ink-3); }

.main { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 14px; align-items: start; }
.left, .right { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.list-head { display: flex; align-items: center; gap: 8px; padding: 10px 14px; flex-wrap: wrap; }
.chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 5px;
  font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.chip.empty { background: var(--planned-soft); color: var(--ink-3); }
.group-head { display: flex; align-items: center; gap: 8px; padding: 10px 14px; flex-wrap: wrap; }
.group-head .title { font-size: 13px; font-weight: 600; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.todo { display: flex; gap: 10px; padding: 13px 14px; }
.todo .bar { width: 4px; min-height: 100%; }
.todo-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 7px; }
.todo-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.todo-title { flex: 1; min-width: 0; font-size: 13px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.todo-title.done { color: var(--ink-3); font-weight: 400; }
.todo-detail { color: var(--ink-2); font-size: 12px; line-height: 1.5; cursor: pointer;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.todo-meta { display: flex; align-items: center; gap: 8px; min-width: 0; }
.project-chip { padding: 2px 8px; border-radius: 5px; background: var(--bg); color: var(--ink-2); font-size: 11px; white-space: nowrap; }
.session-name { color: var(--ink-3); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.toggle-row { padding: 5px 14px; color: var(--ink-3); font-size: 11px; cursor: pointer; display: flex; align-items: center; gap: 6px; }
.empty-state { text-align: center; padding: 28px 16px; color: var(--ink-3); display: flex; flex-direction: column; gap: 5px; }
.empty-state b { color: var(--ink-2); font-size: 13px; }

.scan-row { display: flex; align-items: center; gap: 8px; padding: 9px 10px; border-radius: 8px; min-width: 0; }
.scan-row.warn { background: var(--warn-soft); }
.scan-row.danger { background: var(--danger-soft); }
.scan-row .title { flex: 1; min-width: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.report-row { display: flex; align-items: center; gap: 8px; min-height: 30px; cursor: pointer; }
.report-tag { width: 22px; height: 20px; border-radius: 5px; background: var(--accent-soft); color: var(--accent);
  display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 600; flex: none; }
.report-row .title { flex: 1; min-width: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.done-row { display: flex; align-items: center; gap: 6px; min-height: 28px; }
.done-row .check { color: var(--success); flex: none; }
.done-row .title { flex: 1; min-width: 0; font-size: 12px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.footer { text-align: right; color: var(--ink-3); font-size: 11px; padding: 6px 2px 2px; }
.muted { color: var(--ink-3); }
.hidden { display: none !important; }
a.link { color: var(--accent); text-decoration: none; font-size: 11px; }

@media (max-width: 900px) {
  .main { grid-template-columns: minmax(0, 1fr); }
  .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .analytics { grid-template-columns: minmax(0, 1fr); }
}
`;

const HTML_SCRIPT = `
window.__butlerState = window.__butlerInitial || null;
window.__butlerQueue = [];
window.__butlerEmit = function (ev) { window.__butlerQueue.push(ev); };
window.__butlerDrain = function () { var q = window.__butlerQueue; window.__butlerQueue = []; return q; };
window.addEventListener("opencode:message", function (ev) {
  var d = ev && ev.detail;
  if (d && d.__butlerState) { window.__butlerState = d.__butlerState; renderButler(); }
});

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
  });
}
function act(type, extra) {
  var ev = Object.assign({ type: type }, extra || {});
  window.__butlerEmit(ev);
}
var STATUS_TOKENS = {
  planned: ["--planned", "--planned-soft"],
  active: ["--info", "--info-soft"],
  review: ["--warn", "--warn-soft"],
  blocked: ["--danger", "--danger-soft"],
  done: ["--success", "--success-soft"]
};
function tagColor(status) { return "var(" + (STATUS_TOKENS[status] || STATUS_TOKENS.planned)[0] + ")"; }
function tagBg(status) { return "var(" + (STATUS_TOKENS[status] || STATUS_TOKENS.planned)[1] + ")"; }

function scanRow(item) {
  var isFailed = item.outcome === "failed";
  var cls = isFailed ? "danger" : item.outcome ? "warn" : "";
  var mark = item.outcome === "failed" ? "✗" : item.outcome === "unknown" ? "?" : "▶";
  return '<div class="scan-row ' + cls + '">'
    + '<span style="color:' + (isFailed ? "var(--danger)" : item.outcome ? "var(--warn)" : "var(--info)") + '">' + mark + '</span>'
    + '<span class="title" title="' + esc(item.title) + '">' + esc(item.title) + '</span>'
    + (item.repo ? '<span class="note">' + esc(item.repo) + '</span>' : '')
    + '<span class="note">' + esc(item.rel) + '</span>'
    + '<button class="btn sm" data-act="openSession" data-id="' + esc(item.id) + '">打开</button>'
    + (item.outcome ? '<button class="btn sm" data-act="ackSession" data-id="' + esc(item.id) + '">忽略</button>' : '')
    + '</div>';
}

function todoCard(t) {
  var status = t.status;
  var color = tagColor(status);
  var bg = tagBg(status);
  var meta = [t.project, t.sessionTitle, t.replies ? t.replies + " 回复" : ""].filter(Boolean).join(" · ");
  return '<div class="card todo">'
    + '<div class="bar" style="background:' + color + '"></div>'
    + '<div class="todo-body">'
    + '  <div class="todo-top">'
    + '    <span class="chip" style="background:' + bg + ';color:' + color + '">' + esc(t.statusLabel) + '</span>'
    + '    <span class="todo-title ' + (t.open ? "" : "done") + '" data-act="detail" data-id="' + esc(t.id) + '" title="' + esc(t.title) + '">' + esc(t.title) + '</span>'
    + (t.pendingForm ? '<span class="chip" style="background:var(--warn-soft);color:var(--warn)">待回答</span>' : '')
    + (t.links ? '<span class="note">链接 ' + t.links + '</span>' : '')
    + (t.attachments ? '<span class="note">附件 ' + t.attachments + '</span>' : '')
    + '    <span class="note">' + esc(t.rel) + '</span>'
    + '  </div>'
    + (t.detail ? '<div class="todo-detail" data-act="detail" data-id="' + esc(t.id) + '">' + esc(t.detail) + '</div>' : '')
    + '  <div class="todo-meta">'
    + (t.project ? '<span class="project-chip">' + esc(t.project) + '</span>' : '')
    + '    <span class="session-name">' + esc(meta) + '</span>'
    + (t.open ? '<button class="btn sm primary" data-act="confirmDone" data-id="' + esc(t.id) + '">确认通过</button>' : '')
    + '    <button class="btn sm" data-act="detail" data-id="' + esc(t.id) + '">详情</button>'
    + '  </div>'
    + '</div></div>';
}

function groupBlock(g) {
  var color = g.kind === "status" ? tagColor(g.status) : (g.openCount ? "var(--accent)" : "var(--success)");
  var parts = ['<div class="card group-head">'
    + '<div class="bar" style="background:' + color + ';min-height:14px"></div>'
    + '<span class="title">' + esc(g.title) + '</span>'
    + (g.sub ? '<span class="note">' + esc(g.sub) + '</span>' : '')
    + '<span class="chip" style="background:var(--accent-soft);color:' + (g.openCount ? "var(--accent)" : "var(--ink-3)") + '">' + g.openCount + ' 待验收</span>'
    + (g.doneCount ? '<span class="chip" style="background:var(--success-soft);color:var(--success)">' + g.doneCount + ' 完成</span>' : '')
    + '</div>'];
  for (var i = 0; i < g.open.length; i++) parts.push(todoCard(g.open[i]));
  if (g.doneCount) {
    parts.push('<div class="toggle-row" data-act="toggleGroupDone" data-id="' + esc(g.key) + '">'
      + (g.expanded ? '▾' : '▸') + ' ' + g.doneCount + ' 已完成 <span class="spacer"></span>' + (g.expanded ? '收起' : '展开') + '</div>');
    if (g.expanded) for (var j = 0; j < g.done.length; j++) parts.push(todoCard(g.done[j]));
  }
  return parts.join("");
}

function kpiCard(cfg) {
  return '<div class="card kpi">'
    + '<div class="bar" style="background:' + (cfg.active ? cfg.color : "var(--planned)") + '"></div>'
    + '<div class="kpi-body">'
    + '  <div class="kpi-label">' + esc(cfg.label) + '</div>'
    + '  <div class="kpi-value" style="color:' + (cfg.active ? cfg.color : "var(--ink)") + '">' + esc(cfg.value) + '</div>'
    + '  <div class="kpi-sub">' + esc(cfg.sub) + '</div>'
    + '</div>'
    + '<div class="kpi-badge" style="background:' + cfg.bg + ';color:' + (cfg.active ? cfg.color : "var(--ink-3)") + '">' + esc(cfg.symbol) + '</div>'
    + '</div>';
}

function renderButler() {
  var s = window.__butlerState;
  if (!s) return;
  var st = s.stats;
  var html = '<div class="app">';

  html += '<div class="header"><div>'
    + '<div class="row"><h1>管家 · 待验收工作台</h1><span class="date-pill">' + esc(s.dateText) + '</span></div>'
    + '<div class="subtitle">集中收口 Agent 交付与待确认事项</div></div>'
    + '<div class="actions">'
    + '<button class="btn" data-act="refresh">刷新</button>'
    + '<button class="btn" data-act="settings">设置</button>'
    + '<button class="btn ' + (s.butlerActive ? "primary" : "") + '" data-act="setButler">' + (s.butlerActive ? "管家 ✓" : "设为管家") + '</button>'
    + '<button class="btn ' + (s.pinned ? "active" : "") + '" data-act="togglePin">' + (s.pinned ? "跟随 ✓" : "跟随") + '</button>'
    + '<button class="btn ' + (s.currentExempt ? "active" : "") + '" data-act="toggleExempt">' + (s.currentExempt ? "豁免 ✓" : "豁免") + '</button>'
    + '</div></div>';

  html += '<div class="kpis">'
    + kpiCard({ label: "待验收", value: st.open, sub: st.addedToday ? "今日新增 " + st.addedToday : "全部清空", color: "var(--accent)", active: true, symbol: "✓", bg: "var(--success-soft)" })
    + kpiCard({ label: "进行中", value: st.active, sub: st.active ? "任务正在执行" : "无进行中任务", color: "var(--info)", active: !!st.active, symbol: "◷", bg: "var(--info-soft)" })
    + kpiCard({ label: "待确认", value: st.review, sub: st.review ? "等你验收或回答" : "无需确认", color: "var(--warn)", active: !!st.review, symbol: "◎", bg: "var(--warn-soft)" })
    + kpiCard({ label: "需关注", value: st.attention, sub: st.attention ? "见会话动态" : "状态正常", color: "var(--danger)", active: !!st.attention, symbol: "!", bg: "var(--danger-soft)" })
    + '</div>';

  html += '<div class="analytics">'
    + '<div class="card">'
    + '  <div class="section-title"><div class="bar" style="background:var(--success)"></div>完成进度<span class="spacer"></span><span class="note">' + st.doneCount + ' / ' + st.total + '</span></div>'
    + '  <div class="row"><span class="big-num" style="color:var(--success)">' + s.progressPct + '%</span><span class="muted">完成率</span><span class="spacer"></span><span class="note">剩余 ' + st.open + ' 项</span></div>'
    + '  <div class="progress">' + s.progressSegments + '</div>'
    + '  <div class="row"><span class="note">' + (st.doneToday ? "今日完成 " + st.doneToday + " 项" : "今日暂无完成") + '</span><span class="spacer"></span><span class="note">进行中 ' + st.active + ' · 待确认 ' + st.review + '</span></div>'
    + '</div>'
    + '<div class="card">'
    + '  <div class="section-title"><div class="bar" style="background:var(--accent)"></div>状态分布<span class="spacer"></span><span class="note">共 ' + st.total + '</span></div>'
    + '  <div class="progress">' + s.statusSegments + '</div>'
    + '  <div class="legend">' + s.legend + '</div>'
    + '</div>'
    + '<div class="card">'
    + '  <div class="section-title"><div class="bar" style="background:var(--success)"></div>近 7 日完成<span class="spacer"></span><span class="note">共 ' + s.weekTotal + ' 项</span></div>'
    + '  <div class="week-bars">' + s.weekBars + '</div>'
    + '</div></div>';

  html += '<div class="card addbar"><span class="plus">+</span>'
    + '<input id="butler-new" placeholder="新增事项标题（回车添加，默认「计划」状态）" />'
    + '<button class="btn primary" data-act="add">添加</button></div>';

  html += '<div class="main"><div class="left">';
  html += '<div class="card list-head"><div class="bar" style="background:var(--accent);min-height:14px"></div>'
    + '<b>待验收清单</b>'
    + '<span class="chip" style="background:var(--accent-soft);color:var(--accent)">' + st.open + '</span>'
    + s.statusChips
    + '<span class="spacer"></span>'
    + '<button class="btn sm" data-act="groupMode">' + esc(s.modeLabel) + '</button></div>';

  if (!s.groups.length) {
    html += '<div class="card empty-state"><b>暂无待验收事项</b><span>在这里添加，或让管家 agent 通过 butler_add 工具自动维护</span></div>';
  } else {
    for (var i = 0; i < s.groups.length; i++) html += groupBlock(s.groups[i]);
    if (s.clearedCount) {
      html += '<div class="toggle-row" data-act="toggleCleared">' + (s.showCleared ? "▾" : "▸")
        + ' 已清空 · ' + s.clearedCount + '<span class="spacer"></span>' + (s.showCleared ? "收起" : "展开") + '</div>';
      if (s.showCleared) for (var k = 0; k < s.clearedGroups.length; k++) html += groupBlock(s.clearedGroups[k]);
    }
  }
  html += '</div><div class="right">';

  html += '<div class="card"><div class="section-title"><div class="bar" style="background:var(--info)"></div>会话动态'
    + '<span class="spacer"></span><span class="note">' + s.scanCount + '</span></div>'
    + '<div class="note" style="margin:2px 0 8px">' + esc(s.scanHint) + '</div>'
    + s.scanRows + '</div>';

  html += '<div class="card"><div class="section-title"><div class="bar" style="background:var(--accent)"></div>报告'
    + '<span class="spacer"></span><span class="note">定期归档</span></div>'
    + '<div style="display:flex;flex-direction:column;gap:1px;margin-top:6px">' + s.reportRows + '</div>'
    + '<div class="row" style="margin-top:8px">'
    + '<button class="btn sm" data-act="reports">查看全部</button><span class="spacer"></span>'
    + '<button class="btn sm" data-act="daily">+ 日报</button>'
    + '<button class="btn sm" data-act="weekly">+ 周报</button></div></div>';

  if (s.doneRows) {
    html += '<div class="card"><div class="section-title"><div class="bar" style="background:var(--success)"></div>最近完成'
      + '<span class="spacer"></span><span class="note">' + s.doneLabel + '</span></div>'
      + '<div style="display:flex;flex-direction:column;gap:1px;margin-top:6px">' + s.doneRows + '</div>'
      + '<div class="row" style="margin-top:8px"><span class="spacer"></span>'
      + '<button class="btn sm" data-act="doneHistory">历史</button>'
      + '<button class="btn sm" data-act="clearDone">清除全部</button></div></div>';
  }
  html += '</div></div>';
  html += '<div class="footer">' + esc(s.footer) + '</div></div>';
  document.getElementById("butler-root").innerHTML = html;
}

document.addEventListener("click", function (ev) {
  var el = ev.target.closest("[data-act]");
  if (!el) return;
  var type = el.getAttribute("data-act");
  var id = el.getAttribute("data-id");
  if (type === "add") {
    var input = document.getElementById("butler-new");
    var title = input && input.value.trim();
    if (!title) return;
    window.__butlerEmit({ type: "add", title: title });
    if (input) input.value = "";
    return;
  }
  window.__butlerEmit({ type: type, id: id });
});
document.addEventListener("keydown", function (ev) {
  if (ev.key === "Enter" && ev.target && ev.target.id === "butler-new") {
    ev.preventDefault();
    var btn = document.querySelector('[data-act="add"]');
    if (btn) btn.click();
  }
});
`;

function createHtmlDocument(initialState) {
    const safe = JSON.stringify(initialState || {}).replace(/</g, "\\u003c");
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${HTML_CSS}</style></head>`
        + `<body><div id="butler-root"></div>`
        + `<script>window.__butlerInitial = ${safe};</script>`
        + `<script>${HTML_SCRIPT}\nrenderButler();</script></body></html>`;
    return { html, css: HTML_CSS };
}

module.exports = { createHtmlDocument };
