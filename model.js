const PRIORITIES = ["P0", "P1", "P2"];
const PRIORITY_COLOR = { P0: "status-danger", P1: "status-warning", P2: "status-info" };
const TERMINAL_OUTCOMES = ["succeeded", "failed", "interrupted", "cancelled"];

// 任务状态流转：planned → active → review → done，blocked 为受阻挂起
const STATUSES = ["planned", "active", "review", "blocked", "done"];
const STATUS_LABEL = {
    planned: "计划",
    active: "进行中",
    review: "待确认",
    blocked: "阻塞",
    done: "已完成",
};
const STATUS_COLOR = {
    planned: "text-weak",
    active: "status-info",
    review: "status-warning",
    blocked: "status-danger",
    done: "status-success",
};
// 展示排序：进行中的最靠前，其次是等用户动作的
const STATUS_ORDER = { active: 0, review: 1, blocked: 2, planned: 3, done: 4 };

function now() {
    return Date.now();
}

function normalizeLinks(input) {
    if (!Array.isArray(input)) return [];
    const out = [];
    for (const entry of input) {
        if (!entry) continue;
        if (typeof entry === "string" && entry.trim()) {
            const url = entry.trim();
            out.push({ label: url.replace(/^https?:\/\//, "").slice(0, 60), url });
        } else if (typeof entry.url === "string" && entry.url.trim()) {
            const url = entry.url.trim();
            out.push({ label: entry.label ? String(entry.label) : url.replace(/^https?:\/\//, "").slice(0, 60), url });
        }
    }
    return out.slice(0, 20);
}

function normalizeForm(input) {
    if (!input || typeof input !== "object") return null;
    const type = ["single", "multi", "text"].includes(input.type) ? input.type : "text";
    const question = String(input.question || "").trim();
    if (!question) return null;
    const options = Array.isArray(input.options)
        ? input.options.map((option) => String(option).trim()).filter(Boolean).slice(0, 20)
        : [];
    const answer = input.answer && typeof input.answer === "object"
        ? {
            at: input.answer.at || null,
            choices: Array.isArray(input.answer.choices) ? input.answer.choices.map(String) : [],
            text: input.answer.text ? String(input.answer.text) : "",
        }
        : null;
    return { type, question, options, answer };
}

function normalizeAttachments(input) {
    if (!Array.isArray(input)) return [];
    return input
        .map((entry, index) => {
            if (!entry) return null;
            const name = String(entry.name || "").trim();
            if (!name) return null;
            return {
                id: entry.id ? String(entry.id) : `att-${index}-${name}`,
                name,
                path: entry.path ? String(entry.path) : null,
                url: entry.url ? String(entry.url) : null,
                size: Number.isFinite(entry.size) ? entry.size : null,
                mime: entry.mime ? String(entry.mime) : null,
                origin: entry.origin === "local" ? "local" : "agent",
                at: Number.isFinite(entry.at) ? entry.at : Date.now(),
                expiredAt: Number.isFinite(entry.expiredAt) ? entry.expiredAt : null,
            };
        })
        .filter(Boolean)
        .slice(0, 50);
}

// 旧条目没有 status 字段：有 doneAt 视为已完成，否则视为待确认
function statusOf(todo) {
    if (todo?.status && STATUSES.includes(todo.status)) return todo.status;
    return todo?.doneAt ? "done" : "review";
}

function normalizeStatus(input) {
    if (input === "open") return "review";
    return STATUSES.includes(input) ? input : null;
}

const HISTORY_LIMIT = 200;
const HISTORY_TEXT_LIMIT = 4000;

function clipText(value, limit = HISTORY_TEXT_LIMIT) {
    const text = String(value || "");
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function answerSummary(answer) {
    if (!answer) return "";
    const parts = [];
    if (answer.choices?.length) parts.push(answer.choices.join("、"));
    if (answer.text) parts.push(answer.text);
    return parts.join("；");
}

function pushHistory(next, entry) {
    const history = Array.isArray(next.history) ? [...next.history] : [];
    history.push({ at: now(), ...entry });
    if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT);
    next.history = history;
}

function newTodo(input) {
    const status = normalizeStatus(input.status) || "review";
    const createdAt = now();
    return {
        id: input.id,
        title: String(input.title || "").trim(),
        status,
        project: input.project ? String(input.project).trim() : null,
        priority: PRIORITIES.includes(input.priority) ? input.priority : "P1",
        detail: input.detail ? String(input.detail) : "",
        links: normalizeLinks(input.links),
        attachments: normalizeAttachments(input.attachments),
        form: normalizeForm(input.form),
        replies: [],
        source: input.source || "manual",
        session: input.session || null,
        createdAt,
        updatedAt: createdAt,
        doneAt: status === "done" ? createdAt : null,
        history: [{ at: createdAt, kind: "create", note: "创建", status }],
    };
}

function patchTodo(todo, patch) {
    const next = { ...todo, updatedAt: now() };
    const beforeStatus = statusOf(todo);
    if (patch.title !== undefined && String(patch.title).trim()) next.title = String(patch.title).trim();
    if (patch.priority !== undefined && PRIORITIES.includes(patch.priority)) next.priority = patch.priority;
    if (patch.project !== undefined) {
        const project = patch.project ? String(patch.project).trim() : "";
        next.project = project || null;
    }
    if (patch.status !== undefined) {
        const want = normalizeStatus(patch.status);
        if (want) {
            next.status = want;
            if (want === "done") next.doneAt = todo.doneAt || now();
            else next.doneAt = null;
        }
    }
    if (patch.detail !== undefined) next.detail = String(patch.detail);
    if (patch.links !== undefined) next.links = normalizeLinks(patch.links);
    if (patch.attachments !== undefined) next.attachments = normalizeAttachments(patch.attachments);
    if (patch.form !== undefined) {
        const incoming = normalizeForm(patch.form);
        if (incoming) {
            // agent 更新 form 时默认保留用户已有回答，但仅限同一个问题：
            // 问题变了（或原答案的选项已不存在）就清空，否则新问题会被误标为「已回答」
            const explicitAnswer = patch.form && Object.prototype.hasOwnProperty.call(patch.form, "answer");
            let keepAnswer = !explicitAnswer && Boolean(todo.form?.answer?.at);
            if (patch.form?.clearAnswer) keepAnswer = false;
            if (keepAnswer) {
                if (incoming.question !== todo.form.question) keepAnswer = false;
                else if (todo.form.answer.choices?.length) {
                    const valid = new Set(incoming.options);
                    keepAnswer = todo.form.answer.choices.every((choice) => valid.has(choice));
                }
            }
            if (keepAnswer) incoming.answer = todo.form.answer;
            next.form = incoming;
        } else {
            next.form = null;
        }
    }
    if (patch.session !== undefined) next.session = patch.session;

    // 时间线：记录每次有价值的变化（旧值 + 新值），供详情弹窗按时间倒序展示
    const changes = [];
    if (next.title !== todo.title) changes.push({ kind: "title", from: todo.title, to: next.title });
    if (statusOf(next) !== beforeStatus) changes.push({ kind: "status", from: beforeStatus, to: statusOf(next) });
    if (next.detail !== todo.detail) changes.push({ kind: "detail", from: clipText(todo.detail), to: clipText(next.detail) });
    const beforeAnswer = answerSummary(todo.form?.answer);
    const afterAnswer = answerSummary(next.form?.answer);
    if (beforeAnswer !== afterAnswer) changes.push({ kind: "answer", from: beforeAnswer, to: afterAnswer });
    else if ((next.form?.question || "") !== (todo.form?.question || "")) {
        changes.push({ kind: "form", from: todo.form?.question || "", to: next.form?.question || "" });
    }
    if (next.project !== todo.project) changes.push({ kind: "project", from: todo.project || "", to: next.project || "" });
    const beforeAtt = (todo.attachments || []).map((a) => a.name).join("、");
    const afterAtt = (next.attachments || []).map((a) => a.name).join("、");
    if (beforeAtt !== afterAtt) changes.push({ kind: "attachment", from: beforeAtt, to: afterAtt });
    for (const change of changes) pushHistory(next, change);
    return next;
}

function isOpen(todo) {
    return statusOf(todo) !== "done";
}

function parsePriority(text) {
    const match = /^\s*(P[012])\b[\s:：|,，-]*/i.exec(text || "");
    return match ? match[1].toUpperCase() : null;
}

function relTime(ms) {
    if (!ms) return "-";
    const diff = Date.now() - ms;
    if (diff < 60000) return "刚刚";
    const minutes = Math.floor(diff / 60000);
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    return `${Math.floor(hours / 24)} 天前`;
}

function clockTime(ms) {
    if (!ms) return "-";
    const date = new Date(ms);
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}`;
}

function dateStamp(ms) {
    if (!ms) return "-";
    const date = new Date(ms);
    return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function repoOf(directory) {
    if (!directory) return "";
    const parts = String(directory).split("/").filter(Boolean);
    return parts[parts.length - 1] || "";
}

module.exports = {
    PRIORITIES,
    PRIORITY_COLOR,
    STATUSES,
    STATUS_LABEL,
    STATUS_COLOR,
    STATUS_ORDER,
    TERMINAL_OUTCOMES,
    newTodo,
    patchTodo,
    answerSummary,
    HISTORY_TEXT_LIMIT,
    normalizeLinks,
    normalizeForm,
    normalizeAttachments,
    normalizeStatus,
    statusOf,
    isOpen,
    parsePriority,
    relTime,
    clockTime,
    dateStamp,
    repoOf,
};
