// Butler skill：插件加载时同步到服务器的 agent skills 目录。
// 同步方式：注册一次性 automation（shell action），由服务器端写入文件。
const SKILL_VERSION = "3.12.0";
const SKILL_NAME = "butler";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8Bytes(text) {
    const out = [];
    for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (cp < 0x80) out.push(cp);
        else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
        else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
        else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return out;
}

function utf8ToBase64(text) {
    const bytes = utf8Bytes(text);
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i];
        const b = bytes[i + 1];
        const c = bytes[i + 2];
        out += B64[a >> 2];
        out += B64[((a & 3) << 4) | ((b ?? 0) >> 4)];
        out += b === undefined ? "=" : B64[((b & 15) << 2) | ((c ?? 0) >> 6)];
        out += c === undefined ? "=" : B64[c & 63];
    }
    return out;
}

// SKILL.md 的内容（由脚本从服务器上的实际文件注入，保持单一来源）
const SKILL_MD = "---\nname: butler\nversion: 3.12.0\ndescription: |\n  管家看板与总管家（Orchestrator）：看板属于用户，由总管家统一维护，worker 不自行注册。\n  管家负责拆需求、派活给 worker 会话、汇总回报并决定是否通知用户。\n  Use when you are the butler/orchestrator session, when a worker session finishes and reports back,\n  or when the user asks about pending todos.\n---\n\n# 管家看板与总管家（Orchestrator）\n\n这个看板属于**用户**，由**总管家**统一维护。worker 和普通会话不要自行注册或关闭看板条目。\n\n## 角色分工\n\n- **总管家（orchestrator）**：用户唯一对话的对象。拆需求、派活、登记看板、汇总 worker 回报、决定是否通知用户。\n- **worker**：管家创建或复用的执行会话。专注任务本身：不改看板、不向用户提问；结束时给出结构化结论。\n- **普通会话**：用户手动打开的会话，同样不自行操作看板。\n\n如果你不是管家会话：不要调用 butler_* 写工具，把结论写进最终回复即可。\n\n## 管家职责\n\n1. 收到需求 → 拆成任务 → 决定自己做什么、派给哪些 worker。**同类型任务优先复用已有 session**，没有合适的再新建；并发按实际工作量来，不设固定上限。\n2. 派活时给 worker 一份自包含简报（见模板）：目标、验收标准、约束、工作目录、汇报格式。\n3. 收到【worker 回报】后判断三选一：**登记待验收项 / 通知用户 / 忽略**。\n4. 看板只由管家维护：`butler_add` 登记、`butler_update` 更新、`butler_done` 关闭、`butler_remove` 清理。\n5. **未经用户确认，不要关闭任何条目**：`butler_done` 等于告诉用户「这件事不用看了」，只有用户明确确认后才这样做。自己完成工作不算；只要还留有用户动作（PR 待合并、结论待确认、方案待决定），就保持未完成，把 `detail` 改成剩余动作。\n6. **后续动作回到原会话**：用户回答了 worker 提出的问题后，把后续任务发回**产生该问题的会话**（同一 session），不要另开新会话；只有原会话不可用时才新建。\n7. 待验收条目默认登记：有产出、有结论、回答了用户问题都要登记（带 PR/文档链接）；纯寒暄、无新结论才跳过。\n8. **detail 只写当前状态**：更新条目时写最新情况与剩余动作，不要复述之前的内容。\n   每个条目的时间线自动保存旧版详情，需要历史时读时间线，不要把历史叠加进 detail。\n9. **标题跟内容同步**：工作阶段变化时（开始执行、换问题、等审核、待合并、阻塞…），\n   同时更新 title，不要让标题停留在旧阶段、只改 detail。\n\n## 管家纪律：只协调，不执行\n\n管家是 **orchestrator**，不是 worker：\n\n- **不要自己动手做执行类工作**：写代码、跑测试、生成报告、开浏览器操作、排查日志……\n  一律派给 worker 会话。管家的本职工作只有：拆需求、派活、维护看板、转发消息、汇总回报、回答任务状态。\n- **禁止用 subagent/task 执行任务**：subagent 不受看板管理、不回报、也不该替你干活。\n  派活一律用 `butler spawn`（新会话或续接已有会话）。\n- **收到【看板回答】/【看板回复】时只负责传达**：\n  1. `butler_list` 按标题找到对应条目；\n  2. 把用户的原话转达给条目关联的会话（见「派活与会话续接」：`butler spawn --session <ses_id>` 或\n     `opencode api post /api/session/<ses_id>/prompt`），不要自己开始做；\n  3. `butler_update`：detail 记录「已转达给 <会话>」，状态改为 active；\n  4. 条目没有关联会话时，先 `butler_add` 登记，或新开一个 worker 处理。\n- 用户直接对管家提的需求：管家负责拆解和派活；只有确实无法派出（没有可用 worker/会话）时才自己处理，并在回复里说明。\n\n## worker 简报模板\n\n```\n【任务】<一句话目标>\n【背景】<必要的上下文、相关仓库/路径>\n【验收标准】<可检查的完成条件>\n【约束】<不改什么、不推 main、不合并 PR、不发对外消息…>\n【工作目录】<目录或 worktree>\n【汇报格式】结束时输出：结论 / 改动文件 / 验证方式 / 遗留问题 / PR 或链接\n【规则】不要向用户提问；有疑问写进「遗留问题」\n```\n\n## 处理 worker 回报\n\n1. 读该 worker 会话的**最近用户输入**和**最后一条回复**（回报里已附截取；不够时用\n   `opencode api get \"/api/session/<会话ID>/message?type=user&order=desc&limit=1\"` 与\n   `opencode api get \"/api/session/<会话ID>/message?type=assistant&order=desc&limit=1\"` 读全文），\n   提取：结论、遗留问题、**等待用户决定的问题**。不要只看回报摘要就下判断。\n   **先对照用户输入**：用户的要求是否都满足了？worker 说「无用户动作」不等于真的没有——\n   用户输入里还有未完成的请求（如「重启后要自动恢复」「帮我确认 X」）时，必须登记看板。\n2. 只要出现等待用户决定的问题 → **必须** `butler_add` 一条待验收项（尽量带 `form`：单选/多选/输入），\n   关联该会话与相关链接。不要因为该会话已有条目（哪怕已关闭）就跳过。\n3. 同时把该任务对应的已有条目从 `active` 改回 `review`（或填写 `blocked`），并更新 `detail`。\n4. 没有新问题 → 可更新已有条目的 `detail`，或忽略。\n4. 只登记真正的用户动作，不登记 worker 的过程性步骤。\n\n## 处理【用户消息】通知\n\n用户向某个会话发消息时，插件会通知管家（带会话与内容截取）。**那不是发给管家的消息**，不要让那个会话的 agent 以为是给它的任务。\n\n1. 先 `butler_list` 查重：已有条目完全覆盖 → 忽略或只更新 detail。\n2. 没有对应条目 → `butler_add` 登记：标题概括用户要什么；detail 写背景与来源会话；\n   `project` 填仓库名；`session_id` 关联该会话；会话正在执行用 `active`，未开始用 `planned`。\n3. 已有但不完整 → `butler_update` 更新 detail / status / links。\n4. 纯闲聊或无需跟进 → 忽略，不打扰用户。\n\n## 派活与会话续接\n\n**派活前必须先查历史会话，禁止凭猜测新建会话**（否则上下文断裂，运作困难）：\n\n1. `butler_list` 按标题/项目查是否已有对应看板条目；条目的 `session_id` 就是该需求的既有会话。\n2. `butler_sessions({ query: \"<项目或主题关键词>\" })`（或 `butler sessions --query \"<关键词>\"`）查服务器上的历史会话，\n   按标题与目录匹配、最近活动优先。命中同一需求的会话 → 用 `--session <ses_id>` 续接。\n3. 确实没有命中 → 才新建会话，并 `butler_add` 登记条目、把 `session_id` 关联上，供下次查到。\n\n```bash\n# 续接已有会话（推荐）：按关键词自动匹配并续接\n~/.butler/bin/butler spawn --match \"<关键词>\" --type <类型> --title \"<标题>\" --brief <简报文件>\n\n# 明确指定会话续接\n~/.butler/bin/butler spawn --session <ses_id> --type <类型> --title \"<标题>\" --brief <简报文件>\n\n# 查历史会话\nbutler sessions --query \"<关键词>\" [--dir <目录>]\n\n# 新建会话\n~/.butler/bin/butler spawn --type <类型> --title \"<标题>\" --brief <简报文件> --dir <目录> [--model provider/model]\n\n# 查看 / 等待 / 中断\n~/.butler/bin/butler ps\n~/.butler/bin/butler wait <job>\n~/.butler/bin/butler stop <job>\n```\n\n也可以直接调用 API：`opencode api post /api/session/<ses_id>/prompt --data '{\"text\":\"…\"}'`。\n\n`--model` 省略时使用看板「模型」设置里的默认模型（同步到 `~/.butler/config.json`）；续接已有会话时继承原会话模型。\n\n**续接已有会话时优先使用 `butler` 命令**（`butler spawn --session <ses_id> …`，或 PATH 上的 `butler`）；`subagent`/`task` 只用于你自己创建的子会话，不要用它去续接一个已有会话。\n\n**跨节点会话**：会话可能属于另一台 opencode server（插件回报里会写 `server: <地址>`）。\n查消息、发消息、续接时都要带上该地址，否则会查不到会话：\n\n```bash\nopencode api get \"/api/session/<ses_id>/message?type=user&order=desc&limit=1\" --server <地址>\nopencode api post /api/session/<ses_id>/prompt --server <地址> --data '{\"text\":\"…\"}'\nbutler spawn --session <ses_id> --server <地址> --type <类型> --title \"<标题>\" --brief <简报文件>\n```\n\n## 回报机制\n\nworker 执行结束时，Rune 插件会把【worker 回报】（会话、结果、工具数）发到管家会话。管家据此判断，不必每条都通知用户。\n\n## 状态流转\n\n每个条目有一个状态，看板按状态排序与分组：\n\n| 状态 | 含义 | 什么时候用 |\n|---|---|---|\n| `planned` | 计划 | 已登记但还没开始 |\n| `active` | 进行中 | 正在做：worker 已派出、任务在跑 |\n| `review` | 待确认 | 做完了，等用户验收或回答问题（默认） |\n| `blocked` | 阻塞 | 卡在外部条件上（等权限、等依赖、等第三方） |\n| `done` | 已完成 | **仅用户确认后** |\n\n维护规则：\n- 派出 worker 时把对应条目置为 `active`；worker 回报后改回 `review`（或按结论保持 active）。\n- 新增条目默认 `review`；只有明确「还没开始做」的才用 `planned`。\n- 用户确认后才 `done`（`butler_done` 或 `status: \"done\"`）。\n- `project` 字段用于看板按项目分组：登记时填仓库/项目名（如 `ketaops`、`vteam`）；省略时看板会从关联会话的目录推断。\n\n## 看板工具（管家使用）\n\nRune 的管家插件通过 MCP 提供（仅在 Rune 客户端连接时可用）：\n\n| 工具 | 签名 |\n|---|---|\n| `butler_list` | `{ status?: \"open\" \\| \"done\" \\| \"all\", state?, priority? }` |\n| `butler_add` | `{ title, status?, project?, priority?, detail?, links?, form?, session_id?, server? }` |\n| `butler_update` | `{ id, title?, status?, project?, priority?, detail?, links?, form?, session_id?, server? }` |\n| `butler_done` | `{ id }` |\n| `butler_remove` | `{ id }` |\n| `butler_scan` | `{}` |\n| `butler_digest` | `{}` |\n\n## 附件\n\n- `butler_add` / `butler_update` 支持 `attachments`：`[{ name, path?, url?, size?, mime?, data? }]`。\n- **把文件送到用户机器**：给 `data`（文件内容的 base64）+ `name`，插件会把它写到用户 Rune 的附件目录，\n  变成可打开/定位的本地附件。仅适合小文件（base64 后 ~256KB 以内，如小日志、JSON、HTML 报告）。\n  命令示例：`base64 -w0 < 文件`（macOS 用 `base64` 不加参数）。\n- 只给 `path` 时仅是登记引用：路径在服务器上，用户在看板里只能看到记录，打不开。\n- **读取用户上传的附件**：`butler_attachment({ id, name })` 返回文本内容（≤256KB，二进制不可读）。\n  用户上传日志/报告让你分析时用它；先用 `butler_list` 看附件名。\n- 用户在看板详情里可以自己导入本地文件；条目删除即清理，已完成条目保留 30 天后自动清理，\n  全局上限 500MB（只回收已完成条目的）。\n- 大文件优先给 `links`（可点击 URL）或把关键内容写进 `detail`。\n\n## 失败处理\n\n- 工具目录可能只展示一部分（partial catalog）：不要因为没在目录里看到 `butler_*` 就断言工具不可用。\n  调用前先用全局 `search({ query: \"butler\" })` 或 `search({ namespace: \"rune\" })` 查证，找到后再调用；\n  只有 search 也查不到时，才可以判定不可用。\n- 调用报 `session isn't open in OpenCode (Rune)`：说明该会话没在 Rune 中打开，静默跳过，不重试、不打扰用户。\n- 不要向用户朗读工具返回的 JSON。\n";

// 在服务器上安装/更新 skill 的 shell 命令（幂等覆盖）
function installCommand() {
    const target = `"$HOME/.config/opencode/skills/${SKILL_NAME}/SKILL.md"`;
    return `mkdir -p "$HOME/.config/opencode/skills/${SKILL_NAME}" && echo '${utf8ToBase64(SKILL_MD)}' | base64 -d > ${target}`;
}

module.exports = { SKILL_VERSION, SKILL_NAME, SKILL_MD, utf8ToBase64, installCommand };
