const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const { STATUSES, STATUS_LABEL, STATUS_COLOR, STATUS_ORDER, TERMINAL_OUTCOMES, newTodo, patchTodo, isOpen, statusOf, parsePriority, relTime, clockTime, dateStamp, repoOf, normalizeLinks } = require("./model");
const { registerButlerTools } = require("./tools");
const { SKILL_VERSION, SKILL_MD, utf8ToBase64, installCommand } = require("./skill");
const { AGENT_VERSION, AGENT_NAME, AGENT_MD, installCommand: agentInstallCommand } = require("./agent");
const { createHtmlDocument } = require("./html-ui");

const STATUS_BG = {
    planned: "surface-2",
    active: "status-info-bg",
    review: "status-warning-bg",
    blocked: "status-danger-bg",
    done: "status-success-bg",
};
const version = "0.28.3";
const SCAN_TTL_MS = 60 * 1000;
const RUNNING_WINDOW_MS = 6 * 60 * 60 * 1000;
const ATTENTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const UNKNOWN_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_ATTENTION = 8;
const MAX_RUNNING = 10;
const MAX_DONE = 10;
// 已完成条目的附件保留 30 天，之后自动清理；全局容量上限 500MB（只从已完成条目里回收）
const ATTACH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ATTACH_MAX_TOTAL_MB = 500;

module.exports = plugin.defineWindow((ctx) => {
    const { Layout, Server, Sessions, Servers, System, Tabs, Toast, Dialog, Process, App, Workspace, Http, Models } = ctx.services;
    const { Store } = ctx.services;
    const todos = Store.Value("butler-todos", { items: [] });
    const pinned = Store.Value("butler-pinned", true);
    const skillVersion = Store.Value("butler-skill-version", "");
    const agentVersion = Store.Value("butler-agent-version", "");
    const groupMode = Store.Value("butler-group-v2", "project");
    // 看板渲染模式：native = v0.27.0 原生 UI（默认），html = 原型对齐的隔离 HTML 页面
    const uiMode = Store.Value("butler-ui-mode", "native");
    const watchExec = Store.Value("butler-watch-exec", true);
    const digestAuto = Store.Value("butler-digest-auto", true);
    const digestAt = Store.Value("butler-digest-at", 0);
    const acks = Store.Value("butler-acks", {});
    const butlerSession = Store.Value("butler-session", null);
    // 管家豁免：这些会话的消息与回报不再转发给管家
    const exempt = Store.Value("butler-exempt", {});
    // 按服务节点豁免：key 为 ServerInfo.key 或地址（http://host:port）
    const exemptServers = Store.Value("butler-exempt-servers", {});
    // 派活新建会话时使用的默认模型（provider/model），空 = 服务器默认
    const modelPref = Store.Value("butler-model", "");
    // 自动核对：关联 PR 全部合并且无待答表单时自动关闭条目
    const autoReconcileOn = Store.Value("butler-auto-reconcile", true);
    // 报告：日报/周报历史列表 + 每周自动生成开关（日报由早间巡检任务生成）
    const weeklies = Store.Value("butler-weeklies", []);
    const dailies = Store.Value("butler-dailies", []);
    const weeklyAuto = Store.Value("butler-weekly-auto", false);
    // 派活登记（替代服务器本地 ~/.butler/jobs.json，与具体节点解耦）
    const dispatchJobs = Store.Value("butler-jobs", []);
    const changed = ctx.CreateSignal();
    const scanChanged = ctx.CreateSignal();
    const entry = ctx.CreateEditor();

    let lastScan = null;
    let scanning = false;
    let showCleared = false;
    const clearedToggled = ctx.CreateSignal();
    const expandedDone = new Set();
    const doneToggled = ctx.CreateSignal();

    function state() {
        const value = todos.Get();
        return Array.isArray(value?.items) ? value : { items: [] };
    }

    function serverKey() {
        try {
            const routed = Sessions.Routed();
            if (routed?.serverId) return routed.serverId;
        } catch (error) {
            // Routed 不可用时回退到标签页
        }
        try {
            const tabs = Tabs.List();
            return tabs.length ? tabs[0].server : undefined;
        } catch (error) {
            return undefined;
        }
    }

    async function request(method, path, body, timeout, server) {
        const key = server || serverKey();
        const options = { timeout: timeout || 15 };
        if (key) options.server = key;
        const response = await Server.RequestAsync(method, path, body, options);
        if (!response.ok) throw new Error(response.error || `Server request failed (${response.status}).`);
        return response.json?.data ?? response.json;
    }

    // 通过一次性 automation（shell action）把 butler skill / agent 写入各 server 的 ~/.config/opencode。
    // 版本守卫按 server 记录，避免一个节点同步后屏蔽其它节点。
    const SYNC_AUTOMATION = "butler-skill-sync";
    const SYNC_AGENT_AUTOMATION = "butler-agent-sync";
    // 不使用全局布尔锁：首次调用若挂起会永久屏蔽后续同步（含强制命令）。
    // 改为按 server 记录最近一次错误，便于诊断；automation 注册本身幂等，可并发重入。
    const syncErrors = Store.Value("butler-sync-errors", {});
    // 仅抑制同一 server 同一任务的并发重复调用，绝不永久锁死
    const syncInFlight = new Set();

    function recordSyncError(key, message) {
        const next = { ...(syncErrors.Get() || {}), [key]: String(message || "unknown").slice(0, 300) };
        syncErrors.Set(next);
    }

    function versionMap(store) {
        const value = store.Get();
        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    }

    function setServerVersion(store, serverId, ver) {
        store.Set({ ...versionMap(store), [serverId]: ver });
    }

    function clearServerVersion(store, serverId) {
        if (!serverId) { store.Set({}); return; }
        const next = versionMap(store);
        delete next[serverId];
        store.Set(next);
    }

    function withTimeout(promise, ms, label) {
        let timer;
        return Promise.race([
            promise,
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}s）`)), ms * 1000); }),
        ]).finally(() => clearTimeout(timer));
    }

    // 候选 server key：优先目标 serverId，失败时补试 Servers.List() 中的本地节点地址
    function candidateServers(serverId) {
        const out = [];
        const add = (key) => { if (key && !out.includes(key)) out.push(key); };
        add(serverId);
        try {
            for (const info of Servers?.List?.() || []) {
                if (info?.isLocal) add(info.key);
            }
        } catch (error) {
            // 忽略
        }
        add(endpointOf(serverId));
        return out;
    }

    // 本机节点：插件运行在 Rune 宿主（用户 Mac）上，直接用已授权的 Process 能力写本地文件，
    // 绕开 server 端 automation 的 shell 权限审批；远程节点仍走 automation。
    function isLocalServer(serverId) {
        if (serverId === "local") return true;
        try {
            for (const info of Servers?.List?.() || []) {
                if (info?.key === serverId && info?.isLocal) return true;
            }
        } catch (error) {
            // 忽略
        }
        return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(endpointOf(serverId));
    }

    // targetExpr 是 sh 表达式（含 $HOME，由脚本自身一次展开，不能作为 $1 传入否则不会二次展开）
    async function writeLocalConfig(targetExpr, base64) {
        const cmp = await Process.RunAsync({
            program: "sh",
            args: ["-c", `if [ -f ${targetExpr} ] && printf %s "$1" | base64 -d | cmp -s - ${targetExpr}; then echo same; else echo diff; fi`, "_", base64],
        });
        if (!cmp?.ok) throw new Error(cmp?.stderr || "读取本地配置失败");
        if (String(cmp.stdout || "").trim() === "same") return false;
        const write = await Process.RunAsync({
            program: "sh",
            args: ["-c", `mkdir -p "$(dirname ${targetExpr})" && printf %s "$1" | base64 -d > ${targetExpr}`, "_", base64],
        });
        if (!write?.ok) throw new Error(write?.stderr || "写入本地配置失败");
        return true;
    }

    async function localHomeHint() {
        try {
            const res = await Process.RunAsync({ program: "sh", args: ["-c", 'printf %s "$HOME"'] });
            return String(res?.stdout || "").trim();
        } catch (error) {
            return "";
        }
    }

    async function syncLocalFiles({ serverId, force, name }) {
        const isSkill = name === SYNC_AUTOMATION;
        const versionStore = isSkill ? skillVersion : agentVersion;
        const version = isSkill ? SKILL_VERSION : AGENT_VERSION;
        const targetExpr = isSkill
            ? '"$HOME/.config/opencode/skills/butler/SKILL.md"'
            : '"$HOME/.config/opencode/agent/butler.md"';
        const content = isSkill ? SKILL_MD : AGENT_MD;
        const label = isSkill ? "管家 skill" : "管家 agent";
        // 每次都做轻量比对：文件被删或内容过期会自动补写，相同则不动
        const wrote = await writeLocalConfig(targetExpr, utf8ToBase64(content));
        setServerVersion(versionStore, serverId, version);
        Toast?.Info?.(`${label} 已同步到本机`, wrote
            ? "点「重载服务器配置」让技能/agent 生效"
            : "内容已是最新（无需重载）");
        return true;
    }

    async function syncOneAutomation({ name, command, versionStore, version, label, session, force }) {
        const target = session || Sessions.Routed();
        if (!target?.id) return false;
        const primary = target.serverId || serverKey();
        if (isLocalServer(primary)) {
            try {
                return await syncLocalFiles({ serverId: primary, force, name });
            } catch (error) {
                const home = await localHomeHint();
                const detail = `${error?.message || error}${home ? `（HOME=${home}）` : ""}`;
                recordSyncError(name, `本地写入: ${detail}`);
                Toast?.Error?.(`${label} 同步失败`, String(detail).slice(0, 160));
                return false;
            }
        }
        const candidates = candidateServers(primary);
        if (!candidates.length) return false;
        const flightKey = `${candidates[0]}:${name}`;
        if (syncInFlight.has(flightKey)) return false;
        syncInFlight.add(flightKey);

        let lastError = null;
        try {
            for (const serverId of candidates) {
                try {
                    let list = [];
                    // GET 失败不静默放弃：视为列表未知，仍尝试重建
                    try {
                        const existing = await withTimeout(
                            request("GET", "/api/experimental/automation", undefined, 10, serverId),
                            15, "读取 automation",
                        );
                        list = Array.isArray(existing) ? existing : [];
                    } catch (error) {
                        lastError = error;
                    }
                    const sameCommand = list.some((item) => item.name === name && item.action?.command === command);
                    if (!force && versionMap(versionStore)[serverId] === version && sameCommand) return true;
                    for (const item of list.filter((a) => a.name === name)) {
                        await withTimeout(
                            request("DELETE", `/api/experimental/automation/${Server.EncodeUri(item.id)}`, undefined, 10, serverId),
                            15, "删除旧 automation",
                        );
                    }
                    await withTimeout(
                        request("POST", "/api/experimental/automation", {
                            sessionID: target.id,
                            name,
                            trigger: { type: "at", at: "in 1 minute" },
                            action: { type: "shell", command },
                        }, 10, serverId),
                        20, "注册 automation",
                    );
                    setServerVersion(versionStore, serverId, version);
                    Toast?.Info?.(`${label} 已注册`, `约 1 分钟后同步到当前节点（${endpointOf(serverId)}）`);
                    return true;
                } catch (error) {
                    lastError = error;
                }
            }
            recordSyncError(name, `${label}: ${lastError?.message || lastError}`);
            Toast?.Error?.(`${label} 同步失败`, String(lastError?.message || lastError).slice(0, 160));
            return false;
        } finally {
            syncInFlight.delete(flightKey);
        }
    }

    async function syncSkill(session, force = false) {
        return syncOneAutomation({
            name: SYNC_AUTOMATION, command: installCommand(),
            versionStore: skillVersion, version: SKILL_VERSION,
            label: "管家 skill", session, force,
        });
    }

    async function syncAgent(session, force = false) {
        return syncOneAutomation({
            name: SYNC_AGENT_AUTOMATION, command: agentInstallCommand(),
            versionStore: agentVersion, version: AGENT_VERSION,
            label: "管家 agent", session, force,
        });
    }

    async function syncAllToCurrentNode() {
        const routed = Sessions.Routed();
        const serverId = routed?.serverId || serverKey();
        clearServerVersion(skillVersion, serverId);
        clearServerVersion(agentVersion, serverId);
        await Promise.all([syncSkill(routed, true), syncAgent(routed, true)]);
    }

    // 把默认模型同步到服务器的 ~/.butler/config.json（butler CLI 读取它作为 spawn 默认模型）
    async function syncModelToServer(value) {
        const target = Sessions.Routed();
        if (!target?.id || !target?.serverId) return;
        const json = JSON.stringify({ model: value || null }, null, 2);
        const command = `mkdir -p "$HOME/.butler" && echo '${utf8ToBase64(json)}' | base64 -d > "$HOME/.butler/config.json"`;
        try {
            const existing = await request("GET", "/api/experimental/automation", undefined, 15, target.serverId);
            for (const item of (Array.isArray(existing) ? existing : []).filter((a) => a.name === "butler-model-sync")) {
                await request("DELETE", `/api/experimental/automation/${Server.EncodeUri(item.id)}`, undefined, 15, target.serverId);
            }
            await request("POST", "/api/experimental/automation", {
                sessionID: target.id,
                name: "butler-model-sync",
                trigger: { type: "at", at: "in 1 minute" },
                action: { type: "shell", command },
            }, 15, target.serverId);
            Toast?.Info?.("模型设置已保存", "约 1 分钟后同步到服务器（butler spawn 使用）");
        } catch (error) {
            Toast?.Error?.("模型设置同步失败", String(error?.message || error));
        }
    }

    // ---- 自动核对 ----
    // 条目 links 里的 PR 全部合并、且没有待回答表单时，自动标记完成（时间线可追溯，可恢复）
    const prCache = new Map();
    let lastReconcile = 0;

    function parsePrLink(url) {
        const text = String(url || "");
        let match = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(text);
        if (match) return { host: "github", owner: match[1], repo: match[2], number: match[3] };
        match = /^https?:\/\/gitee\.com\/([^/]+)\/([^/]+)\/pulls\/(\d+)/.exec(text);
        if (match) return { host: "gitee", owner: match[1], repo: match[2], number: match[3] };
        return null;
    }

    async function prMerged(pr) {
        const key = `${pr.host}:${pr.owner}/${pr.repo}#${pr.number}`;
        const cached = prCache.get(key);
        if (cached && Date.now() - cached.at < 60 * 60 * 1000) return cached.merged;
        let merged = false;
        try {
            if (Http?.FetchAsync) {
                const url = pr.host === "github"
                    ? `https://api.github.com/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`
                    : `https://gitee.com/api/v5/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`;
                const response = await Http.FetchAsync({
                    url, timeout: 20,
                    headers: pr.host === "github" ? { Accept: "application/vnd.github+json" } : undefined,
                });
                if (response?.ok) {
                    const data = response.json || {};
                    merged = Boolean(data.merged_at || data.merged || data.state === "merged");
                }
            }
        } catch (error) {
            // 网络不可用时跳过本轮
        }
        prCache.set(key, { at: Date.now(), merged });
        return merged;
    }

    async function autoReconcile(force) {
        if (!autoReconcileOn.Get()) return 0;
        if (!force && Date.now() - lastReconcile < 60 * 60 * 1000) return 0;
        lastReconcile = Date.now();
        // 只处理非进行中的条目：进行中的通常还有 agent 在推进
        const candidates = state().items.filter((todo) => isOpen(todo) && statusOf(todo) !== "active"
            && !(todo.form && !todo.form.answer?.at));
        const mergedIds = [];
        for (const item of candidates) {
            const prs = (item.links || []).map((link) => parsePrLink(link.url)).filter(Boolean);
            if (!prs.length) continue;
            let allMerged = true;
            for (const pr of prs) {
                if (!(await prMerged(pr))) {
                    allMerged = false;
                    break;
                }
            }
            if (allMerged) mergedIds.push(item.id);
        }
        if (!mergedIds.length) return 0;
        // 一次性写入：避免每关闭一条就触发一轮全量重绘
        const closed = new Set(mergedIds);
        todos.Set({ items: state().items.map((entry) => (closed.has(entry.id) ? patchTodo(entry, { status: "done" }) : entry)) });
        changed.Fire();
        Toast?.Info?.(`自动关闭 ${mergedIds.length} 条待验收`, "关联 PR 已全部合并（可在完成历史里恢复）");
        return mergedIds.length;
    }

    async function listSessions({ query = "", directory = "", limit = 20 } = {}) {
        let raw = [];
        try {
            raw = await request("GET", "/api/session?limit=100", undefined, 15);
        } catch (error) {
            return [];
        }
        const q = String(query || "").trim().toLowerCase();
        const dir = String(directory || "").trim().toLowerCase();
        const out = [];
        for (const info of Array.isArray(raw) ? raw : []) {
            if (!info?.id) continue;
            const title = String(info.title || "").trim();
            const path = String((info.location || {}).directory || "").trim();
            if (dir && !path.toLowerCase().includes(dir)) continue;
            let score = 0;
            if (q) {
                if (title.toLowerCase().includes(q)) score += 3;
                if (path.toLowerCase().includes(q)) score += 1;
                if (!score) continue;
            }
            const t = info.time || {};
            out.push({
                id: info.id, title: title || "(untitled)", directory: path,
                outcome: info.outcome || null, updated: summarizeSession(info).updated,
                score,
            });
        }
        return out.sort((a, b) => b.score - a.score || b.updated - a.updated).slice(0, Math.min(limit, 50));
    }

    function summarizeSession(session) {
        const t = session.time || {};
        // updated 会被重命名等元数据变更刷新，用 idle/busy 作为真实活动时间
        const activity = Math.max(t.idle ?? 0, t.busy ?? 0) || (t.updated ?? 0);
        return {
            id: session.id,
            title: session.title || "(untitled)",
            directory: session.location?.directory || "",
            outcome: session.outcome || null,
            updated: activity,
        };
    }

    async function scan() {
        if (scanning) return lastScan;
        scanning = true;
        try {
            const sessions = await request("GET", "/api/session?limit=80", undefined, 20);
            const list = Array.isArray(sessions) ? sessions : [];
            const now = Date.now();
            const busyIds = new Set();
            try {
                for (const cached of Sessions.List({ server: "*" })) {
                    if (cached?.busy || cached?.status === "busy") busyIds.add(cached.id);
                }
            } catch (error) {
                // 缓存不可用时退回 outcome 推断
            }
            const running = [];
            const seen = new Set();
            const attention = [];
            for (const session of list) {
                const summary = summarizeSession(session);
                if (!summary.id || seen.has(summary.id)) continue;
                seen.add(summary.id);
                const terminal = TERMINAL_OUTCOMES.includes(summary.outcome);
                const t = session.time || {};
                const busyNow = typeof t.busy === "number" && typeof t.idle === "number"
                    ? t.busy > t.idle
                    : busyIds.has(summary.id);
                if (busyNow || busyIds.has(summary.id)
                    || (!terminal && now - summary.updated < RUNNING_WINDOW_MS)) {
                    running.push(summary);
                    continue;
                }
                const acked = (acks.Get()?.[summary.id] ?? 0) >= summary.updated;
                if (!acked && !terminal && now - summary.updated < UNKNOWN_WINDOW_MS) attention.push({ ...summary, outcome: "unknown" });
                else if (!acked && terminal && (summary.outcome === "interrupted" || summary.outcome === "failed")
                    && now - summary.updated < ATTENTION_WINDOW_MS) {
                    attention.push(summary);
                }
            }
            const byRecent = (a, b) => b.updated - a.updated;
            lastScan = {
                at: now,
                server: serverKey(),
                running: running.sort(byRecent).slice(0, MAX_RUNNING),
                attention: attention.sort(byRecent).slice(0, MAX_ATTENTION),
            };
        } catch (error) {
            lastScan = { at: Date.now(), server: serverKey(), error: error.message, running: [], attention: [] };
        } finally {
            scanning = false;
            scanChanged.Fire();
        }
        return lastScan;
    }

    function resolveServer(sessionId, preferred) {
        if (preferred) return preferred;
        try {
            const match = Sessions.List({ server: "*" }).find((item) => item.id === sessionId);
            if (match?.serverId) return match.serverId;
        } catch (error) {
            // 缓存不可用时回退到当前标签页的 server
        }
        return serverKey();
    }

    // automation 的 to.session 必须属于执行它的 server，否则 server 会新建会话跑 prompt。
    // 校验会话确实在该 server 上，并只保留管家所在 server 的一份同名任务。
    async function sessionOnServer(sessionID, server) {
        try {
            const info = await request("GET", `/api/session/${Server.EncodeUri(sessionID)}`, undefined, 10, server);
            return Boolean(info?.id);
        } catch (error) {
            return false;
        }
    }

    let prunedFor = null;

    async function pruneForeignAutomations(keepServer) {
        if (prunedFor === keepServer) return;
        prunedFor = keepServer;
        const names = new Set([DIGEST_AUTOMATION, WEEKLY_AUTOMATION]);
        let servers = [];
        try {
            servers = Servers?.List?.() || [];
        } catch (error) {
            servers = [];
        }
        for (const info of servers) {
            if (!info?.key || info.key === keepServer) continue;
            try {
                const list = await request("GET", "/api/experimental/automation", undefined, 10, info.key);
                const foreign = (Array.isArray(list) ? list : []).filter((item) => names.has(item.name));
                for (const item of foreign) {
                    await request("DELETE", `/api/experimental/automation/${Server.EncodeUri(item.id)}`, undefined, 10, info.key);
                }
            } catch (error) {
                // 该 server 不可达：跳过
            }
        }
    }

    // ---- 早间巡检：automation 在服务器端生成 ~/.butler/digest.json，插件读取后并入看板 ----
    const DIGEST_AUTOMATION = "butler-morning-digest";
    const DIGEST_PROMPT = [
        "【管家早间巡检 · 无人值守，不要提问，不要等待确认】",
        "任务：整理最近 7 天的 OpenCode 会话，把结果写入 ~/.butler/digest.json（先 mkdir -p ~/.butler），并顺便生成日报。",
        "约束：只允许写 ~/.butler/digest.json 和 ~/.butler/dailies.json 两个文件。不要改代码、不要 git 操作、不要发消息、不要动其它文件。",
        "",
        "数据源：",
        "- 会话列表：opencode api get \"/api/session?limit=100\"（含 id、title、location.directory、outcome、time）",
        "- 消息内容：本机数据库 ~/.local/share/opencode/opencode.db 的 session_message 表（文本在 data 的 text 字段），可用 python3 sqlite3 查询。",
        "",
        "步骤：",
        "1. 列出最近 7 天有活动的会话（id、标题、目录、最后活动时间、outcome）。",
        "2. 每个会话读最近 3-5 条消息，判断：进行中 / 已完成 / 被中断 / 失败，并写一句话结论。",
        "3. 只挑「需要用户确认或处理」的事项：被中断或失败、有结论待确认、有待合并 PR、长时间无进展的运行中会话。最多 10 条。",
        "4. 写 JSON（UTF-8、无注释）：",
        "{\"generatedAt\":\"<ISO 时间>\",\"items\":[{\"key\":\"<稳定标识，同一件事每天保持一致>\",\"title\":\"<短标题>\",\"priority\":\"P0|P1|P2\",\"detail\":\"<一句话结论 + 用户需要做什么>\",\"sessionId\":\"ses_...\",\"links\":[\"<可选：待处理 PR / 文档 URL>\"]}]}",
        "5. 同时生成日报：整理昨天的会话活动，把日报追加到 ~/.butler/dailies.json（先读旧文件再追加，不存在就当作空数组，不要覆盖）。",
        "   元素格式：{\"id\":\"<昨天日期 yyyy-mm-dd>\",\"title\":\"<日期> 日报\",\"weekStart\":\"<日期>\",\"weekEnd\":\"<日期>\",\"generatedAt\":\"<ISO>\",\"content\":\"<Markdown：昨日主线 / 完成项 / 遗留项 / 今日建议>\"}",
        "6. 完成后回复：一句摘要 + items 数量。",
    ].join("\n");

    let homeDir = null;
    let digestCheckedAt = 0;

    async function resolveHome() {
        if (homeDir) return homeDir;
        try {
            const docs = await request("GET", "/api/config", undefined, 10);
            const list = Array.isArray(docs) ? docs : [docs];
            const doc = list.find((item) => typeof item?.path === "string" && /opencode\.jsonc?$/.test(item.path)) || list[0];
            const parts = String(doc?.path || "").split("/").filter(Boolean);
            const configIndex = parts.lastIndexOf(".config");
            if (configIndex > 0) homeDir = `/${parts.slice(0, configIndex).join("/")}`;
        } catch (error) {
            // 拿不到配置路径时放弃本轮
        }
        return homeDir;
    }

    async function requestText(path, timeout, directory) {
        const options = { timeout: timeout || 10 };
        const key = serverKey();
        if (key) options.server = key;
        if (directory) options.directory = directory;
        const response = await Server.RequestAsync("GET", path, undefined, options);
        if (!response.ok) throw new Error(response.error || `Server request failed (${response.status}).`);
        return response.text;
    }

    async function ingestDigest(force) {
        const result = { home: null, read: false, parsed: false, items: 0, added: 0, updated: 0, error: null };
        if (!force && Date.now() - digestCheckedAt < 60 * 1000) { result.error = "throttled"; return result; }
        digestCheckedAt = Date.now();
        const home = await resolveHome();
        result.home = home;
        if (!home) { result.error = "home-unresolved"; return result; }
        let text;
        try {
            text = await requestText("/api/fs/read/.butler/digest.json", 10, home);
            result.read = true;
        } catch (error) {
            result.error = `read: ${error.message}`;
            return result;
        }
        let digest;
        try {
            digest = JSON.parse(text);
            result.parsed = true;
        } catch (error) {
            result.error = `parse: ${error.message}`;
            return result;
        }
        const incoming = Array.isArray(digest?.items) ? digest.items : [];
        result.items = incoming.length;
        const stamp = digest?.generatedAt ? (Date.parse(digest.generatedAt) || Date.now()) : Date.now();
        if (stamp > digestAt.Get()) digestAt.Set(stamp);
        const current = state().items;
        const byKey = new Map(current.filter((todo) => todo.digestKey).map((todo) => [todo.digestKey, todo]));
        let next = current;
        let dirty = false;
        for (const item of incoming) {
            if (!item?.title) continue;
            const key = `digest:${item.key || item.title}`;
            const existing = byKey.get(key);
            if (existing) {
                const nextLinks = item.links !== undefined ? normalizeLinks(item.links) : existing.links;
                const linksChanged = JSON.stringify(nextLinks || []) !== JSON.stringify(existing.links || []);
                if (!existing.doneAt && (existing.title !== item.title
                    || existing.detail !== (item.detail || "")
                    || existing.priority !== (item.priority || existing.priority)
                    || linksChanged)) {
                    next = next.map((todo) => (todo.id === existing.id ? patchTodo(todo, {
                        title: item.title, priority: item.priority, detail: item.detail || "", links: nextLinks,
                    }) : todo));
                    result.updated += 1;
                    dirty = true;
                }
                continue;
            }
            const todo = newTodo({
                id: System.RandomId(), title: item.title, priority: item.priority,
                detail: item.detail || "", links: item.links, source: "digest",
                session: item.sessionId ? { id: item.sessionId, server: serverKey() } : null,
            });
            todo.digestKey = key;
            next = [...next, todo];
            result.added += 1;
            dirty = true;
        }
        if (dirty) {
            todos.Set({ items: next });
            changed.Fire();
        }
        return result;
    }

    // 定时 automation 统一维护：始终指向「在 Rune 中打开的管家会话」。
    // 每次轻量核对，发现缺失/指向漂移就纠正；已正确则零动作、零弹窗。
    // 没有打开管家时删除同名任务，避免定时唤醒已关闭会话导致全部 MCP 调用失败。
    async function ensureScheduledAutomation({ name, prompt, cron, enabled, label }) {
        const butler = activeButler();
        const server = butler?.server || serverKey();
        const wantSession = enabled && butler?.id ? butler.id : null;
        let list = [];
        try {
            const existing = await request("GET", "/api/experimental/automation", undefined, 10, server);
            list = Array.isArray(existing) ? existing : [];
        } catch (error) {
            return;
        }
        const mine = list.filter((item) => item.name === name);
        if (wantSession) {
            if (mine.some((item) => item.action?.to?.session === wantSession)) return;
            if (!await sessionOnServer(wantSession, server)) return;
            void pruneForeignAutomations(server);
            for (const item of mine) {
                await request("DELETE", `/api/experimental/automation/${Server.EncodeUri(item.id)}`, undefined, 10, server);
            }
            await request("POST", "/api/experimental/automation", {
                sessionID: wantSession,
                name,
                trigger: { type: "cron", cron, tz: "Asia/Shanghai" },
                action: { type: "prompt", prompt, to: { session: wantSession } },
            }, 10, server);
            if (label) Toast?.Info?.(`${label} 已注册`, `指向已打开的管家会话（${endpointOf(server)}）`);
        } else {
            for (const item of mine) {
                await request("DELETE", `/api/experimental/automation/${Server.EncodeUri(item.id)}`, undefined, 10, server);
            }
        }
    }

    async function ensureDigestAutomation() {
        await ensureScheduledAutomation({
            name: DIGEST_AUTOMATION, prompt: DIGEST_PROMPT,
            cron: "0 9 * * *", enabled: digestAuto.Get(), label: "",
        });
    }

    // ---- 周报：automation 在服务器端追加 ~/.butler/weeklies.json，插件读取后展示 ----
    const WEEKLY_AUTOMATION = "butler-weekly-report";
    const WEEKLY_PROMPT = [
        "【管家周报 · 无人值守，不要提问】",
        "任务：整理上周（周一 ~ 周日）的 OpenCode 会话与看板完成项，追加一期周报到 ~/.butler/weeklies.json。",
        "约束：只允许写这个文件。不要改代码、不要 git 操作、不要发消息、不要动其它文件。",
        "",
        "步骤：",
        "1. 用 opencode api get \"/api/session?limit=100\" 与会话数据库（~/.local/share/opencode/opencode.db）整理上周有活动的会话。",
        "2. 读 ~/.butler/weeklies.json（不存在就当作空数组），不要覆盖已有内容。",
        "3. 生成 Markdown 周报 content：本周主线 / 完成项 / 遗留项 / 下周计划，每条一句话，带 PR 或文档链接。",
        "4. 追加元素并写回（UTF-8、无注释）：",
        "{\"id\":\"<weekStart 如 2026-12-14>\",\"weekStart\":\"2026-12-14\",\"weekEnd\":\"2026-12-20\",\"title\":\"第 51 周周报\",\"generatedAt\":\"<ISO>\",\"content\":\"<Markdown>\"}",
        "5. 完成后回复：一句摘要。",
    ].join("\n");

    let weeklyCheckedAt = 0;

    function normalizeWeekly(item, index) {
        if (!item || typeof item !== "object") return null;
        const content = String(item.content || "").trim();
        if (!content) return null;
        const generatedAt = Number(item.generatedAt) || Date.parse(item.generatedAt) || Date.now();
        return {
            id: item.id ? String(item.id) : `week-${item.weekStart || index}-${generatedAt}`,
            title: String(item.title || `周报 ${item.weekStart || ""}`).trim(),
            weekStart: item.weekStart ? String(item.weekStart) : "",
            weekEnd: item.weekEnd ? String(item.weekEnd) : "",
            content,
            generatedAt,
            source: item.source === "manual" ? "manual" : "auto",
        };
    }

    function mergeReports(store, incoming) {
        const current = Array.isArray(store.Get()) ? store.Get() : [];
        const byId = new Map(current.map((item) => [item.id, item]));
        let added = 0;
        for (const item of incoming) {
            const existing = byId.get(item.id);
            if (!existing || existing.generatedAt < item.generatedAt) {
                byId.set(item.id, item);
                added++;
            }
        }
        const next = [...byId.values()].sort((a, b) => b.generatedAt - a.generatedAt).slice(0, 60);
        if (added) store.Set(next);
        return { added, total: next.length };
    }

    const weeklyIngest = { at: 0 };
    const dailyIngest = { at: 0 };

    async function ingestReportFile(store, fileName, throttle, force) {
        const result = { read: false, parsed: false, added: 0, total: 0, error: null };
        if (!force && Date.now() - throttle.at < 60 * 1000) return result;
        throttle.at = Date.now();
        const home = await resolveHome();
        if (!home) { result.error = "home-unresolved"; return result; }
        let text;
        try {
            text = await requestText(`/api/fs/read/.butler/${fileName}`, 10, home);
            result.read = true;
        } catch (error) {
            result.error = `read: ${error.message}`;
            return result;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
            result.parsed = true;
        } catch (error) {
            result.error = `parse: ${error.message}`;
            return result;
        }
        const incoming = (Array.isArray(parsed) ? parsed : []).map(normalizeWeekly).filter(Boolean);
        const merged = mergeReports(store, incoming);
        result.added = merged.added;
        result.total = merged.total;
        return result;
    }

    const ingestWeeklies = (force) => ingestReportFile(weeklies, "weeklies.json", weeklyIngest, force);
    const ingestDailies = (force) => ingestReportFile(dailies, "dailies.json", dailyIngest, force);

    async function ensureWeeklyAutomation() {
        await ensureScheduledAutomation({
            name: WEEKLY_AUTOMATION, prompt: WEEKLY_PROMPT,
            cron: "0 9 * * 1", enabled: weeklyAuto.Get(), label: "周报 automation",
        });
    }

    const DAILY_PROMPT = [
        "【管家日报 · 无人值守，不要提问】",
        "任务：整理昨天的 OpenCode 会话，把日报追加到 ~/.butler/dailies.json。",
        "约束：只允许写这个文件。不要改代码、不要 git 操作、不要发消息、不要动其它文件。",
        "",
        "步骤：",
        "1. 用 opencode api get \"/api/session?limit=100\" 与会话数据库（~/.local/share/opencode/opencode.db）整理昨天的会话活动。",
        "2. 读 ~/.butler/dailies.json（不存在就当作空数组），不要覆盖已有内容。",
        "3. 生成 Markdown content：昨日主线 / 完成项 / 遗留项 / 今日建议，每条一句话，带 PR 或文档链接。",
        "4. 追加元素并写回（UTF-8、无注释）：",
        "{\"id\":\"<昨天日期 yyyy-mm-dd>\",\"title\":\"<日期> 日报\",\"weekStart\":\"<日期>\",\"weekEnd\":\"<日期>\",\"generatedAt\":\"<ISO>\",\"content\":\"<Markdown>\"}",
        "5. 完成后回复：一句摘要。",
    ].join("\n");

    async function requestDailyReport() {
        if (!await sendToButler(`${DAILY_PROMPT}\n\n（用户在看板上点了「立即生成日报」：现在执行一次，结果写入 ~/.butler/dailies.json）`)) return;
        Toast?.Info?.("已请求生成日报", "完成后会出现在报告列表里");
    }

    async function requestWeeklyReport() {
        if (!await sendToButler(`${WEEKLY_PROMPT}\n\n（用户在看板上点了「立即生成」：现在执行一次，结果写入 ~/.butler/weeklies.json）`)) return;
        Toast?.Info?.("已请求生成周报", "完成后会出现在周报列表里");
    }

    // 执行结束回报：worker 会话结束时把结果汇报给管家会话，由管家统一决定登记/通知
    const execState = new Map();
    const BUTLER_WRITE = /butler_(add|update|done|remove)/;
    const REPORT_COOLDOWN_MS = 5 * 60 * 1000;
    // 去重记录放 Store：多个窗口或多个插件实例共享，重载后也不会重复回报
    const reportLog = Store.Value("butler-report-log", {});

    function claimReportSlot(sessionID, nowMs) {
        const log = reportLog.Get() || {};
        if (nowMs - Number(log[sessionID] || 0) < REPORT_COOLDOWN_MS) return false;
        const entries = Object.entries({ ...log, [sessionID]: nowMs })
            .sort((a, b) => b[1] - a[1]).slice(0, 50);
        reportLog.Set(Object.fromEntries(entries));
        return true;
    }

    function execOf(sessionID) {
        if (!execState.has(sessionID)) execState.set(sessionID, { butler: false, tools: [] });
        return execState.get(sessionID);
    }

    function markButlerCall(sessionID) {
        if (sessionID) execOf(sessionID).butler = true;
    }

    // ---- 派活（MCP 内建，不依赖任何节点上的 CLI） ----
    function updateDispatchJob(sessionID, status) {
        const jobs = Array.isArray(dispatchJobs.Get()) ? dispatchJobs.Get() : [];
        const next = jobs.map((job) => (job.session?.id === sessionID
            ? { ...job, status, updatedAt: Date.now() }
            : job));
        if (JSON.stringify(next) !== JSON.stringify(jobs)) dispatchJobs.Set(next);
    }

    function recordDispatchJob(sessionID, { title, directory, server, action }) {
        const jobs = Array.isArray(dispatchJobs.Get()) ? dispatchJobs.Get() : [];
        const existing = jobs.find((job) => job.session?.id === sessionID);
        const entry = {
            id: existing?.id || System.RandomId().slice(0, 8),
            title: title || existing?.title || "",
            session: { id: sessionID },
            directory: directory || existing?.directory || "",
            server: server || existing?.server || "",
            status: "running",
            action,
            createdAt: existing?.createdAt || Date.now(),
            updatedAt: Date.now(),
            runs: [...(existing?.runs || []), { at: Date.now(), title: title || "" }].slice(-20),
        };
        dispatchJobs.Set([entry, ...jobs.filter((job) => job.session?.id !== sessionID)].slice(0, 100));
        return entry;
    }

    async function postPrompt(sessionID, text, server) {
        await Server.RequestAsync(
            "POST", `/api/session/${Server.EncodeUri(sessionID)}/prompt`,
            { text }, { server: server || serverKey(), timeout: 30 },
        );
    }

    async function dispatchTask({ title, brief, session_id, match, directory, model, agent, server, no_reuse }) {
        if (!String(brief || "").trim()) throw new Error("brief is required.");
        const target = server || serverKey();

        // 1. 显式指定会话 → 直接续接
        if (session_id) {
            await postPrompt(session_id, brief, target);
            const job = recordDispatchJob(session_id, { title, directory, server: target, action: "sent" });
            return { action: "sent", session_id, job_id: job.id, title: title || "" };
        }

        // 2. 语义匹配已有会话（与 CLI --match 一致）
        if (!no_reuse) {
            const keyword = String(match || title || "").trim();
            if (keyword) {
                const candidates = await listSessions({ query: keyword, directory: directory || "", limit: 10 });
                for (const cand of candidates) {
                    if (!cand.score) continue;
                    const busy = await sessionBusy(cand.id, target);
                    if (busy) continue;
                    await postPrompt(cand.id, brief, target);
                    const job = recordDispatchJob(cand.id, { title, directory: cand.directory, server: target, action: "matched" });
                    return { action: "matched", session_id: cand.id, job_id: job.id, matched_title: cand.title };
                }
            }
        }

        // 3. 新建会话
        const body = { title: title || "butler 派活", location: { directory: directory || resolveHome() || "" } };
        const useModel = model || modelPref.Get();
        if (useModel) {
            const [providerID, ...rest] = String(useModel).split("/");
            const id = rest.join("/");
            if (id) body.model = { providerID, id };
        }
        if (agent) body.agent = agent;
        const response = await Server.RequestAsync("POST", "/api/session", body, { server: target, timeout: 30 });
        const created = response?.json?.data ?? response?.json ?? response;
        const sessionID = created?.id;
        if (!sessionID) throw new Error(`创建会话失败：${JSON.stringify(created).slice(0, 200)}`);
        await postPrompt(sessionID, brief, target);
        const job = recordDispatchJob(sessionID, { title, directory, server: target, action: "spawned" });
        return { action: "spawned", session_id: sessionID, job_id: job.id };
    }

    async function sessionBusy(sessionID, server) {
        try {
            const response = await Server.RequestAsync(
                "GET", `/api/session/${Server.EncodeUri(sessionID)}`,
                undefined, { server: server || serverKey(), timeout: 10 },
            );
            const info = response?.json?.data ?? response?.json;
            const t = info?.time || {};
            return Boolean(info && ((t.busy || 0) > (t.idle || 0)));
        } catch (error) {
            return false;
        }
    }

    // worker 是否值得回报：Rune 中打开的会话，或在 ~/.butler/jobs.json 登记的 worker
    let jobsCache = { at: 0, ids: new Set() };
    async function watchedSession(sessionID) {
        if (Sessions.Open().some((item) => item.id === sessionID)) return true;
        if ((dispatchJobs.Get() || []).some((job) => job.session?.id === sessionID)) return true;
        if (Date.now() - jobsCache.at > 60 * 1000) {
            jobsCache = { at: Date.now(), ids: new Set() };
            try {
                const home = await resolveHome();
                if (home) {
                    const text = await requestText("/api/fs/read/.butler/jobs.json", 5, home);
                    const jobs = JSON.parse(text);
                    for (const job of Array.isArray(jobs?.jobs) ? jobs.jobs : []) {
                        const id = job?.session?.id || job?.sessionId;
                        if (id) jobsCache.ids.add(id);
                    }
                }
            } catch (error) {
                // 没有登记表时只看 Rune 打开的会话
            }
        }
        return jobsCache.ids.has(sessionID);
    }

    async function lastAssistantText(sessionID, server) {
        try {
            const response = await Server.RequestAsync(
                "GET", `/api/session/${Server.EncodeUri(sessionID)}/message?type=assistant&order=desc&limit=1`,
                undefined, { server, timeout: 10 },
            );
            if (!response.ok) return "";
            const messages = response.json?.data ?? response.json;
            const message = Array.isArray(messages) ? messages[0] : null;
            const parts = Array.isArray(message?.content) ? message.content : [];
            return parts.filter((part) => part?.type === "text").map((part) => part.text).join("\n").trim();
        } catch (error) {
            return "";
        }
    }

    async function lastUserText(sessionID, server) {
        try {
            const response = await Server.RequestAsync(
                "GET", `/api/session/${Server.EncodeUri(sessionID)}/message?type=user&order=desc&limit=1`,
                undefined, { server, timeout: 10 },
            );
            if (!response.ok) return "";
            const messages = response.json?.data ?? response.json;
            const message = Array.isArray(messages) ? messages[0] : null;
            return String(message?.text || "").trim();
        } catch (error) {
            return "";
        }
    }

    // 子会话（subagent）不是用户，也不是 worker：不通知管家、不回报
    function isSubagentSession(sessionID) {
        try {
            return Boolean(Sessions.Get(sessionID)?.parentId);
        } catch (error) {
            return false;
        }
    }

    function isExempt(sessionID) {
        return Boolean(sessionID && exempt.Get()?.[sessionID]);
    }

    // 节点级豁免：匹配 ServerInfo.key 或该节点的地址
    function isExemptServer(serverId) {
        if (!serverId) return false;
        const map = exemptServers.Get() || {};
        if (map[serverId]) return true;
        const endpoint = endpointOf(serverId);
        return Boolean(endpoint && map[endpoint]);
    }

    // 会话豁免与节点豁免叠加：任一命中即不转发
    function isSuppressed(sessionID, eventServer) {
        if (isExempt(sessionID)) return true;
        if (isExemptServer(eventServer)) return true;
        try {
            return isExemptServer(Sessions.Get(sessionID)?.serverId);
        } catch (error) {
            return false;
        }
    }

    function toggleExempt(sessionID) {
        if (!sessionID) return;
        const current = exempt.Get() || {};
        const next = { ...current };
        if (next[sessionID]) delete next[sessionID];
        else next[sessionID] = true;
        exempt.Set(next);
        Toast?.Info?.(next[sessionID] ? "已豁免：不再转发给管家" : "已取消豁免：恢复转发", sessionID);
    }

    function setExemptServer(serverId, on) {
        if (!serverId) return;
        const current = exemptServers.Get() || {};
        const next = { ...current };
        if (on) next[serverId] = true;
        else delete next[serverId];
        exemptServers.Set(next);
        Toast?.Info?.(on ? "节点已豁免：该节点的消息不再转发" : "节点已恢复转发", endpointOf(serverId));
    }

    // 服务器 key -> 可访问的地址（跨节点时管家查询/续接会话必须带上它）
    function endpointOf(serverId) {
        try {
            if (!serverId) return "";
            return Servers?.Endpoint?.(serverId)?.url || serverId;
        } catch (error) {
            return serverId || "";
        }
    }

    function serverLabel(sessionID) {
        try {
            return endpointOf(Sessions.Get(sessionID)?.serverId);
        } catch (error) {
            return "";
        }
    }

    async function sessionExists(sessionID, server) {
        try {
            const response = await Server.RequestAsync(
                "GET", `/api/session/${Server.EncodeUri(sessionID)}`,
                undefined, { server, timeout: 10 },
            );
            return Boolean(response?.ok);
        } catch (error) {
            return false;
        }
    }

    // 用户消息也算一种「待判定」事件：通知管家，但明确说明这不是发给它的任务
    const lastUserNotified = new Map();

    async function notifyButlerUserMessage(butler, sessionID, eventServer) {
        if (isSubagentSession(sessionID)) return;
        // 读消息用会话所在的 server；发给管家必须用管家所在的 server
        const readServer = eventServer || Sessions.Get(sessionID)?.serverId || butler.server || serverKey();
        const butlerServer = butler.server || serverKey();
        const text = await lastUserText(sessionID, readServer);
        if (!text) return;
        // 插件自发消息（通知/回报/看板回答/派活简报）不算用户新需求，避免回声循环
        if (PLUGIN_MSG.test(text) || /^【看板/.test(text)) return;
        if (/^You are a subagent spawned by another session/.test(text)) return;
        if (lastUserNotified.get(sessionID) === text) return;
        lastUserNotified.set(sessionID, text);
        const info = Sessions.Get(sessionID);
        const title = info?.title || sessionID;
        const repo = repoOf(info?.directory || "");
        const excerpt = text.length > 500 ? `${text.slice(0, 500)}…` : text;
        const message = [
            `【用户消息】用户向会话「${title}」${repo ? `（${repo}）` : ""}发送了一条消息。`,
            `会话：${sessionID}（server: ${endpointOf(readServer)}）`,
            "",
            "内容（截取）：",
            excerpt,
            "",
            "注意：这是用户发给上面那个会话的消息，不是发给你的，也不是让你执行的任务。",
            "请判定：这条消息是否需要在看板中跟踪？",
            "1. 先 butler_list 查看是否已有对应条目，避免重复。",
            `2. 没有 → butler_add 登记：标题概括用户要什么，detail 写背景与来源会话，project 填 ${repo || "对应项目"}，session_id 关联该会话；会话正在执行就用 status active，还没开始就 planned。`,
            "3. 已有 → butler_update 更新 detail 或 status，必要时补 links。",
            "4. 纯闲聊、已有条目完全覆盖、或无需你跟进 → 忽略，不打扰用户。",
        ].join("\n");
        try {
            await Server.RequestAsync("POST", `/api/session/${Server.EncodeUri(butler.id)}/prompt`, { text: message }, { server: butlerServer, timeout: 15 });
        } catch (error) {
            // 通知失败时静默
        }
    }

    async function reportToButler(butler, sessionID, outcome, tools, eventServer) {
        const info = Sessions.Get(sessionID);
        const title = info?.title || sessionID;
        const repo = repoOf(info?.directory || "");
        const shown = tools.slice(0, 6).join(", ") + (tools.length > 6 ? " …" : "");
        // 读消息用会话所在的 server（事件来源优先）；发给管家必须用管家所在的 server
        const readServer = eventServer || info?.serverId || butler.server || serverKey();
        const butlerServer = butler.server || serverKey();
        const [reply, userInput] = await Promise.all([
            lastAssistantText(sessionID, readServer),
            lastUserText(sessionID, readServer),
        ]);
        const excerpt = reply ? (reply.length > 600 ? `…${reply.slice(-600)}` : reply) : "";
        const userExcerpt = userInput ? (userInput.length > 500 ? `${userInput.slice(0, 500)}…` : userInput) : "";
        const text = [
            `【worker 回报】${title}${repo ? ` · ${repo}` : ""} · ${outcome}`,
            `会话：${sessionID}（server: ${endpointOf(readServer)}）`,
            `本轮工具：${tools.length ? `${shown}（${tools.length} 个）` : "无"}`,
            "",
            "最近用户输入（截取）：",
            userExcerpt || "（读取失败，请自行查看会话）",
            "",
            excerpt ? "最后回复（截取）：" : "最后回复：读取失败，请自行查看会话。",
            ...(excerpt ? [excerpt] : []),
            "",
            "请按步骤处理，不要跳过：",
            "1. 查会话：优先 `butler_sessions({ query: \"<项目或关键词>\" })` 找历史会话与关联条目；需要读全文时，用 `opencode api get \"/api/session/<会话ID>/message?type=user&order=desc&limit=1\" --server <server>`（或 `type=assistant`）。**--server 必须用上面括号里的地址**（跨节点时不带会查不到）。",
            "2. 判定：对照「最近用户输入」检查用户要求是否都已满足，再提取「结论 / 遗留问题 / 等用户决定的问题」。worker 说「无用户动作」不等于真没有：用户输入里还有未完成的请求（如「重启后要能自动恢复」「帮我确认 X」）→ 必须登记。若这段回报只是管家响应【用户消息】通知做的看板维护，直接忽略，不重复判定。",
            "3. 登记、转达或派活（全部用 MCP 工具，不依赖节点 CLI）：",
            "   - 有等用户决定的问题或未完成的用户请求 → butler_add（标题写问题，detail 写背景和选项，尽量带 form: single/multi/text，links 关联 PR/文档）",
            "   - 已有对应条目 → butler_update 更新 detail / status（顺带把状态从 active 改为 review/blocked）",
            "   - 需要把用户回复转达给关联会话 → butler_send({ session_id, text })，不要自己做",
            "   - 需要派新任务或续接 → butler_dispatch({ session_id | match, brief, title })，先看 butler_sessions 再决定",
            "   - 查看派活状态 / 中断 → butler_jobs / butler_stop；已豁免的会话与节点不会发来回报",
            "   - 确实没有新的用户动作 → 忽略，不打扰用户。",
        ].join("\n");
        try {
            await Server.RequestAsync("POST", `/api/session/${Server.EncodeUri(butler.id)}/prompt`, { text }, { server: butlerServer, timeout: 15 });
        } catch (error) {
            // 汇报失败时静默
        }
    }

    // 插件自发消息前缀（不是用户的新需求，不通知也不再回报）
    const PLUGIN_MSG = /^【(用户消息|worker 回报|看板回答|看板回复|任务)/;

    // 只向「在 Rune 中打开」的管家会话投递：否则 MCP 写工具会报
    // This session isn't open in OpenCode (Rune)，形成通知空转
    function activeButler() {
        const saved = butlerSession.Get();
        let open = [];
        try {
            open = Sessions.Open() || [];
        } catch (error) {
            open = [];
        }
        const isOpen = (link) => open.some((item) => item.id === link?.id);
        if (saved?.id && isOpen(saved)) return saved;
        // 回退：打开的会话里找 butler agent 或标题带「管家」
        const fallback = open.find((item) => item.agent === "butler" || /管家/.test(item.title || ""));
        if (fallback) return { id: fallback.id, server: fallback.serverId || saved?.server || serverKey() };
        return null;
    }

    async function onSessionEvent(ev) {
        const type = ev?.type || "";
        const sessionID = ev?.data?.sessionID || ev?.data?.session?.id;
        if (!sessionID) return;
        const state = execOf(sessionID);
        if (type === "session.execution.started") {
            state.butler = false;
            state.tools = [];
            // 用户刚发出消息：让管家判定是否需要看板跟踪（明确告知不是发给管家的）
            const butler = activeButler();
            if (watchExec.Get() && butler?.id && butler.id !== sessionID && !isSuppressed(sessionID, ev?.serverId)) {
                void notifyButlerUserMessage(butler, sessionID, ev?.serverId || undefined);
            }
        } else if (type === "session.tool.input.started") {
            const name = String(ev?.data?.name || "");
            if (BUTLER_WRITE.test(name)) state.butler = true;
            if (name && state.tools.length < 12) state.tools.push(name);
            // 管家纪律：不能自己开 subagent 执行任务，派活要用 butler spawn
            const currentButler = activeButler();
            if (/^(subagent|task)$/.test(name) && currentButler?.id === sessionID) {
                Toast?.Error?.("管家不应该执行任务", "请用 butler_dispatch 派活给 worker，不要开 subagent");
            }
        } else if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(type)) {
            const outcome = type.split(".").pop();
            const butler = activeButler();
            const now = Date.now();
            const eventServer = ev?.serverId || undefined;
            // 会话必须真实存在（在事件来源 server 上查），否则不回报，避免幽灵会话刷屏
            const exists = watchExec.Get() && butler?.id && butler.id !== sessionID
                ? await sessionExists(sessionID, eventServer || butler.server || serverKey())
                : false;
            // 回声抑制：若本次执行只是响应插件通知（最近用户输入是插件自发消息），
            // 且本轮动了 butler_* 写工具，就不再把这次看板维护回报一次
            const lastUser = await lastUserText(sessionID, eventServer || butler?.server || serverKey());
            const echoButlerAction = PLUGIN_MSG.test(lastUser) && state.tools.some((name) => BUTLER_WRITE.test(name));
            const deliver = exists
                && !echoButlerAction
                && !isSuppressed(sessionID, eventServer)
                && !isSubagentSession(sessionID)
                && await watchedSession(sessionID)
                && claimReportSlot(sessionID, now);
            if (deliver) {
                void reportToButler(butler, sessionID, outcome, state.tools, eventServer);
            }
            updateDispatchJob(sessionID, outcome);
            state.butler = false;
            state.tools = [];
        }
    }

    if (Server.OnEvent) {
        Server.OnEvent("session.execution.", { server: "*" }).Connect(onSessionEvent);
        Server.OnEvent("session.tool.input.", { server: "*" }).Connect(onSessionEvent);
    }

    // 设为管家时，如果服务器上存在但 butler agent，自动切换该会话的 agent（权限更严）
    async function applyButlerAgent(link) {
        const server = link.server || serverKey();
        try {
            const response = await Server.RequestAsync("GET", "/api/agent", undefined, { server, timeout: 10 });
            const agents = response?.json?.data ?? response?.json ?? [];
            if (!Array.isArray(agents) || !agents.some((agent) => agent.id === "butler")) return false;
            await Server.RequestAsync(
                "POST", `/api/session/${Server.EncodeUri(link.id)}/agent`,
                { agent: "butler" }, { server, timeout: 10 },
            );
            return true;
        } catch (error) {
            return false;
        }
    }

    function setButlerSession() {
        const routed = Sessions.Routed();
        if (!routed?.id) {
            Toast?.Info?.("没有打开的会话");
            return;
        }
        const currentButler = activeButler();
        if (!currentButler || currentButler.id !== routed.id) {
            Toast?.Error?.(
                "该会话未在 Rune 中打开",
                `当前打开的管家：${currentButler?.id || "无"}；待设为管家：${routed.id}。请保持该会话标签页在 Rune 中打开`,
            );
            return;
        }
        const link = { id: routed.id, server: routed.serverId || serverKey() };
        butlerSession.Set(link);
        Toast?.Info?.("管家会话已设置", routed.title || routed.id);
        void applyButlerAgent(link).then((applied) => {
            if (applied) Toast?.Info?.("已切换管家 agent", "后续消息以 butler agent 执行（权限受限）");
            else Toast?.Info?.("未切换 agent", "服务器上没有 butler agent，保持当前 agent");
        });
    }

    function openSession(link) {
        if (!link?.id) return;
        const server = resolveServer(link.id, link.server);
        try {
            Tabs.Open({ sessionId: link.id, server, focus: true });
        } catch (error) {
            try {
                Tabs.Open({ sessionId: link.id, focus: true });
            } catch (error2) {
                Toast?.Error?.("跳转失败", String(error2.message || error2));
            }
        }
    }

    function addTodo(titleOverride) {
        const raw = (titleOverride || entry.Text() || "").trim();
        if (!raw) return;
        let title = raw;
        let priority;
        const parsed = parsePriority(raw);
        if (parsed) {
            priority = parsed;
            title = raw.replace(/^\s*P[012]\b[\s:：|,，-]*/i, "").trim() || raw;
        }
        // 手动登记的事项默认是「计划」，自己开始做了再切到进行中
        const item = newTodo({ id: System.RandomId(), title, priority, source: "manual", status: "planned" });
        todos.Set({ items: [...state().items, item] });
        entry.SetText("");
        changed.Fire();
    }

    function setStatus(id, status) {
        todos.Set({ items: state().items.map((item) => (item.id === id ? patchTodo(item, { status }) : item)) });
        changed.Fire();
    }

    function toggleDone(id) {
        const items = state().items;
        const todo = items.find((item) => item.id === id);
        if (!todo) return;
        const next = items.map((item) => (item.id === id
            ? patchTodo(item, { status: isOpen(item) ? "done" : "review" })
            : item));
        todos.Set({ items: next });
        changed.Fire();
    }

    // ---- 附件 ----
    // 文件本体存插件数据目录，看板 Store 只存元数据。
    // 已完成条目的附件保留 30 天；条目删除时立即清理；全局超限时只回收已完成条目的。
    function attachmentsSupported() {
        return Boolean(App?.PluginDataDir && Process?.RunAsync);
    }

    function attachmentRoot() {
        try {
            const base = App?.PluginDataDir?.();
            return base ? `${base}/attachments` : "";
        } catch (error) {
            return "";
        }
    }

    async function runSh(script, args, timeout = 20) {
        try {
            return await Process.RunAsync({ program: "sh", args: ["-c", script, "_", ...(args || [])], timeout });
        } catch (error) {
            return { ok: false, stdout: "", stderr: String(error?.message || error) };
        }
    }

    function formatBytes(size) {
        if (!Number.isFinite(size) || size <= 0) return "";
        if (size < 1024) return `${size} B`;
        if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
        return `${(size / 1024 / 1024).toFixed(1)} MB`;
    }

    // 文件选择：优先 Rune 官方原生选择器（跨平台、可多选），否则按平台尝试系统命令。
    // 返回路径数组；取消返回 []；没有可用的选择器返回 null。
    async function pickFiles() {
        try {
            if (Workspace?.PickFileAsync) {
                const picked = await Workspace.PickFileAsync({});
                return Array.isArray(picked) ? picked : [];
            }
        } catch (error) {
            // 选择器不可用时回退系统命令
        }
        const attempts = [
            { program: "osascript", args: ["-e", 'POSIX path of (choose file with prompt "选择要添加的文件")'] },
            { program: "zenity", args: ["--file-selection", "--title=选择要添加的文件"] },
            { program: "kdialog", args: ["--getopenfilename", ".", "--title", "选择要添加的文件"] },
        ];
        for (const attempt of attempts) {
            try {
                const result = await Process.RunAsync({ ...attempt, timeout: 600 });
                if (result?.error) continue; // 该命令不存在，试下一个
                if (!result?.ok) return []; // 用户取消
                const picked = String(result.stdout || "").trim();
                return picked ? [picked] : [];
            } catch (error) {
                continue;
            }
        }
        return null;
    }

    async function pickAndAttach(todo) {
        const picked = await pickFiles();
        if (picked === null) {
            Toast?.Info?.("没有可用的文件选择器", "请手动输入文件路径");
            attachExpanded.add(todo.id);
            attachToggled.Fire();
            return;
        }
        for (const path of picked) await attachFile(todo, path);
    }

    // agent 通过 MCP 传 base64 内容时，落盘到本地附件目录，变成普通本地附件
    async function materializeAttachment(todoId, attachment) {
        if (!attachment?.data && !(attachment?.fetch && (attachment?.path || attachment?.url))) return attachment;
        const root = attachmentRoot();
        if (!root) throw new Error("附件目录不可用（Rune 版本过旧？）");
        const name = String(attachment.name || "file").split("/").pop() || "file";
        const dir = `${root}/${todoId}`;
        const writeLocal = async (content) => {
            const result = await Process.RunAsync({
                program: "sh",
                args: ["-c", 'mkdir -p "$1" && cat > "$1/$2" && wc -c < "$1/$2"', "_", dir, name],
                stdin: content,
            });
            if (!result?.ok) throw new Error(`附件写入失败：${(result?.stderr || "未知错误").trim().slice(0, 200)}`);
            const size = parseInt(String(result.stdout || "0").trim(), 10) || 0;
            return { id: attachment.id, name, path: `${dir}/${name}`, size, mime: attachment.mime, origin: "local", at: Date.now() };
        };
        if (attachment.fetch && attachment.url && !attachment.data) {
            // 走网络下载（临时文件服务或任意 URL），再写到你机器上
            const response = await Http.FetchAsync({ url: String(attachment.url), timeout: 60 });
            if (!response?.ok) throw new Error(`下载失败（HTTP ${response?.status ?? "?"}）${response?.error ? `：${response.error}` : ""}`);
            return writeLocal(String(response.text || ""));
        }
        if (attachment.fetch && attachment.path && !attachment.data) {
            // 从 opencode 服务器读取文件（fs/read 以 home 为根），再写到你机器上
            const relative = String(attachment.path).replace(/^\.?\//, "");
            const home = await resolveHome();
            const content = await requestText(`/api/fs/read/${relative}`, 30, home);
            return writeLocal(content);
        }
        // openssl 在 macOS 与 Linux 都有；printf 避免 base64 尾随换行影响解码
        const result = await runSh(
            'mkdir -p "$1" && printf %s "$2" | openssl base64 -d -A > "$1/$3" && wc -c < "$1/$3"',
            [dir, String(attachment.data), name],
        );
        if (!result?.ok) throw new Error(`附件写入失败：${(result?.stderr || "未知错误").trim().slice(0, 200)}`);
        const size = parseInt(String(result.stdout || "0").trim(), 10) || 0;
        return {
            id: attachment.id, name, path: `${dir}/${name}`, size,
            mime: attachment.mime, origin: "local", at: Date.now(),
        };
    }

    // 供 agent 读取本地附件内容（MCP butler_attachment）：仅文本，限大小
    async function readAttachment(todoId, name, maxBytes = 256 * 1024) {
        const todo = state().items.find((item) => item.id === todoId);
        if (!todo) throw new Error(`Unknown todo id: ${todoId}`);
        const attachment = (todo.attachments || []).find((a) => a.name === name);
        if (!attachment) throw new Error(`附件不存在：${name}`);
        if (attachment.origin !== "local" || !attachment.path) throw new Error("这不是本地附件，无法读取内容");
        if (attachment.expiredAt) throw new Error("附件已被清理");
        const result = await runSh(
            'test -f "$1" || { echo "文件不存在" >&2; exit 1; }; s=$(wc -c < "$1"); [ "$s" -le "$2" ] || { echo "too-big:$s" >&2; exit 1; }; cat "$1"',
            [attachment.path, String(maxBytes)],
        );
        if (!result?.ok) {
            const reason = String(result?.stderr || "").trim();
            if (reason.startsWith("too-big:")) throw new Error(`附件过大（${reason.slice(8)} 字节，上限 ${maxBytes}）`);
            throw new Error(reason || "读取失败");
        }
        const text = String(result.stdout || "");
        if (text.includes("\u0000")) throw new Error("二进制附件无法读取，请用「打开」在本地查看");
        return { name, size: attachment.size ?? text.length, text };
    }

    async function attachFile(todo, rawPath) {
        const source = String(rawPath || "").trim();
        if (!source) {
            Toast?.Info?.("先填写文件路径");
            return;
        }
        const root = attachmentRoot();
        if (!root) {
            Toast?.Error?.("附件目录不可用");
            return;
        }
        const dir = `${root}/${todo.id}`;
        const result = await runSh(
            'mkdir -p "$1" && cp "$2" "$1/" && wc -c < "$1/$(basename "$2")" && basename "$2"',
            [dir, source],
        );
        if (!result?.ok) {
            Toast?.Error?.("导入失败", (result?.stderr || "文件不存在或不可读").trim().slice(0, 200));
            return;
        }
        const lines = String(result.stdout || "").trim().split("\n");
        const name = lines[lines.length - 1];
        const size = parseInt(lines[lines.length - 2], 10) || 0;
        const attachment = {
            id: System.RandomId(), name, path: `${dir}/${name}`, size,
            origin: "local", at: Date.now(),
        };
        const items = state().items.map((item) => (item.id === todo.id
            // 同名文件重复导入时替换旧记录
            ? patchTodo(item, { attachments: [...(item.attachments || []).filter((a) => a.name !== name), attachment] })
            : item));
        todos.Set({ items });
        attachEditor.SetText("");
        attachExpanded.delete(todo.id);
        attachToggled.Fire();
        changed.Fire();
        Toast?.Info?.("已添加附件", name);
    }

    async function removeAttachment(todo, attachment) {
        if (attachment.origin === "local" && attachment.path) {
            await runSh('rm -f "$1"', [attachment.path]);
        }
        const items = state().items.map((item) => (item.id === todo.id
            ? patchTodo(item, { attachments: (item.attachments || []).filter((a) => a.id !== attachment.id) })
            : item));
        todos.Set({ items });
        changed.Fire();
    }

    function openAttachment(attachment) {
        if (attachment.origin === "local" && attachment.path && !attachment.expiredAt) {
            if (!System.OpenPath?.(attachment.path)) System.Reveal?.(attachment.path);
        } else if (attachment.url) {
            System.OpenExternal(attachment.url);
        } else {
            Toast?.Info?.("该附件只登记了路径", attachment.path || attachment.name);
        }
    }

    let lastCleanup = 0;

    async function cleanupAttachments(force) {
        const root = attachmentRoot();
        if (!root) return;
        const nowMs = Date.now();
        if (!force && nowMs - lastCleanup < 60 * 60 * 1000) return;
        lastCleanup = nowMs;
        const items = state().items;
        const cutoff = nowMs - ATTACH_RETENTION_MS;
        const next = [];
        let changedItems = false;
        for (const item of items) {
            const hasLocal = (item.attachments || []).some((a) => a.origin === "local" && !a.expiredAt);
            const expiredByAge = !isOpen(item) && (item.doneAt || item.updatedAt || 0) < cutoff;
            if (hasLocal && expiredByAge) {
                await runSh('rm -rf "$1"', [`${root}/${item.id}`]);
                next.push({
                    ...item,
                    attachments: item.attachments.map((a) => (a.origin === "local" && !a.expiredAt ? { ...a, expiredAt: nowMs } : a)),
                });
                changedItems = true;
            } else {
                next.push(item);
            }
        }
        // 条目已删除的孤儿目录
        const ids = new Set(items.map((item) => item.id));
        const listing = await runSh('ls -1 "$1" 2>/dev/null || true', [root]);
        for (const name of String(listing?.stdout || "").split("\n").map((line) => line.trim()).filter(Boolean)) {
            if (!ids.has(name)) await runSh('rm -rf "$1"', [`${root}/${name}`]);
        }
        // 全局容量：只从已完成条目里按最旧优先回收，未完成条目的附件不动
        const du = await runSh('du -sk "$1" 2>/dev/null | cut -f1', [root]);
        let totalKb = parseInt(String(du?.stdout || "0"), 10) || 0;
        const limitKb = ATTACH_MAX_TOTAL_MB * 1024;
        if (totalKb > limitKb) {
            const reclaimable = next
                .filter((item) => !isOpen(item) && (item.attachments || []).some((a) => a.origin === "local" && !a.expiredAt))
                .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
            for (const item of reclaimable) {
                if (totalKb <= limitKb) break;
                const size = await runSh('du -sk "$1" 2>/dev/null | cut -f1', [`${root}/${item.id}`]);
                const kb = parseInt(String(size?.stdout || "0"), 10) || 0;
                await runSh('rm -rf "$1"', [`${root}/${item.id}`]);
                totalKb -= kb;
                const index = next.findIndex((entry) => entry.id === item.id);
                if (index >= 0) {
                    next[index] = {
                        ...next[index],
                        attachments: next[index].attachments.map((a) => (a.origin === "local" && !a.expiredAt ? { ...a, expiredAt: nowMs } : a)),
                    };
                    changedItems = true;
                }
            }
        }
        if (changedItems) todos.Set({ items: next });
    }

    function removeTodo(id) {
        todos.Set({ items: state().items.filter((item) => item.id !== id) });
        const root = attachmentRoot();
        if (root) void runSh('rm -rf "$1"', [`${root}/${id}`]);
        changed.Fire();
    }

    function toggleCleared() {
        showCleared = !showCleared;
        clearedToggled.Fire();
    }

    function toggleGroupDone(key) {
        if (expandedDone.has(key)) expandedDone.delete(key);
        else expandedDone.add(key);
        doneToggled.Fire();
    }

    function groupBlock(group) {
        const groupOpen = group.items.filter(isOpen).sort(byStatus);
        const groupDone = group.items.filter((todo) => !isOpen(todo))
            .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)).slice(0, 5);
        const lead = group.kind === "status"
            ? STATUS_COLOR[group.status]
            : group.openCount ? "accent" : "status-success";
        const nodes = [
            ui.row({ key: `grp-${group.key}`, align: "center", gap: 8, w: "full", h: 32, pad: 10, radius: 8,
                fill: "surface-1", border: "border-weak", borderWidth: 1, shrink: false }, [
                bar(lead, 14),
                ui.text(group.title, { size: 13, weight: "medium", grow: 1, minW: 0, truncate: true }),
                ...(group.sub ? [ui.text(group.sub, { size: 10, color: "text-weaker", shrink: false })] : []),
                ui.text(`${group.openCount} 待验收`, {
                    size: 10, color: group.openCount ? "accent" : "text-weaker",
                    pad: 2, fill: "accent-subtle", radius: 4, tabular: true, shrink: false,
                }),
                ...(group.doneCount ? [ui.text(`${group.doneCount} 完成`, {
                    size: 10, color: "status-success",
                    pad: 2, fill: "status-success-bg", radius: 4, tabular: true, shrink: false,
                })] : []),
                ...(group.link ? [
                    ui.button({
                        text: isExempt(group.link.id) ? "豁免 ✓" : "豁免",
                        size: "small", variant: "ghost",
                        help: "开启后该会话的消息与回报不再转发给管家",
                        onPress: () => toggleExempt(group.link.id),
                    }),
                    ui.button({
                        text: "打开", size: "small", variant: "ghost",
                        onPress: () => openSession(group.link),
                    }),
                ] : []),
            ]),
            ...groupOpen.map((todo) => todoCard(todo, true)),
        ];
        if (group.doneCount) {
            const expanded = expandedDone.has(group.key);
            nodes.push(ui.row({
                key: `done-toggle-${group.key}`, align: "center", gap: 8, w: "full", h: 24, shrink: false,
                cursor: "pointer", onPress: () => toggleGroupDone(group.key),
            }, [
                ui.col({ w: 12, shrink: false }),
                ui.text(expanded ? "▾" : "▸", { size: 9, color: "text-weaker", shrink: false }),
                ui.text(`${group.doneCount} 已完成`, { size: 10, color: "text-weaker" }),
                ui.col({ grow: 1 }),
                ui.text(expanded ? "收起" : "展开", { size: 10, color: "text-weaker" }),
            ]));
            if (expanded) for (const todo of groupDone) nodes.push(todoCard(todo, true));
        }
        return nodes;
    }

    function clearDone() {
        const doneIds = state().items.filter((item) => !isOpen(item)).map((item) => item.id);
        todos.Set({ items: state().items.filter(isOpen) });
        const root = attachmentRoot();
        if (root) for (const id of doneIds) void runSh('rm -rf "$1"', [`${root}/${id}`]);
        changed.Fire();
    }

    function bar(color, height) {
        return ui.col({ w: 3, h: height || 14, fill: color, radius: 2, shrink: false });
    }

    function sectionHeader(title, count, color) {
        return ui.row({ key: `sec-${title}`, align: "center", gap: 8, w: "full", h: 24, shrink: false }, [
            bar(color || "accent", 12),
            ui.text(title, { size: 13, weight: "medium" }),
            ui.text(count === undefined ? "" : String(count), { size: 11, color: "text-weaker", tabular: true }),
        ]);
    }

    function kpiCard(value, label, color, sub, symbol, bg) {
        const active = color && color !== "text-weak";
        return ui.col({
            key: `kpi-${label}`, grow: 1, minW: 0, fill: "surface-1", radius: 10,
            border: "border-weak", borderWidth: 1, pad: 14, gap: 4,
        }, [
            ui.row({ align: "center", gap: 10, w: "full" }, [
                ui.col({ w: 4, h: 38, fill: active ? color : "text-weaker", radius: 2, shrink: false }),
                ui.col({ grow: 1, minW: 0, gap: 3 }, [
                    ui.text(label, { size: 12, color: "text-weak", truncate: true }),
                    ui.text(String(value), { size: 26, weight: "semibold", tabular: true, color: active ? color : "text-base" }),
                    ui.text(sub || " ", { size: 11, color: "text-weaker", truncate: true }),
                ]),
                ...(symbol ? [ui.col({
                    w: 32, h: 32, fill: bg || "surface-2", radius: 8, align: "center", shrink: false,
                }, [ui.text(symbol, { size: 14, color: active ? color : "text-weak", weight: "medium" })])] : []),
            ]),
        ]);
    }

    function card(key, title, children, color, grow) {
        return ui.col({
            key, fill: "surface-1", radius: 10,
            border: "border-weak", borderWidth: 1, pad: 14, gap: 8, shrink: false,
            ...(grow ? { grow: 1, minW: 0 } : { w: "full" }),
        }, [sectionHeader(title, undefined, color), ...children]);
    }

    function progressBar(segments) {
        return ui.row({ align: "center", gap: 2, w: "full", h: 8, radius: 4, clip: true }, segments);
    }

    function progressCard(doneCount, openCount, doneToday, grow) {
        const total = doneCount + openCount;
        const pct = total ? Math.round((doneCount / total) * 100) : 0;
        const segments = [];
        if (doneCount) segments.push(ui.col({ grow: doneCount, h: 8, fill: "status-success", shrink: false }));
        if (openCount) segments.push(ui.col({ grow: openCount, h: 8, fill: "accent", shrink: false }));
        if (!segments.length) segments.push(ui.col({ grow: 1, h: 8, fill: "border-weak" }));
        const activeN = state().items.filter((t) => isOpen(t) && statusOf(t) === "active").length;
        const reviewN = state().items.filter((t) => isOpen(t) && statusOf(t) === "review").length;
        return ui.col({
            key: "card-progress", fill: "surface-1", radius: 10,
            border: "border-weak", borderWidth: 1, pad: 14, gap: 8, shrink: false,
            ...(grow ? { grow: 1, minW: 0 } : { w: "full" }),
        }, [
            ui.row({ align: "center", gap: 8, w: "full", h: 24 }, [
                bar("status-success", 12),
                ui.text("完成进度", { size: 13, weight: "medium", grow: 1, minW: 0 }),
                ui.text(`${doneCount} / ${total}`, { size: 10, color: "text-weaker", tabular: true, shrink: false }),
            ]),
            ui.row({ align: "center", gap: 6, w: "full" }, [
                ui.text(`${pct}%`, { size: 26, weight: "semibold", tabular: true, color: "status-success" }),
                ui.text("完成率", { size: 11, color: "text-weak", grow: 1, minW: 0 }),
                ui.text(`剩余 ${openCount} 项`, { size: 10, color: "text-weaker", tabular: true, shrink: false }),
            ]),
            progressBar(segments),
            ui.row({ align: "center", gap: 6, w: "full" }, [
                ui.text(doneToday ? `今日完成 ${doneToday} 项` : "今日暂无完成", { size: 10, color: "text-weaker", grow: 1, minW: 0 }),
                ui.text(`进行中 ${activeN} · 待确认 ${reviewN}`, { size: 10, color: "text-weaker", tabular: true, shrink: false }),
            ]),
        ]);
    }

    function statusCard(allItems, grow) {
        const counts = STATUSES.map((status) => ({ status, n: allItems.filter((todo) => statusOf(todo) === status).length }));
        const segments = [];
        for (const { status, n } of counts) {
            if (n) segments.push(ui.col({ grow: n, h: 8, fill: STATUS_COLOR[status], shrink: false }));
        }
        if (!segments.length) segments.push(ui.col({ grow: 1, h: 8, fill: "border-weak" }));
        const total = allItems.length;
        return ui.col({
            key: "card-status", fill: "surface-1", radius: 10,
            border: "border-weak", borderWidth: 1, pad: 14, gap: 8, shrink: false,
            ...(grow ? { grow: 1, minW: 0 } : { w: "full" }),
        }, [
            ui.row({ align: "center", gap: 6, w: "full", h: 20 }, [
                bar("accent", 12),
                ui.text("状态分布", { size: 13, weight: "medium", grow: 1, minW: 0 }),
                ui.text(`共 ${total}`, { size: 10, color: "text-weaker", tabular: true, shrink: false }),
            ]),
            progressBar(segments),
            ui.row({ align: "center", gap: 12, w: "full", wrap: true }, counts.map(({ status, n }) =>
                ui.row({ key: `legend-${status}`, align: "center", gap: 4, shrink: false }, [
                    ui.col({ w: 6, h: 6, fill: STATUS_COLOR[status], radius: 3, shrink: false }),
                    ui.text(`${STATUS_LABEL[status]} ${n}`, { size: 11, color: n ? "text-base" : "text-weaker", tabular: true }),
                ]))),
        ]);
    }

    function weekCard(items, grow) {
        const base = new Date();
        base.setHours(0, 0, 0, 0);
        const weekNames = ["日", "一", "二", "三", "四", "五", "六"];
        const days = [];
        for (let i = 6; i >= 0; i--) {
            const start = base.getTime() - i * 86400000;
            const end = start + 86400000;
            const doneN = items.filter((todo) => todo.doneAt && todo.doneAt >= start && todo.doneAt < end).length;
            days.push({ label: weekNames[new Date(start).getDay()], done: doneN });
        }
        const max = Math.max(1, ...days.map((day) => day.done));
        const bars = days.map((day, index) => ui.col({ key: `day-${index}`, grow: 1, minW: 0, gap: 2, align: "center" }, [
            ui.text(day.done ? String(day.done) : " ", { size: 9, color: "text-weaker", tabular: true }),
            ui.col({
                w: "full", h: Math.max(2, Math.round((day.done / max) * 28)),
                fill: !day.done ? "border-weak" : index === days.length - 1 ? "status-success" : "status-success-bg",
                radius: 3, shrink: false,
            }),
            ui.text(day.label, { size: 9, color: "text-weaker" }),
        ]));
        const weekTotal = days.reduce((sum, day) => sum + day.done, 0);
        return ui.col({
            key: "card-week", fill: "surface-1", radius: 10,
            border: "border-weak", borderWidth: 1, pad: 14, gap: 8, shrink: false,
            ...(grow ? { grow: 1, minW: 0 } : { w: "full" }),
        }, [
            ui.row({ align: "center", gap: 6, w: "full", h: 20 }, [
                bar("status-success", 12),
                ui.text("近 7 日完成", { size: 13, weight: "medium", grow: 1, minW: 0 }),
                ui.text(`共 ${weekTotal} 项`, { size: 10, color: "text-weaker", tabular: true, shrink: false }),
            ]),
            ui.row({ key: "week-bars", align: "end", gap: 6, w: "full", h: 56 }, bars),
        ]);
    }

    // 卡片式待办：状态徽标 + 标题 + 详情摘要 + 项目/会话/时间
    function statusBadge(todo) {
        const status = statusOf(todo);
        return ui.row({
            key: `badge-${todo.id}`, align: "center", gap: 5,
            pad: 4, radius: 12, fill: STATUS_BG[status] || "surface-2", shrink: false,
        }, [
            ui.col({ w: 6, h: 6, fill: STATUS_COLOR[status], radius: 3, shrink: false }),
            ui.text(STATUS_LABEL[status], { size: 10, color: STATUS_COLOR[status], weight: "medium", shrink: false }),
        ]);
    }

    function todoCard(todo, indent = false) {
        const status = statusOf(todo);
        const color = STATUS_COLOR[status] || "text-weak";
        const open = isOpen(todo);
        const project = projectOf(todo);
        const pendingForm = todo.form && !todo.form.answer?.at;
        const sessionTitle = todo.session ? sessionLabel(todo.session)?.title : "";
        return ui.row({
            key: `todo-${todo.id}`, w: "full", gap: 10, pad: 12, radius: 10,
            fill: "surface-1", border: "border-weak", borderWidth: 1, shrink: false,
            ...(indent ? { ml: 12 } : {}),
        }, [
            ui.col({ w: 4, fill: color, radius: 2, shrink: false }),
            ui.col({ grow: 1, minW: 0, gap: 7 }, [
                ui.row({ align: "center", gap: 8, w: "full" }, [
                    statusBadge(todo),
                    ui.text(todo.title, {
                        size: 13, weight: open ? "medium" : "regular",
                        color: open ? "text-strong" : "text-weak",
                        grow: 1, minW: 0, truncate: true, cursor: "pointer",
                        onPress: () => Dialog.Open("todo-detail", { todoId: todo.id }),
                    }),
                    ...(pendingForm ? [ui.text("待回答", {
                        size: 10, color: "status-warning", pad: 2, fill: "status-warning-bg", radius: 4, shrink: false,
                    })] : []),
                    ...(todo.links?.length ? [ui.text(`链接 ${todo.links.length}`, { size: 10, color: "text-weaker", shrink: false })] : []),
                    ...(todo.attachments?.length ? [ui.text(`附件 ${todo.attachments.length}`, { size: 10, color: "text-weaker", shrink: false })] : []),
                    ui.text(relTime(todo.updatedAt), { size: 10, color: "text-weaker", tabular: true, shrink: false }),
                ]),
                ...(todo.detail ? [ui.text(todo.detail, {
                    size: 12, color: "text-weak", wrap: true, maxLines: 2, lineHeight: 17,
                    cursor: "pointer", onPress: () => Dialog.Open("todo-detail", { todoId: todo.id }),
                })] : []),
                ui.row({ align: "center", gap: 8, w: "full" }, [
                    ...(project ? [ui.text(project, { size: 11, color: "text-weak", pad: 3, fill: "surface-2", radius: 5, shrink: false })] : []),
                    ...(sessionTitle ? [ui.text(sessionTitle, { size: 11, color: "text-weaker", truncate: true, grow: 1, minW: 0 })] : [ui.col({ grow: 1 })]),
                    ...(todo.replies?.length ? [ui.text(`${todo.replies.length} 回复`, { size: 11, color: "text-weaker", shrink: false })] : []),
                    ...(open ? [ui.button({
                        text: "确认通过", size: "small", variant: "primary",
                        help: "用户确认后标记完成（也可在详情里操作）",
                        onPress: () => toggleDone(todo.id),
                    })] : []),
                    ui.button({ text: "详情", size: "small", variant: "ghost", onPress: () => Dialog.Open("todo-detail", { todoId: todo.id }) }),
                ]),
            ]),
        ]);
    }

    function projectOf(todo) {
        if (todo.project) return todo.project;
        const label = todo.session ? sessionLabel(todo.session) : null;
        return label?.directory ? repoOf(label.directory) : "未关联项目";
    }

    // 会话是会话、待办是待办：一个会话下可以挂多条待办
    function sessionLabel(link) {
        if (!link?.id) return null;
        try {
            const cached = Sessions.Get(link.id, link.server)
                || Sessions.List({ server: "*" }).find((item) => item.id === link.id);
            if (cached) return { title: cached.title || "(untitled)", directory: cached.directory || "" };
        } catch (error) {
            // 缓存不可用时只显示 id
        }
        return { title: `${String(link.id).slice(0, 16)}…`, directory: "" };
    }

    function sessionGroups(allItems) {
        const groups = new Map();
        for (const todo of allItems) {
            const key = todo.session?.id || "none";
            if (!groups.has(key)) groups.set(key, { key, kind: "session", link: todo.session || null, items: [] });
            groups.get(key).items.push(todo);
        }
        const list = [...groups.values()];
        for (const group of list) {
            group.label = sessionLabel(group.link);
            group.title = group.label?.title || "未关联会话";
            group.sub = group.label?.directory ? repoOf(group.label.directory) : "";
            group.openCount = group.items.filter(isOpen).length;
            group.doneCount = group.items.length - group.openCount;
            group.updated = Math.max(0, ...group.items.map((todo) => todo.updatedAt || 0));
        }
        return list.sort((a, b) => (b.updated - a.updated) || (b.openCount - a.openCount));
    }

    // 项目分组：todo.project 优先，否则从关联会话的目录推断
    function projectGroups(allItems) {
        const groups = new Map();
        for (const todo of allItems) {
            const key = projectOf(todo);
            if (!groups.has(key)) groups.set(key, { key, kind: "project", project: key, items: [] });
            groups.get(key).items.push(todo);
        }
        const list = [...groups.values()];
        for (const group of list) {
            group.title = group.project;
            group.openCount = group.items.filter(isOpen).length;
            group.doneCount = group.items.length - group.openCount;
            group.updated = Math.max(0, ...group.items.map((todo) => todo.updatedAt || 0));
        }
        return list.sort((a, b) => (b.openCount - a.openCount) || (b.updated - a.updated));
    }

    function statusGroups(allItems) {
        return STATUSES
            .map((status) => {
                const items = allItems.filter((todo) => statusOf(todo) === status);
                return {
                    key: status, kind: "status", status,
                    title: STATUS_LABEL[status], items,
                    openCount: items.filter(isOpen).length,
                    doneCount: items.length - items.filter(isOpen).length,
                    updated: Math.max(0, ...items.map((todo) => todo.updatedAt || 0)),
                };
            })
            .filter((group) => group.items.length);
    }

    const byUpdated = (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    const byStatus = (a, b) => (STATUS_ORDER[statusOf(a)] ?? 9) - (STATUS_ORDER[statusOf(b)] ?? 9) || byUpdated(a, b);

    function ackSession(item) {
        acks.Set({ ...(acks.Get() || {}), [item.id]: item.updated });
        // 立即从当前扫描结果移除，不等下一次重扫
        if (lastScan) {
            lastScan = {
                ...lastScan,
                attention: (lastScan.attention || []).filter((entry) => entry.id !== item.id),
            };
        }
        scanChanged.Fire();
    }

    function scanRow(item, mark, color, ackable, bg) {
        return ui.row({
            key: `scan-${item.id}`, align: "center", gap: 8, w: "full", h: 32,
            pad: 10, radius: 8, ...(bg ? { fill: bg } : {}),
        }, [
            ui.text(mark, { size: 11, color, shrink: false }),
            ui.text(item.title, { size: 12, grow: 1, minW: 0, truncate: true }),
            ...(item.directory ? [ui.text(repoOf(item.directory), { size: 11, color: "text-weak", shrink: false })] : []),
            ui.text(relTime(item.updated), { size: 11, color: "text-weaker", tabular: true, shrink: false }),
            ui.button({
                text: "打开", size: "small", variant: "ghost",
                onPress: () => openSession({ id: item.id, server: lastScan?.server }),
            }),
            ...(ackable ? [ui.button({
                text: "忽略", size: "small", variant: "ghost",
                help: "不再提示；该会话有新活动时会重新出现",
                onPress: () => ackSession(item),
            })] : []),
        ]);
    }

    function scanCard(scan) {
        const rows = [];
        if (scan?.error) rows.push(ui.text(`扫描失败：${scan.error}`, { size: 11, color: "status-danger", truncate: true }));
        else if (!scan?.running?.length && !scan?.attention?.length) {
            rows.push(ui.text("所有会话状态正常", { size: 11, color: "status-success" }));
        }
        for (const item of scan?.running ?? []) rows.push(scanRow(item, "▶", "status-info", false));
        for (const item of scan?.attention ?? []) {
            const failed = item.outcome === "failed";
            rows.push(scanRow(
                item,
                failed ? "✗" : item.outcome === "unknown" ? "?" : "⚠",
                failed ? "status-danger" : "status-warning",
                true,
                failed ? "status-danger-bg" : "status-warning-bg",
            ));
        }
        return ui.col({
            key: "scan-card", w: "full", fill: "surface-1", radius: 10,
            border: "border-weak", borderWidth: 1, pad: 14, gap: 7, shrink: false,
        }, [
            sectionHeader("会话动态", scan ? `${(scan.running?.length ?? 0) + (scan.attention?.length ?? 0)}` : "", "status-info"),
            ui.text(scan ? `扫描于 ${clockTime(scan.at)} · ${relTime(scan.at)}` : "尚未扫描", { size: 10, color: "text-weaker" }),
            ...rows,
        ]);
    }

    function doneCard(doneItems, total) {
        if (!doneItems.length) return null;
        return ui.col({
            key: "done-card", w: "full", fill: "surface-1", radius: 10,
            border: "border-weak", borderWidth: 1, pad: 14, gap: 6, shrink: false,
        }, [
            ui.row({ key: "done-header", align: "center", gap: 8, w: "full", h: 24 }, [
                bar("status-success", 14),
                ui.text("最近完成", { size: 13, weight: "medium" }),
                ui.text(total ? `${doneItems.length}/${total}` : String(doneItems.length), { size: 11, color: "text-weaker", tabular: true }),
                ui.col({ grow: 1 }),
                ui.button({ text: "历史", size: "small", variant: "ghost", onPress: () => Dialog.Open("done-history") }),
                ui.button({ text: "清除全部", size: "small", variant: "ghost", onPress: clearDone }),
            ]),
            ...doneItems.map((todo) => ui.row({ key: `done-${todo.id}`, align: "center", gap: 6, w: "full", h: 28 }, [
                ui.text("✓", { size: 11, color: "status-success", shrink: false }),
                ui.text(todo.title, { size: 12, color: "text-weak", grow: 1, minW: 0, truncate: true }),
                ui.text(relTime(todo.doneAt), { size: 11, color: "text-weaker", tabular: true, shrink: false }),
                ui.button({ text: "恢复", size: "small", variant: "ghost", onPress: () => toggleDone(todo.id) }),
                ui.button({ text: "×", size: "small", variant: "ghost", help: "删除这条事项", onPress: () => removeTodo(todo.id) }),
            ])),
        ]);
    }

    function reportEntries() {
        const dailyList = (Array.isArray(dailies.Get()) ? dailies.Get() : []).map((item) => ({ ...item, kind: "daily" }));
        const weeklyList = (Array.isArray(weeklies.Get()) ? weeklies.Get() : []).map((item) => ({ ...item, kind: "weekly" }));
        return [...dailyList, ...weeklyList].sort((a, b) => b.generatedAt - a.generatedAt);
    }

    function reportsCard(grow) {
        const list = reportEntries().slice(0, 5);
        return card("card-weeklies", "报告", [
            ...(list.length ? list.map((report) => ui.row({
                key: `report-${report.kind}-${report.id}`, align: "center", gap: 8, w: "full", h: 28,
                cursor: "pointer", onPress: () => Dialog.Open("report-detail", { kind: report.kind, id: report.id }),
            }, [
                ui.text(report.kind === "daily" ? "日" : "周", {
                    size: 10, color: "accent", weight: "semibold",
                    w: 22, h: 20, fill: "accent-subtle", radius: 5, align: "center", shrink: false,
                }),
                ui.text(report.title, { size: 11, grow: 1, minW: 0, truncate: true }),
                ui.text(relTime(report.generatedAt), { size: 9, color: "text-weaker", tabular: true, shrink: false }),
            ])) : [ui.text("暂无日报或周报", { size: 10, color: "text-weaker" })]),
            ui.row({ align: "center", gap: 6, w: "full", shrink: false }, [
                ui.button({ text: "查看全部", size: "small", variant: "ghost", onPress: () => Dialog.Open("reports") }),
                ui.col({ grow: 1 }),
                ui.button({ text: "+ 日报", size: "small", variant: "ghost", help: "让管家现在生成昨天的日报", onPress: () => void requestDailyReport() }),
                ui.button({ text: "+ 周报", size: "small", variant: "ghost", help: "让管家现在生成一期周报", onPress: () => void requestWeeklyReport() }),
            ]),
        ], "accent", grow);
    }

    const replyEditor = ctx.CreateEditor();
    const formTextEditor = ctx.CreateEditor();
    const formOtherEditor = ctx.CreateEditor();
    const attachEditor = ctx.CreateEditor();
    const attachExpanded = new Set();
    const attachToggled = ctx.CreateSignal();
    const formState = new Map();
    const formChanged = ctx.CreateSignal();
    // 输入回显：编辑器变化后必须主动 Fire 才会重绘（Editor.Version 单独不够）。
    // 每个输入框一个独立信号，只让对应的小 Memo 重算，不重建整个弹窗。
    const fieldTick = {
        entry: ctx.CreateSignal(),
        reply: ctx.CreateSignal(),
        formText: ctx.CreateSignal(),
        formOther: ctx.CreateSignal(),
        attach: ctx.CreateSignal(),
    };
    entry.Changed.Connect(() => fieldTick.entry.Fire());
    replyEditor.Changed.Connect(() => fieldTick.reply.Fire());
    formTextEditor.Changed.Connect(() => fieldTick.formText.Fire());
    formOtherEditor.Changed.Connect(() => fieldTick.formOther.Fire());
    attachEditor.Changed.Connect(() => fieldTick.attach.Fire());
    // 选项列表末尾固定追加的「其它」：允许用户自己输入
    const OTHER_OPTION = "其它";

    function formStateOf(todoId) {
        if (!formState.has(todoId)) formState.set(todoId, { choices: new Set() });
        return formState.get(todoId);
    }

    async function sendToButler(text) {
        const butler = activeButler();
        if (!butler?.id) {
            Toast?.Error?.("管家会话未在 Rune 中打开", "请先在 Rune 打开管家会话，再运行 /butler-me；否则 MCP 工具不可用");
            return false;
        }
        try {
            await Server.RequestAsync("POST", `/api/session/${Server.EncodeUri(butler.id)}/prompt`, { text }, { server: butler.server || serverKey(), timeout: 15 });
            return true;
        } catch (error) {
            Toast?.Error?.("发送失败", String(error?.message || error));
            return false;
        }
    }

    function answerText(answer) {
        if (!answer) return "";
        const parts = [];
        if (answer.choices?.length) parts.push(answer.choices.join("、"));
        if (answer.text) parts.push(answer.text);
        return parts.join("；");
    }

    async function submitForm(todo) {
        const form = todo.form;
        if (!form) return;
        // 已回答的条目只能通过「重新回答」清除后再提交
        if (form.answer?.at) return;
        const fstate = formStateOf(todo.id);
        const otherSelected = fstate.choices.has(OTHER_OPTION);
        const answer = form.type === "text"
            ? { text: (formTextEditor.Text() || "").trim() }
            : {
                choices: [...fstate.choices].filter((choice) => choice !== OTHER_OPTION),
                text: otherSelected ? (formOtherEditor.Text() || "").trim() : "",
            };
        const summary = answerText(answer);
        if (!summary) {
            Toast?.Info?.("请先选择或输入回答");
            return;
        }
        if (otherSelected && !answer.text) {
            Toast?.Info?.("选了「其它」时请补充内容");
            return;
        }
        if (form.answer?.at && answerText(form.answer) === summary) {
            Toast?.Info?.("这条回答已提交过");
            Dialog.Close();
            return;
        }
        if (!await sendToButler(`【看板回答】${todo.title}\n${summary}\n（提示：这是用户在看板上对该条目的回答。请找到该条目关联的会话把内容转达过去；不要自己执行具体工作。）`)) return;
        const items = state().items.map((item) => (item.id === todo.id
            ? patchTodo(item, { form: { ...form, answer: { ...answer, at: Date.now() } } })
            : item));
        todos.Set({ items });
        changed.Fire();
        if (form.type === "text") formTextEditor.SetText("");
        else formOtherEditor.SetText("");
        Dialog.Close();
    }

    async function sendReply(todo) {
        const text = (replyEditor.Text() || "").trim();
        if (!text) return;
        if (!await sendToButler(`【看板回复】${todo.title}\n${text}\n（提示：这是用户在看板上对该条目的回复。请找到该条目关联的会话把内容转达过去；不要自己执行具体工作。）`)) return;
        const items = state().items.map((item) => (item.id === todo.id
            ? { ...item, replies: [...(item.replies || []), { at: Date.now(), text }].slice(-10) }
            : item));
        todos.Set({ items });
        changed.Fire();
        replyEditor.SetText("");
    }

    const historyExpanded = new Set();
    const HISTORY_KIND = {
        create: { label: "创建", color: "status-success" },
        status: { label: "状态", color: "status-info" },
        title: { label: "标题", color: "accent" },
        project: { label: "项目", color: "accent" },
        detail: { label: "详情", color: "text-weak" },
        attachment: { label: "附件", color: "accent" },
        answer: { label: "回答", color: "status-warning" },
        form: { label: "表单", color: "status-warning" },
    };

    function historyRow(todo, entry, index) {
        const meta = HISTORY_KIND[entry.kind] || { label: entry.kind || "变更", color: "text-weak" };
        const key = `${todo.id}:${index}`;
        const expandable = entry.kind === "detail" && String(entry.from || "").length > 80;
        const expanded = historyExpanded.has(key);
        let body;
        if (entry.kind === "create") {
            body = `创建${entry.status ? `（${STATUS_LABEL[entry.status] || entry.status}）` : ""}`;
        } else if (entry.kind === "status") {
            body = `${STATUS_LABEL[entry.from] || entry.from} → ${STATUS_LABEL[entry.to] || entry.to}`;
        } else if (entry.kind === "title" || entry.kind === "project") {
            body = `${entry.from || "（空）"} → ${entry.to || "（空）"}`;
        } else if (entry.kind === "detail") {
            const from = String(entry.from || "");
            body = expanded || !expandable ? `上一版：${from || "（空）"}` : `上一版：${from.slice(0, 80)}…`;
        } else if (entry.kind === "answer") {
            body = entry.to ? `回答：${entry.to}` : "回答已清除";
        } else if (entry.kind === "form") {
            body = entry.to ? `问题：${entry.to}` : "表单已移除";
        } else {
            body = entry.to || "";
        }
        return ui.col({
            key: `hist-entry-${key}`, w: "full", gap: 1, pad: 6, radius: 6,
            fill: "bg-weak", border: "border-weak", borderWidth: 1, shrink: false,
        }, [
            ui.row({ align: "center", gap: 6, w: "full" }, [
                ui.text(meta.label, { size: 10, color: meta.color, weight: "medium", shrink: false }),
                ui.text(dateStamp(entry.at), { size: 10, color: "text-weaker", tabular: true, shrink: false }),
                ui.col({ grow: 1 }),
                ...(expandable ? [ui.button({
                    text: expanded ? "收起" : "展开", size: "small", variant: "ghost",
                    onPress: () => {
                        if (expanded) historyExpanded.delete(key);
                        else historyExpanded.add(key);
                        formChanged.Fire();
                    },
                })] : []),
            ]),
            ui.text(body, { size: 11, color: "text-weak", wrap: true }),
        ]);
    }

    function renderForm(todo, view) {
        const form = todo.form;
        if (!form) return null;
        const fstate = formStateOf(todo.id);
        const answered = !!form.answer?.at;
        const rows = [];
        if (form.type === "single" || form.type === "multi") {
            for (const option of form.options) {
                const checked = answered ? (form.answer.choices || []).includes(option) : fstate.choices.has(option);
                const onChange = answered ? undefined : (form.type === "single"
                    ? () => { fstate.choices = new Set([option]); formChanged.Fire(); }
                    : (event) => {
                        if (event?.checked) fstate.choices.add(option);
                        else fstate.choices.delete(option);
                        formChanged.Fire();
                    });
                rows.push(form.type === "single"
                    ? ui.radio({ key: `opt-${todo.id}-${option}`, text: option, checked, disabled: answered, onChange })
                    : ui.checkbox({ key: `opt-${todo.id}-${option}`, text: option, checked, disabled: answered, onChange }));
            }
            // 固定追加「其它」：选中后可自己输入（options 里已有「其它」时不重复）
            if (!form.options.includes(OTHER_OPTION)) {
                const otherChecked = answered
                    ? (form.answer.choices || []).includes(OTHER_OPTION) || Boolean(form.answer.text)
                    : fstate.choices.has(OTHER_OPTION);
                const onChangeOther = answered ? undefined : (form.type === "single"
                    ? () => { fstate.choices = new Set([OTHER_OPTION]); formChanged.Fire(); }
                    : (event) => {
                        if (event?.checked) fstate.choices.add(OTHER_OPTION);
                        else fstate.choices.delete(OTHER_OPTION);
                        formChanged.Fire();
                    });
                rows.push(form.type === "single"
                    ? ui.radio({ key: `opt-${todo.id}-__other`, text: OTHER_OPTION, checked: otherChecked, disabled: answered, onChange: onChangeOther })
                    : ui.checkbox({ key: `opt-${todo.id}-__other`, text: OTHER_OPTION, checked: otherChecked, disabled: answered, onChange: onChangeOther }));
            }
            if (!answered && fstate.choices.has(OTHER_OPTION)) {
                rows.push(ui.field({
                    key: `form-other-${todo.id}`, editor: formOtherEditor,
                    placeholder: "其它内容…（补充后点「提交回答」）",
                    w: "full",
                }));
            }
        } else if (!answered) {
            // 与「回复管家」输入框同配置：Rune 弹窗内单行 ui.field 无法输入，
            // 多行（code_field 路径）已验证可用。Mod+Enter 直接提交。
            rows.push(view.Memo(`form-text-field-${todo.id}`, `${formTextEditor.Version()}:${fieldTick.formText.Version()}`, () => ui.field({
                key: `form-text-${todo.id}`, editor: formTextEditor,
                placeholder: "输入回答…（Mod+Enter 提交）",
                w: "full", multiline: true, h: 48,
                onSubmit: () => void submitForm(todo),
            })));
        }
        rows.push(ui.row({ justify: "end", gap: 8, w: "full", shrink: false }, [
            ...(answered
                ? [
                    ui.text(`你的回答：${answerText(form.answer)}`, { size: 11, color: "status-success", grow: 1, minW: 0, wrap: true }),
                    ui.button({
                        text: "重新回答", size: "small", variant: "ghost",
                        onPress: () => {
                            const items = state().items.map((item) => (item.id === todo.id
                                ? patchTodo(item, { form: { ...form, answer: null } })
                                : item));
                            todos.Set({ items });
                            changed.Fire();
                        },
                    }),
                ]
                : [ui.button({ text: "提交回答", size: "small", onPress: () => void submitForm(todo) })]),
        ]));
        return ui.col({
            key: `form-${todo.id}`, w: "full", gap: 6, pad: 10, fill: "bg-weak",
            radius: 8, border: "border-weak", borderWidth: 1, shrink: false,
        }, [
            ui.row({ align: "center", gap: 6, w: "full" }, [
                ui.text(form.question, { size: 12, weight: "medium", wrap: true, grow: 1, minW: 0 }),
                ...(answered ? [ui.text("已回答", { size: 10, color: "status-success", shrink: false })] : []),
            ]),
            ...rows,
        ]);
    }


    // ---- HTML 原型看板（Embeds + ui.embed）----
    let htmlEmbedId = null;
    let htmlEmbedCreating = false;
    let htmlEmbedError = "";
    let htmlPollTimer = null;
    let htmlDraining = false;
    const htmlReady = ctx.CreateSignal();
    const htmlAckUpdated = new Map();

    function htmlTodo(todo, sessionTitle) {
        const status = statusOf(todo);
        return {
            id: todo.id,
            title: todo.title,
            detail: todo.detail || "",
            status,
            statusLabel: STATUS_LABEL[status] || status,
            open: isOpen(todo),
            project: projectOf(todo),
            sessionTitle: sessionTitle || "",
            replies: todo.replies?.length || 0,
            links: todo.links?.length || 0,
            attachments: todo.attachments?.length || 0,
            pendingForm: Boolean(todo.form && !todo.form.answer?.at),
            rel: relTime(todo.updatedAt),
        };
    }

    function buildHtmlState() {
        const items = state().items;
        const open = items.filter(isOpen).sort(byStatus);
        const doneItems = items.filter((todo) => !isOpen(todo))
            .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
        const done = doneItems.slice(0, MAX_DONE);
        const scan = lastScan;
        const countOf = (status) => open.filter((todo) => statusOf(todo) === status).length;
        const attentionCount = scan?.attention?.length ?? 0;
        const now = new Date();
        const weekNames = ["日", "一", "二", "三", "四", "五", "六"];
        const dateText = `${now.getMonth() + 1}月${now.getDate()}日 周${weekNames[now.getDay()]}`;
        const total = doneItems.length + open.length;
        const pct = total ? Math.round((doneItems.length / total) * 100) : 0;
        const addedToday = items.filter((todo) => new Date(todo.createdAt ?? 0).toDateString() === now.toDateString()).length;
        const doneToday = doneItems.filter((todo) => todo.doneAt && new Date(todo.doneAt).toDateString() === now.toDateString()).length;
        const mode = groupMode.Get();
        const modeLabel = mode === "project" ? "按项目" : mode === "status" ? "按状态" : "按会话";

        const seg = (color, n) => `<span style="background:var(${color});flex:${n}"></span>`;
        const segColor = { planned: "--planned", active: "--info", review: "--warn", blocked: "--danger", done: "--success" };
        let progressSegments = "";
        if (doneItems.length) progressSegments += seg("--success", doneItems.length);
        if (open.length) progressSegments += seg("--accent", open.length);
        if (!progressSegments) progressSegments = `<span style="background:var(--line);flex:1"></span>`;
        let statusSegments = "";
        for (const status of STATUSES) {
            const n = items.filter((todo) => statusOf(todo) === status).length;
            if (n) statusSegments += seg(segColor[status], n);
        }
        if (!statusSegments) statusSegments = `<span style="background:var(--line);flex:1"></span>`;
        const legend = STATUSES.map((status) => {
            const n = items.filter((todo) => statusOf(todo) === status).length;
            return `<span class="legend-item"><span class="dot" style="background:var(${segColor[status]})"></span>${STATUS_LABEL[status]} ${n}</span>`;
        }).join("");

        const base = new Date();
        base.setHours(0, 0, 0, 0);
        const days = [];
        for (let i = 6; i >= 0; i--) {
            const start = base.getTime() - i * 86400000;
            const end = start + 86400000;
            const n = items.filter((todo) => todo.doneAt && todo.doneAt >= start && todo.doneAt < end).length;
            days.push({ label: weekNames[new Date(start).getDay()], done: n });
        }
        const max = Math.max(1, ...days.map((d) => d.done));
        const weekTotal = days.reduce((sum, d) => sum + d.done, 0);
        const weekBars = days.map((d, i) => `<div class="week-day">`
            + `<span class="n">${d.done || ""}</span>`
            + `<span class="col" style="height:${Math.max(3, Math.round((d.done / max) * 42))}px;background:${!d.done ? "var(--line)" : i === days.length - 1 ? "var(--success)" : "var(--success-soft)"}"></span>`
            + `<span class="lbl">${d.label}</span></div>`).join("");

        const statusChips = STATUSES.filter((status) => status !== "done")
            .map((status) => {
                const n = countOf(status);
                const color = n ? `var(${segColor[status]})` : "var(--ink-3)";
                const bg = n ? `var(${segColor[status]}-soft)` : "var(--planned-soft)";
                return `<span class="chip" style="background:${bg};color:${color}">${STATUS_LABEL[status]} ${n}</span>`;
            }).join("");

        const groupsRaw = mode === "status" ? statusGroups(items) : mode === "session" ? sessionGroups(items) : projectGroups(items);
        const toGroup = (group) => ({
            key: group.key,
            kind: group.kind,
            status: group.status,
            title: group.title,
            sub: group.sub || "",
            openCount: group.openCount,
            doneCount: group.doneCount,
            expanded: expandedDone.has(group.key),
            open: group.items.filter(isOpen).sort(byStatus).map((t) => htmlTodo(t, group.link ? sessionLabel(group.link)?.title : "")),
            done: group.items.filter((t) => !isOpen(t))
                .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)).slice(0, 5)
                .map((t) => htmlTodo(t, group.link ? sessionLabel(group.link)?.title : "")),
        });
        const cleared = groupsRaw.filter((g) => g.openCount === 0);
        const groups = (mode === "status" ? groupsRaw : groupsRaw.filter((g) => g.openCount > 0)).map(toGroup);
        const clearedGroups = cleared.map(toGroup);

        htmlAckUpdated.clear();
        const scanRows = [];
        if (scan?.error) scanRows.push(`<div class="note" style="color:var(--danger)">扫描失败：${escHtml(scan.error)}</div>`);
        else if (!scan?.running?.length && !scan?.attention?.length) scanRows.push(`<div class="note" style="color:var(--success)">所有会话状态正常</div>`);
        for (const item of scan?.running ?? []) {
            const info = Sessions.Get(item.id, scan?.server) || Sessions.List({ server: "*" }).find((x) => x.id === item.id);
            scanRows.push(`<div class="scan-row"><span style="color:var(--info)">▶</span><span class="title">${escHtml(info?.title || item.title || item.id)}</span>`
                + `<span class="note">${escHtml(item.directory ? repoOf(item.directory) : "")}</span>`
                + `<span class="note">${escHtml(relTime(item.updated))}</span>`
                + `<button class="btn sm" data-act="openSession" data-id="${escHtml(item.id)}">打开</button></div>`);
        }
        for (const item of scan?.attention ?? []) {
            htmlAckUpdated.set(item.id, item.updated);
            const info = Sessions.Get(item.id, scan?.server) || Sessions.List({ server: "*" }).find((x) => x.id === item.id);
            const failed = item.outcome === "failed";
            scanRows.push(`<div class="scan-row ${failed ? "danger" : "warn"}">`
                + `<span style="color:${failed ? "var(--danger)" : "var(--warn)"}">${failed ? "✗" : item.outcome === "unknown" ? "?" : "⚠"}</span>`
                + `<span class="title">${escHtml(info?.title || item.title || "会话已中断")}</span>`
                + `<span class="note">${escHtml(item.directory ? repoOf(item.directory) : "")}</span>`
                + `<span class="note">${escHtml(relTime(item.updated))}</span>`
                + `<button class="btn sm" data-act="openSession" data-id="${escHtml(item.id)}">打开</button>`
                + `<button class="btn sm" data-act="ackSession" data-id="${escHtml(item.id)}">忽略</button></div>`);
        }
        const scanCount = scan ? String((scan.running?.length ?? 0) + (scan.attention?.length ?? 0)) : "";
        const scanHint = scan ? `扫描于 ${clockTime(scan.at)} · ${relTime(scan.at)}` : "尚未扫描";

        const reports = reportEntries().slice(0, 5);
        const reportRows = reports.length ? reports.map((report) => `<div class="report-row" data-act="reportDetail" data-id="${escHtml(report.id)}" data-kind="${escHtml(report.kind)}">`
            + `<span class="report-tag">${report.kind === "daily" ? "日" : "周"}</span>`
            + `<span class="title">${escHtml(report.title)}</span><span class="note">${escHtml(relTime(report.generatedAt))}</span></div>`).join("")
            : `<div class="note">暂无日报或周报</div>`;

        const doneRows = done.map((todo) => `<div class="done-row">`
            + `<span class="check">✓</span><span class="title" data-act="detail" data-id="${escHtml(todo.id)}">${escHtml(todo.title)}</span>`
            + `<span class="note">${escHtml(relTime(todo.doneAt))}</span>`
            + `<button class="btn sm" data-act="restore" data-id="${escHtml(todo.id)}">恢复</button>`
            + `<button class="btn sm" data-act="remove" data-id="${escHtml(todo.id)}">×</button></div>`).join("");

        const routed = Sessions.Routed();
        const butlerId = butlerSession.Get()?.id;
        const footer = `v${version} · 数据保存在本地 Rune${digestAt.Get() ? ` · 巡检 ${dateStamp(digestAt.Get())}` : ""}`;
        return {
            dateText,
            butlerActive: Boolean(butlerId && butlerId === routed?.id),
            pinned: Boolean(pinned.Get()),
            currentExempt: isExempt(routed?.id),
            modeLabel,
            showCleared,
            clearedCount: cleared.length,
            stats: {
                open: open.length, active: countOf("active"), review: countOf("review"),
                attention: attentionCount, addedToday, doneToday, doneCount: doneItems.length, total,
            },
            progressPct: pct, progressSegments, statusSegments, legend, weekBars, weekTotal, statusChips,
            groups, clearedGroups, scanRows, scanCount, scanHint, reportRows, doneRows,
            doneLabel: doneItems.length ? `${done.length}/${doneItems.length}` : String(done.length),
            footer,
        };
    }

    function escHtml(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
        })[c]);
    }

    function pushHtmlState() {
        if (!htmlEmbedId) return;
        try {
            ctx.services.Embeds.PostMessage(htmlEmbedId, { __butlerState: buildHtmlState() });
        } catch (error) {
            htmlEmbedError = String(error?.message || error);
        }
    }

    function handleHtmlEvent(ev) {
        if (!ev || !ev.type) return;
        switch (ev.type) {
            case "add": addTodo(ev.title); break;
            case "confirmDone":
            case "restore": toggleDone(ev.id); break;
            case "remove": removeTodo(ev.id); break;
            case "detail": Dialog.Open("todo-detail", { todoId: ev.id }); break;
            case "groupMode": groupMode.Set(groupMode.Get() === "project" ? "status" : groupMode.Get() === "status" ? "session" : "project"); break;
            case "toggleGroupDone": toggleGroupDone(ev.id); break;
            case "toggleCleared": toggleCleared(); break;
            case "refresh": void scan(); break;
            case "settings": Dialog.Open("settings"); break;
            case "setButler": setButlerSession(); break;
            case "togglePin": pinned.Set(!pinned.Get()); break;
            case "toggleExempt": toggleExempt(Sessions.Routed()?.id); break;
            case "reports": Dialog.Open("reports"); break;
            case "reportDetail": Dialog.Open("report-detail", { kind: ev.kind, id: ev.id }); break;
            case "daily": void requestDailyReport(); break;
            case "weekly": void requestWeeklyReport(); break;
            case "doneHistory": Dialog.Open("done-history"); break;
            case "clearDone": clearDone(); break;
            case "ackSession": ackSession({ id: ev.id, updated: htmlAckUpdated.get(ev.id) ?? Date.now() }); break;
            case "openSession": openSession({ id: ev.id, server: lastScan?.server }); break;
        }
    }

    function pollHtmlEvents() {
        if (htmlDraining || !htmlEmbedId || uiMode.Get() !== "html") return;
        htmlDraining = true;
        void ctx.services.Embeds.EvalAsync(htmlEmbedId, "window.__butlerDrain ? window.__butlerDrain() : []")
            .then((events) => {
                if (!Array.isArray(events) || !events.length) return;
                for (const ev of events) {
                    try {
                        handleHtmlEvent(ev);
                    } catch (error) {
                        Toast?.Error?.("看板操作失败", `${ev.type}: ${String(error?.message || error).slice(0, 160)}`);
                    }
                }
                // 不依赖 Store.Changed，事件处理后立即同步最新状态给 HTML 页面
                pushHtmlState();
            })
            .catch(() => {})
            .finally(() => { htmlDraining = false; });
    }

    function bindHtmlSync() {
        for (const box of [todos, pinned, groupMode, digestAt, butlerSession, exempt, modelPref, weeklies, dailies, acks]) {
            box.Changed.Connect(() => pushHtmlState());
        }
        for (const sig of [scanChanged, clearedToggled, doneToggled]) {
            sig.Connect(() => pushHtmlState());
        }
    }

    function ensureHtmlEmbed() {
        if (htmlEmbedId || htmlEmbedCreating) return;
        let Embeds;
        try {
            Embeds = ctx.services.Embeds;
        } catch (error) {
            htmlEmbedError = `Embeds 能力不可用：${String(error?.message || error)}（可在 Rune 授权 embeds 能力，或切回原生看板）`;
            htmlReady.Fire();
            return;
        }
        if (!Embeds?.Available?.()) {
            htmlEmbedError = "当前 Rune 版本不支持 Embeds 原生页面，请切回原生看板";
            htmlReady.Fire();
            return;
        }
        htmlEmbedCreating = true;
        const doc = createHtmlDocument(buildHtmlState());
        void Embeds.CreateAsync({ html: doc.html, css: doc.css, title: "管家 · 待验收工作台" })
            .then((id) => {
                htmlEmbedId = id;
                htmlEmbedError = "";
                bindHtmlSync();
                if (!htmlPollTimer) htmlPollTimer = setInterval(pollHtmlEvents, 250);
                htmlReady.Fire();
            })
            .catch((error) => {
                htmlEmbedError = String(error?.message || error);
                htmlReady.Fire();
            })
            .finally(() => { htmlEmbedCreating = false; });
    }

    function render(view, props) {
        if (uiMode.Get() === "html") {
            return view.Memo("butler-html", `${uiMode.Version()}:${htmlReady.Version()}`, () => {
                ensureHtmlEmbed();
                if (htmlEmbedId) {
                    pushHtmlState();
                    return ui.embed({ embed: htmlEmbedId, w: "full", h: "full", label: "管家看板" });
                }
                return ui.col({ w: "full", h: "full", pad: 24, gap: 8, align: "center" }, [
                    ui.text(htmlEmbedError ? "HTML 看板不可用" : "正在加载 HTML 看板…", { size: 13, weight: "medium", color: "text-weak" }),
                    ui.text(htmlEmbedError || "首次创建隔离页面需要一点时间", { size: 11, color: "text-weaker", wrap: true }),
                    ...(htmlEmbedError ? [ui.button({
                        text: "切回原生看板", size: "small", variant: "primary",
                        onPress: () => uiMode.Set("native"),
                    })] : []),
                ]);
            });
        }
        return renderNative(view, props);
    }

    function renderNative(view, props) {
        return view.Memo("butler", `${todos.Version()}:${scanChanged.Version()}:${pinned.Version()}:${groupMode.Version()}:${clearedToggled.Version()}:${doneToggled.Version()}:${digestAt.Version()}:${butlerSession.Version()}:${exempt.Version()}:${modelPref.Version()}:${weeklies.Version()}:${dailies.Version()}`, () => {
            const width = props.width || 460;
            const wide = width >= 700;
            const items = state().items;
            const open = items.filter(isOpen).sort(byStatus);
            const doneItems = items.filter((todo) => !isOpen(todo))
                .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
            const done = doneItems.slice(0, MAX_DONE);
            const scan = lastScan;
            const countOf = (status) => open.filter((todo) => statusOf(todo) === status).length;
            const attentionCount = (scan?.attention?.length ?? 0);

            const now = new Date();
            const weekNames = ["日", "一", "二", "三", "四", "五", "六"];
            const dateText = `${now.getMonth() + 1}月${now.getDate()}日 周${weekNames[now.getDay()]}`;

            const header = ui.row({ key: "butler-header", align: "center", gap: 10, w: "full", shrink: false }, [
                ui.col({ grow: 1, minW: 0, gap: 4 }, [
                    ui.row({ align: "center", gap: 8, w: "full" }, [
                        ui.text("管家 · 待验收工作台", { size: 16, weight: "semibold", truncate: true }),
                        ui.text(dateText, { size: 11, color: "accent", pad: 5, fill: "accent-subtle", radius: 6, shrink: false }),
                    ]),
                    ui.text("集中收口 Agent 交付与待确认事项", { size: 12, color: "text-weak", truncate: true }),
                ]),
                ui.button({ text: "刷新", size: "small", variant: "ghost", onPress: () => void scan() }),
                ui.button({
                    text: "设置", size: "small", variant: "ghost",
                    help: modelPref.Get() ? `设置（派活默认模型：${modelPref.Get()}）` : "设置：模型、自动核对、节点豁免",
                    onPress: () => Dialog.Open("settings"),
                }),
                ui.button({
                    text: butlerSession.Get()?.id && butlerSession.Get()?.id === Sessions.Routed()?.id ? "管家 ✓" : "设为管家",
                    size: "small", variant: "primary",
                    help: "把当前会话设为管家：worker 结束后回报到这里",
                    onPress: setButlerSession,
                }),
                ui.button({
                    text: pinned.Get() ? "跟随 ✓" : "跟随",
                    size: "small", variant: "ghost",
                    help: pinned.Get() ? "切换到其他会话时自动打开管家（点击关闭）" : "点击让管家跟随每个会话",
                    onPress: () => pinned.Set(!pinned.Get()),
                }),
                ui.button({
                    text: isExempt(Sessions.Routed()?.id) ? "豁免 ✓" : "豁免",
                    size: "small", variant: "ghost",
                    help: "当前会话豁免：它的消息与回报不再转发给管家",
                    onPress: () => toggleExempt(Sessions.Routed()?.id),
                }),
            ]);

            const addedToday = items.filter((todo) => new Date(todo.createdAt ?? 0).toDateString() === now.toDateString()).length;
            const doneToday = doneItems.filter((todo) => todo.doneAt && new Date(todo.doneAt).toDateString() === now.toDateString()).length;
            const stats = ui.row({ key: "butler-stats", gap: 10, w: "full", shrink: false }, [
                kpiCard(open.length, "待验收", "accent", addedToday ? `今日新增 ${addedToday}` : "全部清空", "✓", "status-success-bg"),
                kpiCard(countOf("active"), "进行中", countOf("active") > 0 ? "status-info" : "text-weak", countOf("active") > 0 ? "任务正在执行" : "无进行中任务", "◷", "status-info-bg"),
                kpiCard(countOf("review"), "待确认", countOf("review") > 0 ? "status-warning" : "text-weak", countOf("review") > 0 ? "等你验收或回答" : "无需确认", "◎", "status-warning-bg"),
                kpiCard(attentionCount, "需关注", attentionCount > 0 ? "status-danger" : "text-weak", attentionCount > 0 ? "见会话动态" : "状态正常", "!", "status-danger-bg"),
            ]);

            const analyticsWide = width >= 700;
            const analyticsCards = [
                progressCard(doneItems.length, open.length, doneToday, analyticsWide),
                statusCard(items, analyticsWide),
                weekCard(items, analyticsWide),
            ];
            const analytics = analyticsWide
                ? ui.row({ key: "butler-analytics", gap: 10, w: "full", shrink: false }, analyticsCards)
                : ui.col({ key: "butler-analytics", gap: 12, w: "full" }, analyticsCards);

            const addRow = ui.row({
                key: "butler-add", align: "center", gap: 10, w: "full", pad: 10, radius: 10,
                fill: "surface-1", border: "border-weak", borderWidth: 1, shrink: false,
            }, [
                ui.text("+", { size: 16, color: "text-weaker", shrink: false }),
                view.Memo("add-entry-field", `${entry.Version()}:${fieldTick.entry.Version()}`, () => ui.field({
                    key: "butler-add-entry", editor: entry,
                    placeholder: "新增事项标题（回车添加，默认「计划」状态）",
                    w: "full", grow: 1, minW: 0,
                })),
                ui.button({ text: "添加", size: "small", variant: "primary", onPress: addTodo }),
            ]);

            const todoBody = [];
            if (!open.length) {
                todoBody.push(ui.col({
                    key: "todo-empty", w: "full", fill: "surface-1", radius: 10, border: "border-weak",
                    borderWidth: 1, pad: 24, gap: 8, align: "center",
                }, [
                    ui.text("暂无待验收事项", { size: 13, weight: "medium", color: "text-weak" }),
                    ui.text("在这里添加，或让管家 agent 通过 butler_add 工具自动维护", { size: 12, color: "text-weaker" }),
                ]));
            }
            const clearedBlock = (groups) => {
                const cleared = groups.filter((group) => group.openCount === 0);
                if (!cleared.length) return;
                todoBody.push(ui.row({
                    key: "cleared-toggle", align: "center", gap: 8, w: "full", h: 26, shrink: false,
                    cursor: "pointer", onPress: toggleCleared,
                }, [
                    ui.text(showCleared ? "▾" : "▸", { size: 10, color: "text-weaker", shrink: false }),
                    ui.text(`已清空 · ${cleared.length}`, { size: 11, color: "text-weaker" }),
                    ui.col({ grow: 1 }),
                    ui.text(showCleared ? "收起" : "展开", { size: 11, color: "text-weaker" }),
                ]));
                if (showCleared) for (const group of cleared) todoBody.push(...groupBlock(group));
            };
            const mode = groupMode.Get();
            if (mode === "session") {
                const groups = sessionGroups(items);
                for (const group of groups.filter((group) => group.openCount > 0)) todoBody.push(...groupBlock(group));
                clearedBlock(groups);
            } else if (mode === "status") {
                for (const group of statusGroups(items)) todoBody.push(...groupBlock(group));
            } else {
                const groups = projectGroups(items);
                for (const group of groups.filter((group) => group.openCount > 0)) todoBody.push(...groupBlock(group));
                clearedBlock(groups);
            }

            const left = ui.col({ key: "butler-left", grow: 1, minW: 0, gap: 10, w: "full" }, [
                ui.row({ key: "todo-header", align: "center", gap: 8, w: "full", h: 32, pad: 10, radius: 8,
                    fill: "surface-1", border: "border-weak", borderWidth: 1, shrink: false }, [
                    bar("accent", 14),
                    ui.text("待验收清单", { size: 13, weight: "medium", shrink: false }),
                    ui.text(String(open.length), {
                        size: 11, color: "accent", pad: 3, fill: "accent-subtle",
                        radius: 5, tabular: true, shrink: false,
                    }),
                    ...STATUSES.filter((status) => status !== "done" && (wide || countOf(status) > 0)).map((status) => {
                        const n = countOf(status);
                        return ui.text(`${STATUS_LABEL[status]} ${n}`, {
                            key: `chip-${status}`, size: 11,
                            color: n ? STATUS_COLOR[status] : "text-weaker",
                            pad: 3, fill: n ? STATUS_BG[status] || "surface-2" : "surface-2",
                            radius: 5, tabular: true, shrink: false,
                        });
                    }),
                    ui.col({ grow: 1 }),
                    ui.button({
                        text: mode === "project" ? "按项目" : mode === "status" ? "按状态" : "按会话",
                        size: "small", variant: "ghost",
                        help: "切换分组方式：项目 / 状态 / 会话",
                        onPress: () => groupMode.Set(mode === "project" ? "status" : mode === "status" ? "session" : "project"),
                    }),
                ]),
                ...todoBody,
            ]);

            const doneNode = doneCard(done, doneItems.length);
            const right = ui.col({ key: "butler-right", w: wide ? 300 : "full", shrink: false, gap: 12 }, [
                scanCard(scan),
                reportsCard(false),
                ...(doneNode ? [doneNode] : []),
            ]);

            const main = wide
                ? ui.row({ key: "butler-main", gap: 14, w: "full", align: "start" }, [left, right])
                : ui.col({ key: "butler-main", gap: 12, w: "full" }, [left, right]);

            const footer = ui.row({ key: "butler-footer", justify: "end", w: "full", shrink: false }, [
                ui.text(`v${version} · 数据保存在本地 Rune${digestAt.Get() ? ` · 巡检 ${dateStamp(digestAt.Get())}` : ""}`, { size: 11, color: "text-weaker" }),
            ]);

            return ui.col({ key: "butler-root", w: "full", h: "full", fill: "bg-base", pad: 18, gap: 14, clip: true }, [
                ui.col({ grow: 1, minH: 0, w: "full", gap: 12, scrollY: true }, [
                    header, stats, analytics, addRow, main,
                ]),
                footer,
            ]);
        });
    }

    ctx.AddPanel({
        id: "main", title: "管家", icon: "board", width: 720, render,
        onFocus: () => {
            if (!lastScan || Date.now() - lastScan.at > SCAN_TTL_MS) void scan();
            void ingestDigest(true);
        },
    });

    ctx.AddDialog({
        id: "todo-detail",
        title: "详情",
        size: "x-large",
        render: (view, props) => {
            const todo = state().items.find((item) => item.id === props?.data?.todoId);
            if (!todo) return ui.col({ pad: 16 }, [ui.text("这条事项已不存在", { color: "text-weak" })]);
            const open = isOpen(todo);
            const status = statusOf(todo);
            const color = STATUS_COLOR[status] || "text-weak";
            // 旧条目没有 history：至少显示一条创建记录，之后的变化会自动记录
            const timeline = Array.isArray(todo.history) && todo.history.length
                ? todo.history
                : [{ at: todo.createdAt, kind: "create" }];
            // 不包整窗 Memo：输入框必须暴露在 memo 之外，宿主才会随编辑器变化重绘（原生输入、全选、退格）。
            // 重内容各自用子 Memo 缓存。
            return ui.col({ key: "detail-root", w: "full", h: "full", gap: 10, pad: 16 }, [
                view.Memo("detail-top", `${todos.Version()}:${todo.id}:${exempt.Version()}`, () => ui.col({ key: "detail-top", w: "full", gap: 8, shrink: false }, [
                    ui.row({ align: "center", gap: 8, w: "full", shrink: false }, [
                        ui.col({ w: 3, h: 14, fill: color, radius: 2, shrink: false }),
                        statusBadge(todo),
                        ui.text(projectOf(todo), { size: 11, color: "text-weaker" }),
                        ui.col({ grow: 1 }),
                        ui.text(`更新于 ${relTime(todo.updatedAt)}`, { size: 11, color: "text-weaker", tabular: true }),
                    ]),
                    ui.row({ key: "detail-status", align: "center", gap: 6, w: "full", shrink: false }, [
                        ui.text("状态", { size: 11, color: "text-weaker", shrink: false }),
                        ...STATUSES.map((next) => ui.button({
                            text: status === next ? `✓ ${STATUS_LABEL[next]}` : STATUS_LABEL[next],
                            size: "small",
                            variant: status === next ? "ghost-muted" : "ghost",
                            help: next === "done" ? "仅在用户确认完成后使用" : undefined,
                            onPress: () => { if (status !== next) setStatus(todo.id, next); },
                        })),
                    ]),
                    ui.text(todo.title, { size: 15, weight: "semibold", wrap: true }),
                ])),
                ui.col({ key: "detail-scroll", w: "full", grow: 1, minH: 0, gap: 10, scrollY: true }, [
                    ...(todo.detail ? [ui.markdown({
                        key: "detail-body", source: todo.detail, size: 12, w: "full",
                        selectable: true, pad: 10, fill: "bg-weak", radius: 6, shrink: false,
                    })] : [ui.text("（无详情）", { size: 12, color: "text-weaker" })]),
                    ...(todo.links?.length ? [ui.col({ key: "detail-links", w: "full", gap: 4, shrink: false }, [
                        ui.text("关联产出物", { size: 11, color: "text-weaker" }),
                        ...todo.links.map((link, index) => ui.row({
                            key: `detail-link-${index}`, align: "center", gap: 8, w: "full", h: 24,
                            cursor: "pointer", onPress: () => System.OpenExternal(link.url),
                            fill: "bg-weak", radius: 6, pad: 4,
                        }, [
                            ui.col({ w: 3, h: 12, fill: "accent", radius: 2, shrink: false }),
                            ui.text(link.label, { size: 12, color: "accent", weight: "medium", shrink: false }),
                            ui.text(link.url, { size: 11, color: "text-weaker", grow: 1, minW: 0, truncate: true }),
                            ui.text("↗", { size: 11, color: "accent", shrink: false }),
                        ])),
                    ])] : []),
                    ...(todo.attachments?.length || attachmentsSupported() ? [ui.col({ key: "detail-attachments", w: "full", gap: 4, shrink: false }, [
                        ui.row({ align: "center", gap: 6, w: "full" }, [
                            ui.text("附件", { size: 11, color: "text-weaker" }),
                            ui.text(String(todo.attachments?.length || 0), { size: 10, color: "text-weaker", tabular: true }),
                            ui.col({ grow: 1 }),
                            ...(todo.attachments?.some((a) => a.origin === "local" && !a.expiredAt) ? [ui.button({
                                text: "文件夹", size: "small", variant: "ghost",
                                help: "在文件管理器中打开附件目录",
                                onPress: () => System.OpenPath?.(`${attachmentRoot()}/${todo.id}`),
                            })] : []),
                            ui.text(`已完成条目保留 30 天后自动清理`, { size: 10, color: "text-weaker" }),
                        ]),
                        ...(todo.attachments || []).map((attachment, index) => ui.row({
                            key: `att-${todo.id}-${index}`, align: "center", gap: 6, w: "full", h: 24,
                            fill: "bg-weak", radius: 6, pad: 4,
                        }, [
                            ui.text(attachment.expiredAt ? "×" : "•", { size: 11, color: attachment.expiredAt ? "text-weaker" : "accent", shrink: false }),
                            ui.text(attachment.name, { size: 11, grow: 1, minW: 0, truncate: true, color: attachment.expiredAt ? "text-weaker" : "text-base" }),
                            ...(attachment.size ? [ui.text(formatBytes(attachment.size), { size: 10, color: "text-weaker", tabular: true, shrink: false })] : []),
                            ...(attachment.expiredAt
                                ? [ui.text("已清理", { size: 10, color: "text-weaker", shrink: false })]
                                : [
                                    ui.button({ text: "打开", size: "small", variant: "ghost", onPress: () => openAttachment(attachment) }),
                                    ...(attachment.origin === "local" ? [
                                        ui.button({ text: "定位", size: "small", variant: "ghost", onPress: () => System.Reveal?.(attachment.path) }),
                                        ui.button({ text: "×", size: "small", variant: "ghost", help: "删除附件", onPress: () => void removeAttachment(todo, attachment) }),
                                    ] : []),
                                ]),
                        ])),
                        ...(attachmentsSupported() ? (attachExpanded.has(todo.id) ? [
                            ui.text("导入文件到本地附件目录（不是回复框）：填完整路径", { size: 10, color: "text-weaker", wrap: true }),
                            ui.field({
                                key: `attach-entry-${todo.id}`, editor: attachEditor,
                                placeholder: "/data/report.html",
                                w: "full",
                            }),
                            ui.row({ justify: "end", gap: 6, w: "full", shrink: false }, [
                                ui.button({
                                    text: "取消", size: "small", variant: "ghost",
                                    onPress: () => { attachExpanded.delete(todo.id); attachToggled.Fire(); },
                                }),
                                ui.button({ text: "导入附件", size: "small", onPress: () => void attachFile(todo, attachEditor.Text()) }),
                            ]),
                        ] : [
                            ui.button({
                                text: "+ 添加附件", size: "small", variant: "ghost",
                                help: "打开系统文件选择框导入文件（不是回复框）",
                                onPress: () => void pickAndAttach(todo),
                            }),
                        ]) : [ui.text("当前 Rune 版本不支持本地附件", { size: 10, color: "text-weaker" })]),
                    ])] : []),
                    ...(todo.form ? [renderForm(todo, view)] : []),
                    ...(todo.session ? [ui.row({ align: "center", gap: 8, w: "full", shrink: false }, [
                        ui.text("来源会话", { size: 11, color: "text-weaker", shrink: false }),
                        ui.text(todo.session.id, { size: 11, color: "text-weak", grow: 1, minW: 0, truncate: true }),
                        ui.button({
                            text: isExempt(todo.session.id) ? "豁免 ✓" : "豁免", size: "small", variant: "ghost",
                            help: "开启后该会话的消息与回报不再转发给管家",
                            onPress: () => toggleExempt(todo.session.id),
                        }),
                        ui.button({
                            text: "打开会话", size: "small", variant: "ghost",
                            onPress: () => { Dialog.Close(); openSession(todo.session); },
                        }),
                    ])] : []),
                    ui.row({ align: "center", gap: 12, w: "full", shrink: false }, [
                        ui.text(`创建于 ${dateStamp(todo.createdAt)}`, { size: 10, color: "text-weaker", tabular: true }),
                        ui.text(`更新于 ${dateStamp(todo.updatedAt)}`, { size: 10, color: "text-weaker", tabular: true }),
                    ]),
                    ui.col({ key: "detail-history", w: "full", gap: 4, shrink: false }, [
                        ui.row({ align: "center", gap: 6, w: "full" }, [
                            ui.text("时间线", { size: 11, color: "text-weaker" }),
                            ui.text(`${timeline.length} 条 · 最近在前`, { size: 10, color: "text-weaker", tabular: true }),
                        ]),
                        ...timeline.map((entry, index) => historyRow(todo, entry, index)).reverse(),
                    ]),
                ]),

                // 回复框：不放 Memo，保持原生输入行为
                ui.col({ key: "reply-box", w: "full", gap: 4, shrink: false }, [
                    ui.row({ align: "center", gap: 6, w: "full" }, [
                        ui.text("回复管家（直接发送到管家会话）", { size: 11, color: "text-weaker", grow: 1, minW: 0 }),
                        ...(todo.replies?.length ? [ui.text(`${todo.replies.length} 条`, { size: 10, color: "text-weaker", tabular: true, shrink: false })] : []),
                    ]),
                    ui.field({
                        key: "reply-entry", editor: replyEditor,
                        placeholder: "输入回复…（Enter 发送）",
                        w: "full",
                        onSubmit: () => void sendReply(todo),
                    }),
                    ui.row({ justify: "end", gap: 6, w: "full", shrink: false }, [
                        ...(todo.replies || []).slice(-1).map((reply, index) => ui.text(
                            `↳ ${reply.text}`,
                            { key: `reply-${todo.id}-${index}`, size: 10, color: "text-weaker", wrap: true, grow: 1, minW: 0 },
                        )),
                        ui.button({ text: "发送给管家", size: "small", onPress: () => void sendReply(todo) }),
                    ]),
                ]),
                view.Memo("detail-actions", `${todos.Version()}:${todo.id}`, () => ui.row({ key: "detail-actions", justify: "end", gap: 8, w: "full", shrink: false }, [
                    ui.button({
                        text: open ? "标记完成" : "恢复", size: "small",
                        onPress: () => toggleDone(todo.id),
                    }),
                    ui.button({
                        text: "删除", size: "small", variant: "ghost",
                        onPress: () => { removeTodo(todo.id); Dialog.Close(); },
                    }),
                    ui.button({ text: "关闭", size: "small", variant: "ghost", onPress: () => Dialog.Close() }),
                ])),
            ]);
        },
    });

    function dayLabel(key) {        const format = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
        const today = new Date();
        if (key === format(today)) return `今天 · ${key}`;
        if (key === format(new Date(today.getTime() - 86400000))) return `昨天 · ${key}`;
        return key;
    }

    ctx.AddDialog({
        id: "reports",
        title: "报告",
        size: "x-large",
        render: (view) => view.Memo("reports", `${weeklies.Version()}:${dailies.Version()}`, () => {
            const dailyList = Array.isArray(dailies.Get()) ? dailies.Get() : [];
            const weeklyList = Array.isArray(weeklies.Get()) ? weeklies.Get() : [];
            const section = (label, kind, list) => (list.length ? [
                ui.row({ key: `reports-sec-${kind}`, align: "center", gap: 6, w: "full", h: 20, shrink: false }, [
                    bar("accent", 10),
                    ui.text(label, { size: 11, weight: "medium" }),
                    ui.text(String(list.length), { size: 10, color: "text-weaker", tabular: true }),
                ]),
                ...list.map((report) => ui.row({
                    key: `report-row-${kind}-${report.id}`, align: "center", gap: 8, w: "full", h: 26,
                    pad: 4, radius: 6, fill: "bg-weak", cursor: "pointer",
                    onPress: () => Dialog.Open("report-detail", { kind, id: report.id }),
                }, [
                    ui.text(report.title, { size: 12, grow: 1, minW: 0, truncate: true }),
                    ...(report.weekStart ? [ui.text(report.weekEnd && report.weekEnd !== report.weekStart ? `${report.weekStart} ~ ${report.weekEnd}` : report.weekStart, { size: 10, color: "text-weaker", tabular: true, shrink: false })] : []),
                    ui.text(dateStamp(report.generatedAt), { size: 10, color: "text-weaker", tabular: true, shrink: false }),
                ])),
            ] : []);
            return ui.col({ key: "reports-root", w: "full", h: "full", gap: 8, pad: 16 }, [
                ui.row({ align: "center", gap: 8, w: "full", shrink: false }, [
                    ui.text(`日报 ${dailyList.length} 期 · 周报 ${weeklyList.length} 期`, { size: 12, color: "text-weak", grow: 1, minW: 0 }),
                    ui.button({ text: "立即生成日报", size: "small", variant: "ghost", onPress: () => void requestDailyReport() }),
                    ui.button({ text: "立即生成周报", size: "small", variant: "ghost", onPress: () => void requestWeeklyReport() }),
                    ui.button({ text: "关闭", size: "small", variant: "ghost", onPress: () => Dialog.Close() }),
                ]),
                ...(!dailyList.length && !weeklyList.length ? [ui.text("暂无报告：日报随早间巡检生成，周报可在设置里开启每周自动生成。", { size: 11, color: "text-weaker" })] : []),
                ui.col({ grow: 1, minH: 0, w: "full", gap: 4, scrollY: true }, [
                    ...section("日报", "daily", dailyList),
                    ...section("周报", "weekly", weeklyList),
                ]),
            ]);
        }),
    });

    ctx.AddDialog({
        id: "report-detail",
        title: "报告详情",
        size: "x-large",
        render: (view, props) => view.Memo("report-detail", `${weeklies.Version()}:${dailies.Version()}:${props?.data?.kind ?? ""}:${props?.data?.id ?? ""}`, () => {
            const pool = props?.data?.kind === "daily"
                ? (Array.isArray(dailies.Get()) ? dailies.Get() : [])
                : (Array.isArray(weeklies.Get()) ? weeklies.Get() : []);
            const report = pool.find((item) => item.id === props?.data?.id);
            if (!report) return ui.col({ pad: 16 }, [ui.text("这期报告不存在", { color: "text-weak" })]);
            return ui.col({ key: "report-detail-root", w: "full", h: "full", gap: 8, pad: 16 }, [
                ui.row({ align: "center", gap: 8, w: "full", shrink: false }, [
                    ui.text(report.title, { size: 14, weight: "semibold", grow: 1, minW: 0, truncate: true }),
                    ...(report.weekStart ? [ui.text(report.weekEnd && report.weekEnd !== report.weekStart ? `${report.weekStart} ~ ${report.weekEnd}` : report.weekStart, { size: 11, color: "text-weaker", tabular: true, shrink: false })] : []),
                    ui.text(dateStamp(report.generatedAt), { size: 11, color: "text-weaker", tabular: true, shrink: false }),
                    ui.button({ text: "关闭", size: "small", variant: "ghost", onPress: () => Dialog.Close() }),
                ]),
                ui.col({ grow: 1, minH: 0, w: "full", scrollY: true }, [
                    ui.markdown({ source: report.content, size: 12, w: "full", selectable: true }),
                ]),
            ]);
        }),
    });

    ctx.AddDialog({
        id: "done-history",
        title: "完成历史",
        size: "x-large",
        render: (view) => view.Memo("done-history", String(todos.Version()), () => {
            const doneItems = state().items.filter((todo) => !isOpen(todo))
                .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
            const byDay = new Map();
            for (const todo of doneItems) {
                const date = new Date(todo.doneAt ?? 0);
                const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
                if (!byDay.has(key)) byDay.set(key, []);
                byDay.get(key).push(todo);
            }
            const days = [...byDay.entries()];
            return ui.col({ key: "history-root", w: "full", h: "full", gap: 8, pad: 16 }, [
                ui.row({ align: "center", gap: 8, w: "full", shrink: false }, [
                    ui.text(`共 ${doneItems.length} 项 · ${days.length} 天`, { size: 12, color: "text-weak", grow: 1 }),
                    ui.button({ text: "关闭", size: "small", variant: "ghost", onPress: () => Dialog.Close() }),
                ]),
                ui.col({ grow: 1, minH: 0, w: "full", gap: 6, scrollY: true }, days.flatMap(([key, list]) => [
                    ui.row({ key: `hist-day-${key}`, align: "center", gap: 6, w: "full", h: 20, shrink: false }, [
                        bar("status-success", 10),
                        ui.text(dayLabel(key), { size: 11, weight: "medium" }),
                        ui.text(String(list.length), { size: 10, color: "text-weaker", tabular: true }),
                    ]),
                    ...list.map((todo) => ui.row({ key: `hist-${todo.id}`, align: "center", gap: 6, w: "full", h: 22 }, [
                        ui.text(clockTime(todo.doneAt), { size: 10, color: "text-weaker", tabular: true, shrink: false }),
                        ui.text(todo.title, { size: 12, color: "text-weak", grow: 1, minW: 0, truncate: true }),
                        ui.button({ text: "恢复", size: "small", variant: "ghost", onPress: () => toggleDone(todo.id) }),
                        ui.button({ text: "×", size: "small", variant: "ghost", help: "删除", onPress: () => removeTodo(todo.id) }),
                    ])),
                ])),
            ]);
        }),
    });

    ctx.AddDialog({
        id: "settings",
        title: "管家设置",
        size: "normal",
        render: (view) => view.Memo("butler-settings", `${modelPref.Version()}:${todos.Version()}:${exemptServers.Version()}:${autoReconcileOn.Version()}:${weeklyAuto.Version()}:${uiMode.Version()}`, () => {
            let models = [];
            try {
                models = Models?.List?.() || [];
            } catch (error) {
                models = [];
            }
            let servers = [];
            try {
                servers = Servers?.List?.() || [];
            } catch (error) {
                servers = [];
            }
            const exemptMap = exemptServers.Get() || {};
            const knownServers = new Set(servers.map((server) => server.key));
            const extraExempt = Object.keys(exemptMap).filter((key) => !knownServers.has(key));
            const current = modelPref.Get() || "";
            const options = [
                { value: "", label: "不指定（服务器默认）" },
                ...models.map((model) => ({
                    value: `${model.providerId}/${model.modelId}`,
                    label: `${model.name} · ${model.providerId}`,
                })),
            ];
            return ui.col({ key: "settings-root", w: "full", gap: 10, pad: 16 }, [
                ui.col({ key: "settings-ui-mode", w: "full", gap: 6, shrink: false }, [
                    ui.text("看板渲染模式", { size: 12, weight: "medium" }),
                    ui.text(
                        "HTML 原型按设计稿用原生 HTML/CSS 渲染，体验更贴近原型；随时可切回原生看板（v0.27.0 样式），数据完全共用。",
                        { size: 10, color: "text-weaker", wrap: true },
                    ),
                    ui.row({ align: "center", gap: 8, w: "full" }, [
                        ui.button({
                            text: uiMode.Get() === "native" ? "原生 ✓" : "原生（v0.27.0）",
                            size: "small", variant: uiMode.Get() === "native" ? "primary" : "outline",
                            onPress: () => uiMode.Set("native"),
                        }),
                        ui.button({
                            text: uiMode.Get() === "html" ? "HTML 原型 ✓" : "HTML 原型",
                            size: "small", variant: uiMode.Get() === "html" ? "primary" : "outline",
                            onPress: () => uiMode.Set("html"),
                        }),
                    ]),
                ]),
                ui.text("派活默认模型", { size: 12, weight: "medium" }),
                ui.text(
                    "butler spawn 新建会话时使用；续接已有会话继承原会话模型。选择后同步到服务器约需 1 分钟。",
                    { size: 11, color: "text-weaker", wrap: true },
                ),
                ui.select({
                    key: "model-select", value: current, options,
                    placeholder: "选择模型…", w: "full",
                    onChange: (event) => {
                        const value = event?.value || "";
                        modelPref.Set(value);
                        void syncModelToServer(value);
                    },
                }),
                ui.row({ align: "center", gap: 6, w: "full", shrink: false }, [
                    ui.text(current ? `当前：${current}` : "当前：服务器默认", { size: 11, color: "text-weak", grow: 1, minW: 0, truncate: true }),
                    ui.button({ text: "关闭", size: "small", variant: "ghost", onPress: () => Dialog.Close() }),
                ]),
                ui.col({ key: "settings-auto-reconcile", w: "full", gap: 4, shrink: false }, [
                    ui.row({ align: "center", gap: 8, w: "full" }, [
                        ui.col({ grow: 1, minW: 0, gap: 1 }, [
                            ui.text("自动核对并关闭", { size: 12, weight: "medium" }),
                            ui.text(
                                "关联的 PR 全部已合并、且没有待回答表单时，自动把条目标记为已完成（可在完成历史里恢复）",
                                { size: 10, color: "text-weaker", wrap: true },
                            ),
                        ]),
                        ui.switch({
                            key: "auto-reconcile", checked: autoReconcileOn.Get(),
                            onChange: (event) => {
                                const on = Boolean(event?.checked);
                                autoReconcileOn.Set(on);
                                // 核对会发网络请求：延迟执行，避免点开关时卡住
                                if (on) task.defer(() => void autoReconcile(true));
                            },
                        }),
                    ]),
                ]),
                ui.col({ key: "settings-weekly", w: "full", gap: 4, shrink: false }, [
                    ui.row({ align: "center", gap: 8, w: "full" }, [
                        ui.col({ grow: 1, minW: 0, gap: 1 }, [
                            ui.text("每周自动生成周报", { size: 12, weight: "medium" }),
                            ui.text(
                                "开启后每周一 9:00 由管家会话整理上周会话并写入周报（关闭会删除该定时任务）",
                                { size: 10, color: "text-weaker", wrap: true },
                            ),
                        ]),
                        ui.switch({
                            key: "weekly-auto", checked: weeklyAuto.Get(),
                            onChange: (event) => {
                                weeklyAuto.Set(Boolean(event?.checked));
                                task.defer(() => void ensureWeeklyAutomation());
                            },
                        }),
                    ]),
                ]),
                ui.col({ key: "settings-exempt-servers", w: "full", gap: 4, shrink: false }, [
                    ui.text("节点豁免", { size: 12, weight: "medium" }),
                    ui.text(
                        "豁免的节点上所有会话的消息与回报都不再转发给管家；与按会话豁免叠加（任一命中即豁免）。",
                        { size: 10, color: "text-weaker", wrap: true },
                    ),
                    ...servers.map((server) => ui.row({ key: `exempt-srv-${server.key}`, align: "center", gap: 8, w: "full" }, [
                        ui.col({ grow: 1, minW: 0, gap: 1 }, [
                            ui.text(server.name, { size: 11, color: "text-base", truncate: true }),
                            ui.text(endpointOf(server.key), { size: 10, color: "text-weaker", truncate: true }),
                        ]),
                        ui.switch({
                            key: `exempt-srv-sw-${server.key}`, checked: isExemptServer(server.key),
                            onChange: (event) => setExemptServer(server.key, Boolean(event?.checked)),
                        }),
                    ])),
                    ...extraExempt.map((key) => ui.row({ key: `exempt-extra-${key}`, align: "center", gap: 8, w: "full" }, [
                        ui.text(key, { size: 11, color: "text-weak", grow: 1, minW: 0, truncate: true }),
                        ui.switch({ key: `exempt-extra-sw-${key}`, checked: true, onChange: () => setExemptServer(key, false) }),
                    ])),
                    ...(!servers.length && !extraExempt.length ? [ui.text("没有已连接的节点", { size: 10, color: "text-weaker" })] : []),
                ]),
            ]);
        }),
    });

    ctx.AddCommand({
        id: "open", title: "Butler: 打开待验收工作台",
        slash: { name: "butler" }, requiresSession: true,
        run: () => Layout.OpenPanel("main"),
    });

    ctx.AddCommand({
        id: "scan", title: "Butler: 重新扫描会话",
        run: () => void scan(),
    });

    // 会话消息右键菜单：一键豁免（该会话的消息/回报不再转发给管家）
    ctx.AddMenuItem({
        menu: "session.message",
        id: "butler-exempt",
        title: "管家豁免：不转发该会话",
        order: 40,
        run: (messageId, context) => toggleExempt(context?.sessionId),
    });

    ctx.AddSlot({
        id: "pending", at: "session.header", order: 31,
        render: (view) => view.Memo("butler-header-badge", String(todos.Version()), () => {
            const count = state().items.filter(isOpen).length;
            return ui.row({}, [ui.button({
                text: `待验收 ${count}`, size: "small", variant: "ghost-muted",
                icon: "board", label: `Butler · ${count} 项待验收`, help: "打开待验收工作台",
                onPress: () => Layout.OpenPanel("main"),
            })]);
        }),
    });

    ctx.AddCommand({
        id: "watch-exec", title: "Butler: 切换 worker 回报",
        run: () => watchExec.Set(!watchExec.Get()),
    });

    ctx.AddCommand({
        id: "set-butler", title: "Butler: 将当前会话设为管家",
        slash: { name: "butler-me" }, requiresSession: true,
        run: () => setButlerSession(),
    });

    ctx.AddCommand({
        id: "digest-now", title: "Butler: 立即读取巡检结果",
        run: () => void ingestDigest(true),
    });

    ctx.AddCommand({
        id: "digest-auto", title: "Butler: 切换早间巡检 automation",
        run: () => {
            digestAuto.Set(!digestAuto.Get());
            if (digestAuto.Get()) void ensureDigestAutomation();
        },
    });

    ctx.AddCommand({
        id: "pin", title: "Butler: 切换全局跟随",
        run: () => pinned.Set(!pinned.Get()),
    });

    ctx.AddCommand({
        id: "sync-skill", title: "Butler: 重新同步 skill 到当前节点",
        run: () => {
            const routed = Sessions.Routed();
            clearServerVersion(skillVersion, routed?.serverId || serverKey());
            void syncSkill(routed, true);
        },
    });

    ctx.AddCommand({
        id: "exempt", title: "Butler: 切换当前会话的管家豁免",
        slash: { name: "butler-exempt" }, requiresSession: true,
        run: () => toggleExempt(Sessions.Routed()?.id),
    });

    ctx.AddCommand({
        id: "sync-agent", title: "Butler: 重新同步管家 agent 到当前节点",
        run: () => {
            const routed = Sessions.Routed();
            clearServerVersion(agentVersion, routed?.serverId || serverKey());
            void syncAgent(routed, true);
        },
    });

    ctx.AddCommand({
        id: "sync-node", title: "Butler: 重新同步 skill/agent 到当前节点",
        run: () => void syncAllToCurrentNode(),
    });

    ctx.AddCommand({
        id: "reload-server", title: "Butler: 重载服务器配置（agent/skill 生效）",
        run: () => {
            void request("POST", "/api/location/reload").then(
                () => Toast?.Info?.("服务器配置已重载", "新的 agent/skill 已生效"),
                (error) => Toast?.Error?.("重载失败", String(error?.message || error)),
            );
        },
    });

    // 面板 tab 是按会话存储的：跟随开启时，路由到哪个会话就在那里自动打开管家
    if (Sessions.RoutedChanged) {
        Sessions.RoutedChanged.Connect((session) => {
            void syncSkill(session);
            void syncAgent(session);
            void ingestDigest();
            void ingestWeeklies();
            void ingestDailies();
            void ensureDigestAutomation();
            void ensureWeeklyAutomation();
            // 切会话后扫描数据可能已过期（尤其跨 server），TTL 外补一次
            if (!lastScan || Date.now() - lastScan.at > SCAN_TTL_MS) void scan();
            if (!pinned.Get() || !session?.id) return;
            task.defer(() => {
                try {
                    Layout.OpenPanel("main", { sessionId: session.id, mode: "open" });
                } catch (error) {
                    // 打开失败时静默，用户仍可手动 /butler
                }
            });
        });
    }

    // 面板可见时每分钟心跳：数据过期就重扫，否则只刷新相对时间显示
    let disposed = false;
    ctx.Disposing.Connect(() => { disposed = true; });
    function tick() {
        if (disposed) return;
        task.delay(60, () => {
            if (disposed) return;
            try {
                if (Layout.PanelState("main") === "visible") {
                    if (!lastScan || Date.now() - lastScan.at > SCAN_TTL_MS) void scan();
                    else scanChanged.Fire();
                    void ingestDigest();
                    void ingestWeeklies();
                    void ingestDailies();
                    void cleanupAttachments();
                    void autoReconcile();
                }
            } catch (error) {
                // 面板状态不可读时跳过本轮
            }
            tick();
        });
    }
    tick();

    registerButlerTools(ctx, { todos, System, scan, resolveServer, markCall: markButlerCall, digest: () => ingestDigest(true), materialize: materializeAttachment, readAttachment, listSessions, dispatchTask, sendPrompt: postPrompt, stopSession: (sessionID, server) => Server.RequestAsync("POST", `/api/session/${Server.EncodeUri(sessionID)}/interrupt`, undefined, { server: server || serverKey(), timeout: 15 }), getDispatchJobs: () => (Array.isArray(dispatchJobs.Get()) ? dispatchJobs.Get() : []) });

    void syncSkill();
    void syncAgent();
    void scan();
    void ingestDigest(true);
    void ingestWeeklies(true);
    void ingestDailies(true);
    void ensureDigestAutomation();
    void ensureWeeklyAutomation();
    void cleanupAttachments(true);
    void autoReconcile();
});
