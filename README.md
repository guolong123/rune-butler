# Butler 管家 · Rune 桌面插件

跨会话待验收工作台：项目分组看板、任务状态流转、会话健康扫描、附件管理与 agent 协作。

- 当前版本：**v0.28.0**（内置 skill 3.15.0 / agent 1.4.0；含 OpenCode server 插件）
- 仓库：https://github.com/guolong123/rune-butler

## 功能

**待验收工作台**（会话侧栏「管家」面板）
- 按项目分组（默认），可切换按状态 / 按会话分组
- 卡片式待办：状态徽标、标题、详情摘要、项目、来源会话、附件/链接/回复数、更新时间
- 五态状态流转：计划 → 进行中 → 待确认 → 阻塞 / 已完成
- 仪表盘：KPI（待验收/进行中/待确认/需关注）、完成进度、状态分布、近 7 日完成

**详情弹窗**
- Markdown 全文渲染，长内容可滚动
- 任务时间线：每次状态/标题/详情/表单/项目/附件变化都保留旧值与新值（按时间倒序）
- 表单交互：单选 / 多选 / 文本，已回答后锁定，可「重新回答」
- 附件：本地导入、打开、定位、删除
- 直接回复管家（发送到管家会话）

**附件**
- 用户侧：原生文件选择器导入（支持多选），存插件数据目录
- agent 侧：可通过 server 插件工具上传（base64 内容或从 URL / 服务器路径拉取）、读取文本附件
- 清理：条目删除即清理；已完成条目保留 30 天后自动清理；全局上限 500MB（只回收已完成条目的）

**会话协作**
- 会话动态扫描：运行中的会话、近 7 天被中断/失败的会话，可一键跳转或忽略
- 早间巡检：每天 9:00 整理近 7 天会话，结果并入看板（`~/.butler/digest.json`）
- worker 回报：worker 会话结束时把【worker 回报】发给管家（附最近用户输入与最后回复）
- 用户消息通知：用户向任意会话发消息时通知管家判定是否登记看板
- 管家豁免：豁免的会话不再向管家转发消息与回报
- 子会话（subagent）的消息与回报始终不转发

**管家基础设施**
- 管家 agent（`butler`）与 skill 自动同步到服务器，随插件版本更新
- 设为管家时自动切换会话 agent（若服务器上存在 `butler` agent）
- 「模型」设置：派活默认模型，同步到服务器 `~/.butler/config.json`

## MCP 工具（agent 使用）

| 工具 | 签名 |
|---|---|
| `butler_list` | `{ status?: "open"\|"done"\|"all", state?, priority? }` |
| `butler_add` | `{ title, status?, project?, priority?, detail?, links?, attachments?, form?, session_id?, server? }` |
| `butler_update` | `{ id, title?, status?, project?, priority?, detail?, links?, attachments?, form?, session_id?, server? }` |
| `butler_done` | `{ id }` |
| `butler_remove` | `{ id }` |
| `butler_attachment` | `{ id, name }` — 读取本地附件文本内容（≤256KB） |
| `butler_dispatch` | `{ title, brief, session_id?, match?, directory?, model?, agent?, server?, no_reuse? }` — 派活：续接/匹配/新建（不依赖 CLI） |
| `butler_jobs` | `{ status? }` — 派活记录与状态 |
| `butler_send` | `{ session_id, text, server? }` — 向会话转达消息 |
| `butler_stop` | `{ session_id, server? }` — 中断会话 |
| `butler_sessions` | `{ query?, directory?, limit? }` — 按关键词/目录检索历史会话（派活前必查） |
| `butler_scan` | `{}` |
| `butler_digest` | `{}` |

`attachments` 每项：`{ name, path?, url?, size?, mime?, data?, fetch? }`。`data` 为 base64 内容（上传到用户机器）；`fetch: true` 时从 `url` 或服务器 `path` 拉取。

## 安装

1. 下载 `rune-butler.zip`（http://192.168.10.78:8765/rune-butler.zip），解压得到 `butler/` 文件夹
2. 复制到 Rune 插件目录：
   - Linux：`~/.local/share/rune-opencode/plugins/butler/`
   - macOS：`~/Library/Application Support/rune-opencode/plugins/butler/`
   - Windows：`%APPDATA%\rune-opencode\plugins\butler\`
3. 重启 Rune，或在 Settings → Extensions → Plugins 里点 Reload
4. 首次运行会询问「Enable plugin "butler"?」，允许即可
5. 验证：会话里输入 `/butler` 打开工作台

## 配套

- **管家会话**：输入 `/butler-me` 或点面板「设为管家」，worker 回报会发到这里
- **butler CLI**（服务器侧派活）：`~/.butler/bin/butler`
  ```bash
  butler sessions --query "<关键词>" [--dir <目录>]   # 查历史会话
butler spawn --match "<关键词>" --type <类型> --title "<标题>" --brief <简报文件> [--dir <目录>] [--session <ses_id>] [--model provider/model]
  butler ps / butler wait <job> / butler stop <job> / butler done <job> --result "…"
  ```
  未传 `--model` 时使用看板「模型」设置里的默认模型；续接已有会话继承原会话模型。

## 数据与存储

- 看板数据：Rune 本地 Store（不跨机器同步）
- 附件文件：插件数据目录 `attachments/<条目 id>/`
- 管家配置：服务器 `~/.butler/config.json`（模型）、`~/.butler/jobs.json`（派活登记）

## 开发

- 零构建：改完文件保存即热重载（dev 构建或 `--plugin-hot` 启动）
- 修改 `plugin.toml` 的 `version` 后需要重新加载
- 打包：将插件目录压缩为 zip 后放到文件服务器


## Server 插件安装（v0.28.0 起）

看板数据与 `butler_*` 工具由 OpenCode server 插件承载，需两部分一起安装：

1. 在仓库运行 `./server/build.sh` 生成 `server/dist/`，再把该目录内容放到 OpenCode 服务器的 `~/.config/opencode/plugins/rune-butler/`（也可直接解压 `rune-butler-server.zip`）。插件热加载，无需重启；`/api/plugin` 中 `rune-butler` 为 active、49375 端口监听即就绪。
2. 在 Rune 桌面端重装 `rune-butler.zip`（v0.28.0）。首次加载会自动把原 Rune Store 的条目合并迁移到 server `ctx.storage`（按 id 去重，不丢数据），之后每 1.5 秒同步一次。
3. 工具名不变（`butler_list / butler_add / ...`），但由 server 直接注册，后台回合可用，不再报 `This session isn't open in OpenCode (Rune)`。


**多 server（管家在 Mac、看板权威在 78）**：在管家所在 server 的用户目录写 `~/.butler/server-bridge.json`：

```json
{ "url": "http://192.168.10.78:49375", "token": "rune-butler-local-v1" }
```

然后同样部署 server 插件。该机所有 `butler_*` 工具与 49375 桥接都会代理到 78 的权威数据，不会分裂；78 本机不要写这个配置。

桥接仅监听 `0.0.0.0:49375` 并校验 `x-butler-token`，请仅在受信任网络使用。

**回退**：安装 `http://192.168.10.78:8765/rune-butler-v0.27.0.zip`（或 git tag `v0.27.0`）并停用 `~/.config/opencode/plugins/rune-butler/` 即可回到 Rune Store 方案。

## 更新日志

- **v0.28.4**：回声指纹双端登记 + 查询代理，修复 Mac 侧 49375 查不到 78 侧 `butler_send` 指纹导致的回声
- **v0.28.3**：回声抑制——管家/插件主动经 `butler_send` / `butler_dispatch` / `postPrompt` 发出的消息在 49375 登记指纹，监听普通会话时比对并跳过，避免自触发【用户消息】重复判定
- **v0.28.2**：server 插件增加 49375 会话代理端点，远端转发模式下 `butler_send / dispatch / sessions / stop / scan` 也操作权威 server 的会话，修复 `Session not found`
- **v0.28.1**：server 插件支持 `~/.butler/server-bridge.json` 远端权威转发，多台 OpenCode server（如 Mac 本机与 78）上的管家会话共用同一份看板工具与数据
- **v0.28.0（server 迁移版）**：`butler_*` 工具与看板数据迁到 OpenCode server 插件（`ctx.tool.transform` + `ctx.storage`），后台回合不再经过 Rune 客户端 MCP 闸门，管家标签无需保持前台；Rune 面板通过 49375 桥接同步并自动迁移本地数据；skill 3.15.0 / agent 1.4.0；保留 v0.27.8 备份包用于回退
- **v0.27.8**：「已清空」区里的分组头现在可点击展开/收起，展开后显示该分组最近 5 条已完成卡片
- **v0.27.7**：统一各分组头样式——固定 accent 色条、始终显示「N 待验收」「N 完成」两枚同款浅底计数 chip，不再随状态/计数变化配色与数量
- **v0.27.6**：移除分组内冗余的「N 已完成 / 展开」行；「已完成」分组由分组头直接展开最近 5 条完成卡片，收起也由分组头控制
- **v0.27.5**：待验收清单总标题与各分组标题支持点击展开/收起（带 ▾/▸ 指示，不影响分组内「豁免/打开」按钮）
- **v0.27.4**：待办卡片主按钮文案由「确认通过」改为「完成」，与实际行为（标记完成并移入最近完成）一致
- **v0.27.3**：状态分布卡改用弹性行间距，把标题 / 进度条 / 图例三行均匀撑开，消除底部空块
- **v0.27.2**：状态分布卡空白微调——三张汇总卡标题行与进度条尺度统一、卡内间距 8→10、状态图例改浅底 chip 并拉大间距以自然填满卡片高度
- **v0.27.1**：右栏细节微调——宽度 300→320、三张卡片标题与内边距统一（pad 14 / gap 8 / 标题行 26）、告警行与报告/完成行高统一到 30~34、报告标题与扫描时间字号上调
- **v0.27.0**：按原型放开留白——全局间距/内边距约放大 1.5 倍、字号上调、待办详情最多 2 行折行显示、右栏宽度收敛到 300pt，整体不再拥挤
- **v0.26.1**：修复 v0.26.0 进度卡 `align: "baseline"` 不被 Rune 宿主支持导致的面板渲染崩溃，并统一颜色 token 为 `text-base`
- **v0.26.0**：按 Deepseek 原型重做视觉——surface-1 卡片层次、左侧 4pt 状态色条与浅底 pill、KPI 符号徽章、统计/进度/周报卡片原型化、清单状态统计 chips、会话动态告警行浅底高亮、报告日/周方块、卡片内「确认通过/详情」快捷按钮
- **v0.25.0**：界面排版优化——待办卡片状态与标题同行（4 行压缩到 2~3 行）、统一圆角与间距、分组头加浅底层次、新增框加宽对齐整行
- **v0.24.5**：右栏展示条数调大——报告卡片 2→5 期、最近完成 4→10 条
- **v0.24.4**：根治 `This session isn't open in OpenCode (Rune)`——sendToButler 不再回退到未打开会话；定时 automation 每次轻量核对并纠正指向，无打开管家时删除同名任务避免唤醒已关闭会话
- **v0.24.3**：巡检/周报 automation 固定指向在 Rune 中打开的管家会话，不再随路由会话漂移与每次切换重复注册弹窗
- **v0.24.2**：管家通知只投递给在 Rune 中打开的会话（activeButler）、回声抑制（响应插件通知的看板维护不再回报）、回报模板改用 MCP 工具并提示豁免、修正 agent frontmatter 旧表述；skill 3.14.0 / agent 1.3.0
- **v0.24.1**：修复本机直写时 `$HOME` 字面量未展开导致 `mkdir: $HOME: Read-only file system` 的 bug；错误诊断补上实际 HOME
- **v0.24.0**：本机节点改用 Process 能力直接写 Mac 本地 skill/agent 文件（绕开 server 端 shell automation 权限阻塞），远程节点仍走 automation；幂等比对+文件丢失自动补写
- **v0.23.2**：修复 skill/agent 同步静默失效——去掉全局布尔锁（改并发 in-flight 去重）、加超时与错误可见（butler-sync-errors）、GET 失败仍尝试注册、按 server 候选地址回退重试
- **v0.23.1**：修复 skill/agent 同步只写第一个 server 的 bug——版本守卫改为按 server 记录（{serverKey: version}）、幂等补同步、新增「重新同步 skill/agent 到当前节点」命令（忽略版本守卫）
- **v0.23.0**：MCP 内建派活工具（不依赖节点 CLI）——`butler_dispatch`（续接/匹配/新建）、`butler_jobs`、`butler_send`、`butler_stop`；派活记录改存插件 Store（butler-jobs），回报监听同步识别；skill 3.13.0、agent 1.2.0
- **v0.22.1**：修复 `butler_sessions` 未 await 异步 `listSessions` 导致的 TypeError
- **v0.22.0**：会话索引与续接——新增 MCP `butler_sessions`；CLI `butler sessions` 与 `butler spawn --match`（按关键词/目录匹配已有会话并续接，避免重复新建）；skill 3.12.0 与 butler agent 1.1.0 写死「派活前先查历史会话」
- **v0.21.0**：修复 automation 跨 server 错位（绑定会话不属于执行 server 时 server 会新建会话）——注册前校验会话同 server，并清理其它 server 上的同名巡检/周报任务
- **v0.20.6**：「其它内容」与附件路径输入框改为原生单行，滚动区去掉子 Memo（输入框全部处于非 memo 区域）
- **v0.20.5**：详情弹窗重构——去掉整窗 Memo，重内容用子 Memo；回复框改为非 memo 区域的原生单行输入（全选/复制粘贴/退格正常，Enter 发送）
- **v0.20.4**：修复输入框不回显（焦点变化后才显示）——每个输入框包一层只依赖 Editor.Version 的小 Memo，输入即时回显且不重绘整个弹窗
- **v0.20.3**：回复框移到详情滚动区外并放入独立 Memo（不随看板/表单重绘重建），移除主面板新增框的重绘连接
- **v0.20.2**：修复详情弹窗「回复管家」输入框无法输入——移除编辑器 Changed 触发的整窗重绘（新版 Rune 原生渲染，重绘反而打断输入）
- **v0.20.1**：「立即生成」拆分为「+ 日报」「+ 周报」（卡片与列表弹窗均可）
- **v0.20.0**：支持日报——早间巡检任务顺便生成昨日日报（~/.butler/dailies.json），报告区合并展示日报与周报（列表/详情）
- **v0.19.1**：同名 automation 若指向别的会话则删除重建，保证每个 server 上只保留一份且发给当前管家
- **v0.19.0**：新增「周报」区域——右栏周报卡片、历史周报列表与详情弹窗；设置里可开启每周一 9:00 自动生成（automation 写 ~/.butler/weeklies.json，插件读取合并），也可一键「立即生成」
- **v0.18.2**：修复「自动核对并关闭」开关点击卡顿——核对改为延迟执行，关闭条目改为一次性写 Store（原来每条都全量重绘）；设置弹窗重绘包含开关状态
- **v0.18.1**：面板顶部「模型」按钮改名为「设置」（该弹窗含模型、自动核对、节点豁免）
- **v0.18.0**：新增按服务节点豁免（设置弹窗可开关）：豁免节点上所有会话的消息与回报都不再转发给管家；与会话级豁免叠加（任一命中即豁免）
- **v0.17.3**：修复跨节点幽灵回报——使用事件自带的 serverId 读消息、prompt 始终发回管家所在 server、会话在来源 server 上不存在时不回报；回报去重改存 Store（跨窗口/重载）
- **v0.17.2**：跨节点会话支持——回报/通知带上会话所属 server 地址，插件用对应 server 查消息；butler CLI 新增 `--server`（spawn/wait/stop 均按 job 记录的 server 调用）；skill 3.11.0
- **v0.17.1**：适配 Rune 1.20 能力门控——plugin.toml 声明 `capabilities = ["process", "network", "server-write"]`，修复升级 dev 版后插件加载失败
- **v0.17.0**：自动核对并关闭——定时核对条目关联的 PR（GitHub/Gitee API），全部已合并且无待答表单时自动标记完成（时间线可追溯、可在完成历史恢复）；设置弹窗可开关
- **v0.16.1**：表单选项末尾固定追加「其它」并允许自行输入（单选/多选；已选其它时必须补充内容才能提交）
- **v0.16.0**：工作台新增「模型」设置（header 按钮 → 选择派活默认模型，同步到服务器 `~/.butler/config.json`，butler CLI 读取为 spawn 默认模型）；skill 3.10.0
- **v0.15.6**：详情弹窗回到 x-large（Rune 弹窗只支持固定预设，无法自定义 1280×960）
- **v0.15.5**：详情弹窗改为 fullscreen（占满窗口，四周留 16pt）
- **v0.15.4**：详情与完成历史弹窗放大到 x-large（880×680），展示更多内容
- **v0.15.3**：标题必须跟工作内容同步（工具描述 + skill 3.9.0 规则：阶段变化时同时更新 title，不只改 detail）
- **v0.15.2**：面板顶部工具条新增「豁免」按钮（当前会话一键管家豁免）
- **v0.15.1**：详情弹窗「来源会话」行新增豁免按钮（会话列表右键菜单属于宿主，插件无法扩展）
- **v0.15.0**：管家豁免——消息右键菜单 / 命令 `/butler-exempt` / 会话分组头部按钮，豁免后该会话的消息与回报不再转发给管家
- **v0.14.2**：detail 只写当前状态（工具描述明确不重复旧内容，历史由时间线承载）；skill 3.8.0
- **v0.14.1**：修复新问题被误标「已回答」——form 更新时仅在同一问题且选项仍有效时保留答案；新增 `clearAnswer` 参数
- **v0.14.0**：管家 agent 随插件自动同步到服务器（`~/.config/opencode/agent/butler.md`，permission task deny），新会话可选用；命令「Butler: 重新同步管家 agent」
- **v0.13.3**：设为管家时自动把该会话的 agent 切换为 butler agent（若服务器上存在），通过 `POST /api/session/{id}/agent`
- **v0.13.2**：子会话（subagent）的消息不再转发给管家、子会话不触发 worker 回报；管家会话调用 subagent 时弹出纪律警告；skill 3.7.0 明确禁止管家用 subagent 执行任务
- **v0.13.1**：待办卡片上显示附件数量（有附件时）
- **v0.13.0**：附件支持 fetch 拉取——从 URL（`Http.FetchAsync`，临时文件服务/任意地址）或服务器路径（fs/read）下载文件到你机器，无需把内容塞进工具参数
- **v0.12.2**：「+ 添加附件」优先使用 Rune 原生文件选择器 `Workspace.PickFileAsync`（可多选），系统命令仅作回退；附件区块新增「文件夹」按钮
- **v0.12.1**：新增 MCP 工具 `butler_attachment`，agent 可读取用户本地附件内容（文本，≤256KB）；skill 3.6.0
- **v0.12.0**：agent 可通过 `attachments.data`（base64）把文件上传到用户机器，落盘为本地附件；skill 3.5.0
- **v0.11.3**：修复 macOS 导入附件失败（BSD stat 不支持 `-c`，改用 `wc -c`；去掉 BSD 工具不认的 `--`）
- **v0.11.2**：「+ 添加附件」改为弹出系统文件选择框（macOS osascript / Linux zenity、kdialog）；选择器不可用时回退手动输入路径
- **v0.11.1**：附件导入框默认收起（改为「+ 添加附件」按钮展开，带「不是回复框」说明），避免被误当成回复/备注框
- **v0.11.0**：附件支持——本地文件导入（插件数据目录）、MCP attachments 元数据、打开/定位/删除；完成条目保留 30 天后自动清理，全局上限 500MB（仅回收已完成条目）；skill 3.4.0
- **v0.10.3**：管家纪律——只协调不执行；看板回答/回复消息附带「转达给关联会话，不要自己执行」提示；skill 3.3.0
- **v0.10.2**：用户向会话发消息时也通知管家判定是否登记看板（明确标注不是发给管家的任务，去重且跳过看板内部消息）；worker 回报附带最近用户输入；skill 3.2.0
- **v0.10.1**：详情弹窗新增任务时间线（按时间倒序）——每次状态/标题/详情/表单/项目变化都记录旧值和新值，不再只保留最新内容
- **v0.10.0**：看板改版——按项目分组（默认，可切状态/会话）、卡片式待办、五态状态流转（计划/进行中/待确认/阻塞/已完成）、弱化优先级；butler 工具新增 status 与 project 字段；skill 3.0.0
- **v0.9.11**：修复表单答案从未落库的根因——`submitForm`/`renderForm` 局部变量 `state` 遮蔽外层 `state()`，提交后抛 TypeError 导致答案不保存、窗口不关闭、「重新回答」失效
- **v0.9.10**：修复文本表单无法输入——弹窗内单行 `ui.field` 输入不生效，改用与「回复管家」一致的多行输入（Mod+Enter 提交）
- **v0.9.2**：表单提交后自动关闭弹窗并防重复提交；`butler_add` 正确传递 form；skill 2.1.0 明确 worker 回报中的待决策问题必须登记
- **v0.9.1**：修复弹窗内输入框文字延迟显示（编辑器 Changed 信号接入重绘）
- **v0.9.0**：看板内交互——详情用 Markdown 渲染完整内容；支持单选/多选/文本表单直接回答（提交后自动发给管家）；底部可直接回复管家（发送到管家会话）；待办新增 form 字段
- **v0.8.1**：设置管家更方便——`/butler-me` 斜杠命令 + 面板头部「设为管家」按钮
- **v0.8.0**：worker 回报模式——执行结束把【worker 回报】发给管家会话，由管家统一决定登记/通知/忽略；新增「将当前会话设为管家」命令；skill 2.0.0 定义管家/worker 分工与简报模板
- **v0.7.2**：会话动态加说明行（显示运行中/近 7 天中断失败的会话）；最近完成显示「4/总数」
- **v0.7.1**：详情弹窗的产出物链接改为直观展示——accent 色链接名 + 完整 URL + ↗，整行可点击直接打开
- **v0.7.0**：待办可关联产出物（PR、文档、任意 URL）——`butler_add`/`butler_update` 新增 `links` 参数，列表显示链接数，详情弹窗可逐个打开；巡检 digest 也支持 links
- **v0.6.6**：忽略点击后立即从会话动态与「需关注」计数移除，不再等下一次重扫
- **v0.6.5**：会话动态「需关注」支持忽略——点击忽略后不再提示，该会话有新活动时自动重新出现
- **v0.6.4**：详情弹窗排版优化——detail 卡片内容自适应高度、外层滚动、补充创建/更新时间，来源会话行放入滚动区
- **v0.6.3**：用户可见文案 待办 → 待验收；面向 agent 的 skill/工具描述改为「用户的清单，你只是维护者」视角（skill 1.5.0）
- **v0.6.2**：明确「待办是用户的事」——agent 自己完成工作不得关闭待办；只要仍有用户动作（PR 待合并、结论待确认、方案待决定）就保持未完成并更新 detail（skill 1.4.0 + 工具描述同步）
- **v0.6.1**：新增 `butler_digest` 诊断工具；面板聚焦时强制读取巡检结果，读取节流降为 60 秒
- **v0.6.0**：早间巡检 + 完成历史——插件自动注册 `butler-morning-digest` automation（每天 9:00 整理近 7 天会话并写 `~/.butler/digest.json`），读取后并入看板；完成区「历史」按钮按日期分组查看全部已完成待办
- **v0.5.15**：详情弹窗的标题与 detail 显式开启 `wrap`，长文本自动换行
- **v0.5.14**：待办详情改为对话框弹出（点击待办行）——完整标题、多行 detail（可滚动）、来源会话跳转、完成/恢复、删除、关闭
- **v0.5.13**：待办行可点击展开详情——标题区域点击切换 ▸/▾，展开后显示完整标题与 detail（多行）
- **v0.5.12**：`butler_update` 也支持自动关联——原待办没有关联会话时，默认关联到调用方会话（显式 session_id 优先）
- **v0.5.11**：`butler_add` 默认把新待办关联到发起调用的会话（session_id 可显式覆盖），不再产生「未关联会话」
- **v0.5.10**：明确看板是「用户的待办清单」而非 agent 内部 todo（文案/工具描述/skill 1.3.0 同步）；提醒默认必须登记，只有无新结论的确认/寒暄才允许跳过
- **v0.5.9**：执行结束提醒改为注入给 agent（向会话发送提醒消息让它补登记待办），不再弹 toast 给用户；10 分钟冷却 + 防循环
- **v0.5.8**：执行结束提醒不再要求「写操作」——只要本次执行用过工具（含只读调查）且没调用 `butler_*` 写工具就提醒；skill 1.2.0：调查类结论也要登记待确认
- **v0.5.7**：执行结束检查 hook——订阅 `session.execution.*` / `session.tool.input.*` 事件，一次执行有工具调用但没有调用 `butler_*` 写工具时弹出提醒（仅对 Rune 中打开的会话）；命令可关闭提醒
- **v0.5.6**：会话组内已完成条目默认收起（组内「N 已完成」可展开），只显示未完成待办
- **v0.5.5**：会话分组下「已清空的会话」（无未完成待办）默认收起，底部可展开/收起
- **v0.5.4**：会话动态的时间改用真实活动时间（idle/busy），不再被重命名等元数据变更刷新的 updated 误导
- **v0.5.3**：待办按更新时间倒序；扫描时间显示绝对时刻；面板可见时每分钟心跳刷新（数据过期自动重扫、相对时间自动更新），切换会话时 TTL 外补扫
- **v0.5.2**：修复已完成待办行渲染崩溃（`weight: "normal"` 不是合法值，改为 `regular`）
- **v0.5.1**：待办生命周期——新增 `butler_remove` 工具、完成区「清除全部」与单条删除按钮；skill 1.1.0：完成工作后自动登记「待确认」待办，用户确认后自动清除，过期 done 条目主动清理
- **v0.5.0**：待办与会话分离展示——待办清单支持「按会话分组」视图（默认）：同一会话下的多条待办归为一组，组头显示会话标题、仓库、条数与跳转按钮；可切换回「按优先级分组」
- **v0.4.0**：工作台统计升级——KPI 卡片、完成进度卡、优先级分布卡、近 7 日完成柱状图；宽面板下三张分析卡并排
- **v0.3.0**：安装时自动注册 butler skill（经一次性 automation 写入服务器的 skills 目录，带版本守卫与旧任务清理；命令可手动重同步）
- **v0.2.6**：全局跟随——面板 tab 按会话存储，开启「跟随」后通过 `Sessions.RoutedChanged` 在路由到的会话里自动打开管家；面板头部与命令均可切换
- **v0.2.5**：修复跳转错服务器——按 session id 在会话缓存反查 serverId，优先于标签页推断；`butler_add`/`butler_update` 关联会话时自动解析 server
- **v0.2.4**：待办行整体可点击跳转关联会话；`butler_update` 支持 session_id 关联来源会话；openSession 加 server 回退与失败提示
- **v0.2.3**：修复 `butler_scan` 崩溃（scan 分支误置于 findTodo 之后）
- **v0.2.2**：运行中判定改用 `time.busy > time.idle`（实测验证），Rune 缓存仅作补充信号
- **v0.2.1**：修复「运行中」恒为 0 的 bug——API 的 outcome 是上一轮结果，运行中会话改由 Rune 本地会话缓存判定；统计卡片顶部加语义色条
- **v0.2.0**：仪表盘化重设计——顶部统计卡片、宽屏双栏布局、优先级色条、卡片式分区、完成区独立卡片；扫描降噪与各列表限流
- **v0.1.0**：首版——待办清单、会话扫描、MCP 工具
