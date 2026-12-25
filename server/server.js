// OpenCode Server 插件：管家看板的权威数据源与 server 端原生工具。
// 数据在 ctx.storage["butler.state"]，Rune 窗口插件通过本地 loopback HTTP 桥接读写同一份状态。
import { createRequire } from "module";
import { randomUUID } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const { newTodo, patchTodo, isOpen, statusOf } = require("./model.cjs");
const { tools } = require("./tools.cjs");

const STATE_KEY = "butler.state";
const BRIDGE_PORT = 49375;
const BRIDGE_HOST = "0.0.0.0";
const BRIDGE_TOKEN = "rune-butler-local-v1";
const BRIDGE_CONFIG = path.join(os.homedir(), ".butler", "server-bridge.json");
const DEFAULT_STATE = { "butler-todos": { items: [] } };

// 若本机配置了远端权威地址，则所有工具与本地桥接都代理到该地址，
// 让多台 OpenCode server 上的会话操作同一份看板数据。
function remoteAuthority() {
    try {
        const cfg = JSON.parse(fs.readFileSync(BRIDGE_CONFIG, "utf8"));
        if (cfg && typeof cfg.url === "string" && /^https?:/.test(cfg.url)) {
            return { url: cfg.url.replace(/\/+$/, ""), token: cfg.token || BRIDGE_TOKEN };
        }
    } catch { /* no remote config */ }
    return null;
}

// 管家/插件主动发出的消息指纹：在 prompt 之前登记，Rune 插件监听时查询并跳过，避免自触发回声
const ECHO_TTL_MS = 10 * 60 * 1000;
const echoMarks = new Map();
function echoKey(sessionID, text) {
    return `${sessionID}\0${String(text || "").trim()}`;
}
function markEcho(sessionID, text) {
    const key = echoKey(sessionID, text);
    echoMarks.set(key, Date.now());
    if (echoMarks.size > 500) {
        const cutoff = Date.now() - ECHO_TTL_MS;
        for (const [k, at] of echoMarks) if (at < cutoff) echoMarks.delete(k);
    }
}
function isEcho(sessionID, text, consume = true) {
    const key = echoKey(sessionID, text);
    const at = echoMarks.get(key);
    if (at === undefined) return false;
    if (Date.now() - at > ECHO_TTL_MS || consume) echoMarks.delete(key);
    return Date.now() - at <= ECHO_TTL_MS;
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function now() {
    return Date.now();
}

function relTime(ts) {
    if (!ts) return "";
    const diff = Math.max(0, now() - ts);
    if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
    return `${Math.floor(diff / 86400000)} 天前`;
}

async function readState(ctx) {
    const remote = remoteAuthority();
    if (remote) {
        const resp = await fetch(`${remote.url}/butler/state`, { headers: { "x-butler-token": remote.token } });
        if (!resp.ok) throw new Error(`remote authority read failed: ${resp.status}`);
        const data = await resp.json();
        return data && typeof data === "object" ? data : clone(DEFAULT_STATE);
    }
    const value = await ctx.storage.get(STATE_KEY);
    return value && typeof value === "object" ? clone(value) : clone(DEFAULT_STATE);
}

async function saveState(ctx, state) {
    const remote = remoteAuthority();
    if (remote) {
        const resp = await fetch(`${remote.url}/butler/state`, {
            method: "POST",
            headers: { "x-butler-token": remote.token, "content-type": "application/json" },
            body: JSON.stringify({ state }),
        });
        if (!resp.ok) throw new Error(`remote authority write failed: ${resp.status}`);
        return state;
    }
    await ctx.storage.set(STATE_KEY, state);
    return state;
}

function resolveServer(sessionId, server) {
    return server || undefined;
}

// 会话类工具在远端权威 server 上执行，避免 Mac 本地会话表查不到 78 的 session
function sessionApi(ctx) {
    const remote = remoteAuthority();
    if (!remote) {
        return {
            list: (input) => Promise.resolve(ctx.session.list(input)),
            create: (input) => Promise.resolve(ctx.session.create(input)),
            prompt: (input) => Promise.resolve(ctx.session.prompt(input)),
            interrupt: (input) => Promise.resolve(ctx.session.interrupt(input)),
        };
    }
    const post = async (path, body) => {
        const resp = await fetch(`${remote.url}/butler/${path}`, {
            method: "POST",
            headers: { "x-butler-token": remote.token, "content-type": "application/json" },
            body: JSON.stringify(body || {}),
        });
        if (!resp.ok) throw new Error(`session bridge ${path} failed: ${resp.status} ${await resp.text()}`);
        return resp.json();
    };
    return {
        list: async (input) => {
            const resp = await fetch(
                `${remote.url}/butler/sessions?limit=${encodeURIComponent(String(input?.limit || 100))}`,
                { headers: { "x-butler-token": remote.token } },
            );
            if (!resp.ok) throw new Error(`session bridge list failed: ${resp.status}`);
            return resp.json();
        },
        create: (input) => post("sessions/create", input),
        prompt: (input) => post("sessions/prompt", input),
        interrupt: (input) => post("sessions/interrupt", input),
    };
}

function attachmentDir() {
    return path.join(os.homedir(), ".butler", "attachments");
}

async function materializeAttachment(ctx, todoId, item) {
    const name = String(item.name || "attachment").replace(/[/\\]/g, "_");
    const dir = path.join(attachmentDir(), todoId);
    if (item.data) {
        fs.mkdirSync(dir, { recursive: true });
        const target = path.join(dir, name);
        fs.writeFileSync(target, Buffer.from(item.data, "base64"));
        return { id: randomUUID().slice(0, 12), name, size: fs.statSync(target).size, origin: "local", path: target, at: now() };
    }
    const out = { id: randomUUID().slice(0, 12), name, origin: "ref", at: now() };
    if (item.path) out.path = item.path;
    if (item.url) out.url = item.url;
    if (item.size) out.size = item.size;
    if (item.mime) out.mime = item.mime;
    return out;
}

function readAttachmentFile(state, id, name) {
    const items = state["butler-todos"]?.items || [];
    const todo = items.find((item) => item.id === id);
    if (!todo) throw new Error(`Unknown todo id: ${id}`);
    const att = (todo.attachments || []).find((a) => a.name === name);
    if (!att) throw new Error(`Unknown attachment: ${name}`);
    if (!att.path || !fs.existsSync(att.path)) throw new Error("附件文件不存在");
    const buf = fs.readFileSync(att.path);
    if (buf.length > 256 * 1024) throw new Error("附件超过 256 KB 文本读取上限");
    return { name, size: buf.length, text: buf.toString("utf8") };
}

async function mergeDigest(ctx, state) {
    const file = path.join(os.homedir(), ".butler", "digest.json");
    let digest;
    try {
        digest = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
        return { home: os.homedir(), read: false, error: String(error?.message || error) };
    }
    const incoming = Array.isArray(digest?.todos) ? digest.todos : [];
    const items = state["butler-todos"]?.items || [];
    let added = 0;
    let updated = 0;
    for (const entry of incoming) {
        if (!entry?.title) continue;
        const existing = items.find((item) => item.id === entry.id || item.title === entry.title);
        if (existing) {
            Object.assign(existing, patchTodo(existing, entry));
            updated++;
        } else {
            items.push(newTodo({ id: entry.id || `d-${randomUUID().slice(0, 12)}`, ...entry, source: "digest" }));
            added++;
        }
    }
    state["butler-todos"] = { items };
    await saveState(ctx, state);
    return { home: os.homedir(), read: true, parsed: true, items: incoming.length, added, updated };
}

async function scanSessions(ctx, state) {
    try {
        const result = await sessionApi(ctx).list({ limit: 100 });
        return scanFromList(result, state);
    } catch (error) {
        return { error: String(error?.message || error), running: [], attention: [] };
    }
}

function scanFromList(result, state) {
    const list = Array.isArray(result) ? result : (result?.data || []);
    const cutoff = now() - 7 * 86400000;
    const running = [];
    const attention = [];
    const acks = state["butler-acks"] || {};
    for (const s of list) {
        if (s.busy || s.agent === "build") {
            if (s.busy || (s.updated && now() - s.updated < 6 * 3600000)) {
                running.push({ id: s.id, title: s.title, directory: s.directory, updated: s.updated || 0 });
            }
        }
        if (s.updated && s.updated >= cutoff && acks[s.id] !== s.updated) {
            if (s.agent === "butler" || /管家/.test(s.title || "")) continue;
            attention.push({ id: s.id, title: s.title, directory: s.directory, updated: s.updated, outcome: "unknown" });
        }
    }
    return { at: now(), running, attention };
}

async function dispatchTask(ctx, state, args, sessionId) {
    if (!String(args.brief || "").trim()) throw new Error("brief is required.");
    const jobs = state["butler-jobs"] || { jobs: [] };
    let targetId = args.session_id;
    if (!targetId && (args.match || args.title)) {
        const needle = String(args.match || args.title).toLowerCase();
        const list = await sessionApi(ctx).list({ limit: 100 });
        const found = (list?.data || list || []).find((s) =>
            String(s.title || "").toLowerCase().includes(needle) || String(s.directory || "").toLowerCase().includes(needle));
        if (found) targetId = found.id;
    }
    if (!targetId) {
        const created = await sessionApi(ctx).create({ title: args.title || "Butler worker" });
        targetId = created?.id || created?.data?.id;
    }
    if (!targetId) throw new Error("无法创建或定位 worker 会话");
    markEcho(targetId, args.brief);
    await sessionApi(ctx).prompt({ sessionID: targetId, text: args.brief });
    const job = {
        id: randomUUID().slice(0, 8), session: { id: targetId },
        title: args.title || "", directory: args.directory || "", status: "running",
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), runs: [],
    };
    jobs.jobs = [job, ...(jobs.jobs || []).filter((j) => j.session?.id !== targetId)].slice(0, 100);
    state["butler-jobs"] = jobs;
    await saveState(ctx, state);
    return { dispatched: true, session_id: targetId, job };
}

async function callTool(ctx, name, args, context) {
    const state = await readState(ctx);
    const todoState = state["butler-todos"] || { items: [] };
    const items = Array.isArray(todoState.items) ? todoState.items : [];
    const saveItems = async (next) => {
        state["butler-todos"] = { items: next };
        await saveState(ctx, state);
        return next;
    };
    const caller = context?.sessionID || context?.sessionId;

    if (name === "list") {
        let list = items;
        if (args.status === "open") list = list.filter(isOpen);
        if (args.status === "done") list = list.filter((todo) => !isOpen(todo));
        if (args.state) list = list.filter((todo) => statusOf(todo) === args.state);
        if (args.priority) list = list.filter((todo) => todo.priority === args.priority);
        const rank = { P0: 0, P1: 1, P2: 2 };
        list = [...list].sort((a, b) => Number(isOpen(b)) - Number(isOpen(a))
            || (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1)
            || (a.createdAt ?? 0) - (b.createdAt ?? 0));
        return { total: items.length, open: items.filter(isOpen).length, todos: list };
    }
    if (name === "add") {
        if (typeof args.title !== "string" || !args.title.trim()) throw new Error("title is required.");
        const sessionId = args.session_id || caller;
        const id = `t-${randomUUID().slice(0, 12)}`;
        const attachments = Array.isArray(args.attachments)
            ? await Promise.all(args.attachments.map((a) => materializeAttachment(ctx, id, a)))
            : undefined;
        const todo = newTodo({
            id, title: args.title, priority: args.priority, status: args.status,
            project: args.project, detail: args.detail, links: args.links,
            attachments, form: args.form, source: "agent",
            session: sessionId ? { id: sessionId, server: resolveServer(sessionId, args.server, ctx) } : null,
        });
        await saveItems([...items, todo]);
        return todo;
    }
    if (name === "update" || name === "done" || name === "remove") {
        const todo = items.find((item) => item.id === args.id);
        if (!todo) throw new Error(`Unknown todo id: ${args.id}`);
        if (name === "remove") {
            await saveItems(items.filter((item) => item.id !== todo.id));
            return { id: todo.id, removed: true };
        }
        if (name === "done") {
            const next = await saveItems(items.map((item) => item.id === todo.id ? patchTodo(item, { status: "done" }) : item));
            return next.find((item) => item.id === todo.id);
        }
        const patch = { ...args };
        const sessionId = patch.session_id || (!todo.session ? caller : null);
        if (sessionId) patch.session = { id: sessionId, server: resolveServer(sessionId, patch.server, ctx) };
        delete patch.session_id;
        delete patch.server;
        if (Array.isArray(patch.attachments)) {
            patch.attachments = await Promise.all(patch.attachments.map((a) => materializeAttachment(ctx, todo.id, a)));
        }
        const next = await saveItems(items.map((item) => item.id === todo.id ? patchTodo(item, patch) : item));
        return next.find((item) => item.id === todo.id);
    }
    if (name === "attachment") return readAttachmentFile(state, args.id, args.name);
    if (name === "digest") return mergeDigest(ctx, state);
    if (name === "scan") return scanSessions(ctx, state);
    if (name === "sessions") {
        const result = await sessionApi(ctx).list({ limit: args.limit || 100 });
        let found = Array.isArray(result) ? result : (result?.data || []);
        if (args.query || args.directory) {
            const needle = String(args.query || "").toLowerCase();
            const dir = String(args.directory || "").toLowerCase();
            found = found.filter((s) => (!needle || String(s.title || "").toLowerCase().includes(needle))
                && (!dir || String(s.directory || "").toLowerCase().includes(dir)));
        }
        const bySession = new Map();
        for (const todo of items) {
            if (!todo.session?.id) continue;
            if (!bySession.has(todo.session.id)) bySession.set(todo.session.id, []);
            bySession.get(todo.session.id).push(todo.id);
        }
        return {
            total: found.length,
            sessions: found.map((s) => ({
                id: s.id, title: s.title, directory: s.directory,
                updated: s.updated, todos: bySession.get(s.id) || [],
            })).sort((a, b) => (b.updated || 0) - (a.updated || 0)).slice(0, args.limit || 20),
        };
    }
    if (name === "dispatch") return dispatchTask(ctx, state, args, caller);
    if (name === "jobs") {
        const jobs = (state["butler-jobs"] || {}).jobs || [];
        return { total: jobs.length, jobs: args.status ? jobs.filter((j) => j.status === args.status) : jobs };
    }
    if (name === "send") {
        markEcho(args.session_id, args.text);
        await sessionApi(ctx).prompt({ sessionID: args.session_id, text: args.text });
        return { sent: true, session_id: args.session_id };
    }
    if (name === "stop") {
        await sessionApi(ctx).interrupt({ sessionID: args.session_id, resume: false });
        return { interrupted: true, session_id: args.session_id };
    }
    throw new Error(`Unknown tool: ${name}`);
}

export default {
    id: "rune-butler",
    async setup(ctx) {
        await ctx.tool.transform((editor) => {
            for (const [name, [description, properties, required = []]] of Object.entries(tools)) {
                editor.add({
                    name: `butler_${name}`,
                    description,
                    input: { type: "object", properties, required, additionalProperties: false },
                    execute: async (args, context) => {
                        const result = await callTool(ctx, name, args || {}, context || {});
                        return { content: typeof result === "string" ? result : JSON.stringify(result) };
                    },
                });
            }
        });

        let server;
        try {
            server = Bun.serve({
                hostname: BRIDGE_HOST,
                port: BRIDGE_PORT,
                async fetch(req) {
                    const url = new URL(req.url);
                    if (req.headers.get("x-butler-token") !== BRIDGE_TOKEN) {
                        return new Response("Unauthorized", { status: 401 });
                    }
                    if (url.pathname === "/butler/health") {
                        return Response.json({ ok: true, port: BRIDGE_PORT, stateKey: STATE_KEY });
                    }
                    if (url.pathname === "/butler/state" && req.method === "GET") {
                        return Response.json(await readState(ctx));
                    }
                    if (url.pathname === "/butler/state" && req.method === "POST") {
                        const body = await req.json();
                        const state = await readState(ctx);
                        if (body && body.state && typeof body.state === "object") {
                            await saveState(ctx, clone(body.state));
                            return Response.json({ ok: true, full: true });
                        }
                        if (body && typeof body.key === "string") {
                            state[body.key] = body.value;
                            await saveState(ctx, state);
                            return Response.json({ ok: true, key: body.key });
                        }
                        return Response.json({ ok: false, error: "expected { key, value } or { state }" }, { status: 400 });
                    }
                    if (url.pathname === "/butler/sessions" && req.method === "GET") {
                        const limit = Number(url.searchParams.get("limit")) || 100;
                        return Response.json({ data: (await ctx.session.list({ limit }))?.data || [] });
                    }
                    if (url.pathname === "/butler/sessions/create" && req.method === "POST") {
                        return Response.json((await ctx.session.create(await req.json())) ?? { ok: true });
                    }
                    if (url.pathname === "/butler/sessions/prompt" && req.method === "POST") {
                        const body = await req.json();
                        markEcho(body?.sessionID, body?.text);
                        const remote = remoteAuthority();
                        if (remote) {
                            const resp = await fetch(`${remote.url}/butler/sessions/prompt`, {
                                method: "POST",
                                headers: { "x-butler-token": remote.token, "content-type": "application/json" },
                                body: JSON.stringify(body),
                            });
                            if (!resp.ok) throw new Error(`remote prompt failed: ${resp.status}`);
                            return Response.json(await resp.json());
                        }
                        return Response.json((await ctx.session.prompt(body)) ?? { ok: true });
                    }
                    if (url.pathname === "/butler/echo/mark" && req.method === "POST") {
                        const body = await req.json();
                        markEcho(body?.session_id, body?.text);
                        const remote = remoteAuthority();
                        if (remote) {
                            await fetch(`${remote.url}/butler/echo/mark`, {
                                method: "POST",
                                headers: { "x-butler-token": remote.token, "content-type": "application/json" },
                                body: JSON.stringify(body),
                            }).catch(() => {});
                        }
                        return Response.json({ ok: true });
                    }
                    if (url.pathname === "/butler/echo/check" && req.method === "POST") {
                        const body = await req.json();
                        const localHit = isEcho(body?.session_id, body?.text, true);
                        let remoteHit = false;
                        const remote = remoteAuthority();
                        if (remote) {
                            try {
                                const resp = await fetch(`${remote.url}/butler/echo/check`, {
                                    method: "POST",
                                    headers: { "x-butler-token": remote.token, "content-type": "application/json" },
                                    body: JSON.stringify(body),
                                });
                                remoteHit = Boolean(resp.ok && (await resp.json()).echo);
                            } catch { /* ignore */ }
                        }
                        return Response.json({ echo: localHit || remoteHit });
                    }
                    if (url.pathname === "/butler/sessions/interrupt" && req.method === "POST") {
                        return Response.json((await ctx.session.interrupt(await req.json())) ?? { ok: true });
                    }
                    if (url.pathname === "/butler/events") {
                        const encoder = new TextEncoder();
                        let timer;
                        return new Response(new ReadableStream({
                            start(controller) {
                                const send = async () => {
                                    try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(await readState(ctx))}\n\n`)); } catch { /* closed */ }
                                };
                                void send();
                                timer = setInterval(() => void send(), 1000);
                            },
                            cancel() { clearInterval(timer); },
                        }), { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
                    }
                    return new Response("Not found", { status: 404 });
                },
            });
        } catch (error) {
            console.error("[butler] bridge listen failed:", error?.message || error);
        }

        return () => {
            try { server?.stop?.(); } catch { /* ignore */ }
        };
    },
};
