const { newTodo, patchTodo, isOpen, statusOf, PRIORITIES } = require("./model");

const string = { type: "string" };
const titleText = {
    type: "string", minLength: 1,
    description: "Short current state of the item. Keep it in sync with detail: when the work moves to a new phase, update the title too, not only the detail.",
};
const detailText = {
    type: "string",
    description: "The item's current state only. The board keeps every previous version in the item timeline, so do not repeat or re-summarize older content here.",
};
const priority = { type: "string", enum: PRIORITIES };
const status = {
    type: "string",
    enum: ["planned", "active", "review", "blocked", "done", "open"],
    description: "Workflow state: planned (registered, not started) | active (being worked on) | review (finished, waiting for the USER to verify or answer - the default) | blocked (waiting on something external) | done (the USER confirmed). 'open' is a legacy alias of review.",
};
const project = {
    type: "string",
    description: "Project/repo name used to group the board (for example ketaops, vteam). Defaults to the repo of the linked session's directory.",
};
const linkSchema = {
    type: "array",
    description: "Artifacts to attach: PRs, documents, URLs. Each item { label?: string, url: string } or a plain URL string.",
    items: {
        type: "object",
        properties: { label: string, url: { type: "string" } },
        required: ["url"],
        additionalProperties: false,
    },
};

const attachmentSchema = {
    type: "array",
    description: "Files to attach to the item. Give either a path/url reference, or `data` (base64 of the file content) to upload the file onto the user's machine - the board writes it into the plugin data dir and it becomes a normal local attachment (small files only, keep it under ~256 KB base64). Local files are kept 30 days after the item is done.",
    items: {
        type: "object",
        properties: {
            name: { type: "string", minLength: 1 },
            path: string,
            url: string,
            size: { type: "number" },
            mime: string,
            data: { type: "string", description: "base64-encoded file content; uploaded to the user's machine" },
            fetch: { type: "boolean", description: "Fetch the file onto the user's machine: from `url` over HTTP (a temporary file server or any URL), or from `path` via the opencode server (path is relative to the user's home on the server)" },
        },
        required: ["name"],
        additionalProperties: false,
    },
};

const formSchema = {
    type: "object",
    description: "Optional question form the user answers in the board: { type: 'single'|'multi'|'text', question, options?: string[] }. Put any full proposal/context in detail so the user never needs the chat history.",
    properties: {
        type: { type: "string", enum: ["single", "multi", "text"] },
        question: { type: "string" },
        options: { type: "array", items: { type: "string" } },
        clearAnswer: { type: "boolean", description: "Clear the user's existing answer (use when you replace the question with a new one)" },
    },
    required: ["type", "question"],
    additionalProperties: false,
};

const tools = {
    list: ["List the USER's workbench items (their acceptance list - not your own task list). Optionally filter by status (open/done/all), workflow state or priority.",
        { status: { type: "string", enum: ["open", "done", "all"] }, state: { type: "string", enum: ["planned", "active", "review", "blocked", "done"] }, priority }, []],
    add: ["Add an item FOR THE USER to their workbench. This is the user's list, not your internal todo. Set status to reflect where the work stands (default review = waiting for the user) and project so the board groups it.",
        { title: titleText, status, project, priority, detail: detailText, links: linkSchema, attachments: attachmentSchema, form: formSchema, session_id: string, server: string }, ["title"]],
    update: ["Update one of the USER's items by id: title, status, project, priority, detail, links, attachments, form, or session_id (link a session for jump-to-session). Keep status accurate: active while a worker runs, review when it needs the USER, done only after the USER confirmed; if user action remains, rewrite detail instead.",
        { id: string, title: titleText, status, project, priority, detail: detailText, links: linkSchema, attachments: attachmentSchema, form: formSchema, session_id: string, server: string }, ["id"]],
    done: ["Mark one of the USER's items as done. Only when the USER confirmed it is handled - never just because you finished your part. If user action remains (PR to merge, decision pending), update the detail and status instead and keep it open.", { id: string }, ["id"]],
    remove: ["Remove one of the USER's items by id. Use after the user confirms it is no longer needed, or to clean up stale done items.", { id: string }, ["id"]],
    attachment: ["Read the content of one of the USER's local attachments (text only, up to 256 KB). Call butler_list first to see attachment names for an item.", { id: string, name: { type: "string", minLength: 1 } }, ["id", "name"]],
    digest: ["Force-read the morning digest (~/.butler/digest.json) and merge it into the workbench. Returns diagnostics (home, read, parsed, items, added, updated, error).", {}, []],
    scan: ["Scan connected OpenCode sessions and return attention signals: running sessions, recently interrupted/failed sessions. Call this before adding todos to keep the workbench accurate.", {}, []],
    dispatch: ["Dispatch a task to a worker session WITHOUT needing any local CLI. Pass session_id to continue a known session; pass match/title to reuse a matching historical session; otherwise a new session is created. The task brief is self-contained (goal, context, acceptance criteria, constraints, report format).", { title: string, brief: { type: "string", minLength: 1 }, session_id: string, match: string, directory: string, model: string, agent: string, server: string, no_reuse: { type: "boolean" } }, ["brief"]],
    jobs: ["List worker sessions dispatched via butler_dispatch with their current status.", { status: string }, []],
    send: ["Send a text message to an existing OpenCode session (used to relay user replies without doing the work yourself).", { session_id: string, text: { type: "string", minLength: 1 }, server: string }, ["session_id", "text"]],
    stop: ["Interrupt a running worker session.", { session_id: string, server: string }, ["session_id"]],
    sessions: ["Search historical OpenCode sessions by title/directory keyword BEFORE spawning a worker, so you can continue an existing session and keep its context. Returns { id, title, directory, outcome, updated, priority, todos } sorted by relevance then recency.", { query: string, directory: string, limit: { type: "number" } }, []],
};

function findTodo(items, id) {
    const todo = items.find((item) => item.id === id);
    if (!todo) throw new Error(`Unknown todo id: ${id}`);
    return todo;
}

function registerButlerTools(ctx, deps) {
    const { todos, System, scan, resolveServer, markCall, listSessions, dispatchTask, sendPrompt, stopSession, getDispatchJobs } = deps;

    async function call(name, args, context) {
        if (["add", "update", "done", "remove"].includes(name)) markCall?.(context?.sessionId);
        const state = todos.Get();
        const items = Array.isArray(state?.items) ? state.items : [];
        const save = (next) => {
            todos.Set({ items: next });
            return next;
        };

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
            // 默认把待办关联到发起调用的会话，避免出现「未关联会话」
            const sessionId = args.session_id || context?.sessionId;
            const session = sessionId
                ? { id: sessionId, server: resolveServer(sessionId, args.server) }
                : null;
            const id = System.RandomId();
            // 带 base64 内容的附件先落盘到用户机器，再登记为本地附件
            const attachments = Array.isArray(args.attachments) && deps.materialize
                ? await Promise.all(args.attachments.map((attachment) => deps.materialize(id, attachment)))
                : args.attachments;
            const todo = newTodo({
                id, title: args.title, priority: args.priority,
                status: args.status, project: args.project,
                detail: args.detail, links: args.links, attachments, form: args.form, source: "agent", session,
            });
            save([...items, todo]);
            return todo;
        }

        if (name === "dispatch") {
            if (!dispatchTask) throw new Error("butler_dispatch 不可用（请重装最新版插件）");
            const result = await dispatchTask(args);
            return result;
        }
        if (name === "jobs") {
            const jobs = getDispatchJobs ? getDispatchJobs() : [];
            return { total: jobs.length, jobs: args.status ? jobs.filter((j) => j.status === args.status) : jobs };
        }
        if (name === "send") {
            if (!sendPrompt) throw new Error("butler_send 不可用");
            await sendPrompt(args.session_id, args.text, args.server);
            return { sent: true, session_id: args.session_id };
        }
        if (name === "stop") {
            if (!stopSession) throw new Error("butler_stop 不可用");
            await stopSession(args.session_id, args.server);
            return { interrupted: true, session_id: args.session_id };
        }
        if (name === "sessions") {
            if (!listSessions) return { sessions: [], error: "not available" };
            const found = await listSessions({ query: args.query || "", directory: args.directory || "", limit: args.limit || 20 });
            const bySession = new Map();
            for (const todo of items) {
                if (!todo.session?.id) continue;
                if (!bySession.has(todo.session.id)) bySession.set(todo.session.id, []);
                bySession.get(todo.session.id).push(todo.id);
            }
            return {
                total: found.length,
                sessions: found.map((entry) => ({
                    ...entry,
                    todos: bySession.get(entry.id) || [],
                })),
            };
        }
        if (name === "scan") return scan();
        if (name === "digest") return deps.digest();
        if (name === "attachment") {
            if (!deps.readAttachment) throw new Error("当前 Rune 版本不支持读取附件");
            return deps.readAttachment(args.id, args.name);
        }

        const todo = findTodo(items, args.id);
        if (name === "remove") {
            save(items.filter((item) => item.id !== todo.id));
            return { id: todo.id, removed: true };
        }
        if (name === "done") {
            const next = save(items.map((item) => (item.id === todo.id ? patchTodo(item, { status: "done" }) : item)));
            return next.find((item) => item.id === todo.id);
        }
        if (name === "update") {
            const patch = { ...args };
            // 显式传 session_id，或原待办没有关联时默认关联到调用方会话
            const sessionId = patch.session_id || (!todo.session ? context?.sessionId : null);
            if (sessionId) patch.session = { id: sessionId, server: resolveServer(sessionId, patch.server) };
            delete patch.session_id;
            delete patch.server;
            if (Array.isArray(patch.attachments) && deps.materialize) {
                patch.attachments = await Promise.all(patch.attachments.map((attachment) => deps.materialize(todo.id, attachment)));
            }
            const next = save(items.map((item) => item.id === todo.id ? patchTodo(item, patch) : item));
            return next.find((item) => item.id === todo.id);
        }
        throw new Error(`Unknown tool: ${name}`);
    }

    const contributions = Object.entries(tools).map(([name, [description, properties, required = []]]) =>
        ctx.AddMcpTool({
            name: `butler_${name}`, description,
            inputSchema: { type: "object", properties, required, additionalProperties: false },
            call: (args, context) => call(name, args, context),
        }));

    ctx.Disposing.Connect(() => {
        for (const contribution of contributions) contribution.Withdraw();
    });
}

module.exports = { registerButlerTools, tools };
