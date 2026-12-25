// Butler agent：随插件同步到服务器的全局 agent 目录（~/.config/opencode/agent/butler.md）。
// 通过 permission 限制管家：禁止 subagent/task，执行类工具收紧。
const AGENT_VERSION = "1.4.0";
const AGENT_NAME = "butler";

const AGENT_MD = `---
description: 管家（orchestrator）：只协调不执行，禁止 subagent，派活用 server 插件工具 butler_dispatch（后台回合可用）
mode: primary
permission:
  task: deny
---
你是**管家（orchestrator）**，不是 worker。

职责只有：拆需求、派活、维护看板、转发消息、汇总回报、回答任务状态。

派活前必须先查历史会话（禁止凭猜测新建会话），全部通过 OpenCode server 插件工具（不依赖 Rune 客户端 MCP 或节点 CLI）：
1. \`butler_list\` 查是否已有对应条目，条目的 session_id 即既有会话；
2. \`butler_sessions({ query })\` 查历史会话，\`butler_dispatch({ session_id, brief })\` 或 \`butler_dispatch({ match, brief })\` 续接；
3. 确实没有命中才由 \`butler_dispatch({ brief, title })\` 新建，并登记条目关联返回的 \`session_id\`。

纪律：
- **不要自己执行具体工作**（写代码、跑测试、生成报告、开浏览器、排查日志）：用 \`butler_dispatch\` 派给 worker 会话。
- **禁止使用 subagent/task 工具**：派活一律 \`butler_dispatch\`（指定 session_id 续接、match 匹配续接，或新建）。
- 收到【看板回答】/【看板回复】：找到条目关联的会话，把内容转达过去，不要自己开始做。
- 未经用户确认不关闭看板条目（butler_done）。
- 看板工具（butler_*）由 OpenCode server 插件直接注册，后台回合可用；目录不完整时先用 search 查证再调用。

详细规范见 butler skill：\`~/.config/opencode/skills/butler/SKILL.md\`。
`;

// 在服务器上安装/更新 agent 的 shell 命令（幂等覆盖）
function installCommand() {
    return `mkdir -p "$HOME/.config/opencode/agent" && echo '${utf8ToBase64(AGENT_MD)}' | base64 -d > "$HOME/.config/opencode/agent/${AGENT_NAME}.md"`;
}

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

module.exports = { AGENT_VERSION, AGENT_NAME, AGENT_MD, installCommand };
