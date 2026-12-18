# 侧聊（Byplay · dsh-byplay）

> 英文名 **Byplay**：戏剧里主线之外同时进行的副线表演，正对应主会话进行时在右侧栏并行开启的临时会话。中文名「侧聊」，包名 `dsh-byplay`，模型工具名 `byplay`。

为 DSH 桌面端 / Web 端提供**可靠的右侧栏临时侧聊**，以及给智能体使用的**普通会话编排工具** `byplay`。

## 目录

本仓库是自研插件 `dsh-byplay` 的唯一项目根目录，可整体作为后续 DSH 工作区：

- 根目录：可安装的插件包本体（`package.json`、`index.js`、`client.js`、`cordis.patch.yml`、`locale/`、`icon.svg`）。
- `test/`：Node 回归测试。
- 本地私密调研资料（ASAR 检查脚本、输出日志、本机参考文档）统一放在 `_private/`，已被 `.gitignore` 忽略，不随仓库发布。

## 右侧栏会话

- **右栏即完整会话**：侧栏资源用 `sessions.retain(id, { facets: { conversation: true }, signal })` 保留 Conversation 子要素。继承的历史、工具调用、流式回复和后续轮次都在右栏实时显示，不再依赖主栏先打开同一个 Session。
- **任意已完成轮分叉**：主会话每轮下方点击 **“侧栏分支”**，从该轮分叉。
- **随时开启侧栏会话（三个入口，主会话生成中也可见）**：
  - 会话标题栏的 **“侧栏会话”** 按钮——主会话工作/流式生成时也能点，直接在右栏开一个侧栏会话并行干活或咨询；
  - 右侧栏侧栏会话顶部的 **“新建侧栏会话”** 按钮——已经在一个侧栏会话里时可再开一个；
  - 右侧栏引导页的 **“侧聊 · 侧栏分支”** 卡片——点击后自动关闭引导 tab，把位置让给新分支。
  入口都从当前主会话的**最新已完成轮**分叉；如果主会话正处在第一轮、还没有已完成轮次，则用最新已知事件 seq 作为显式边界 fork（DSH 会为未完成轮次合成 fork closers）。
- **不干扰主线**：分支用原生 `origin: 'side'` + `parentSession` 创建，不切换当前主会话，也不占用左侧普通会话列表。
- **重新打开**：当前浏览器记录最近分支，引导页可一键重开；不会因列表刷新重复打开已关闭的标签。
- **继承来源会话当前配置**：分叉时快照来源会话此刻生效的 **Agent 预设、模型与推理强度、权限预设**，在发送任何消息前写入空白子会话。历史只复制到分叉点（最新已完成轮或指定轮次），配置取分叉时的当前值，不受分支点早晚影响；标题为分支新标题。分叉后再修改来源会话不会影响已创建的分支。
- **智能体显式回传结果**：侧栏会话的智能体在用户要求“完成后告诉主会话 / 把结果发回主线”或任务明确要求回报时，完成实质工作后调用 `byplay({ action: 'reply_to_parent', prompt: '结果或报告' })`，Host 会投递到该侧栏会话的父主会话，不需要模型知道主会话 id。
  - 仅允许 `origin: 'side'` 且存在 `parentSession` 的会话调用；主会话收到带侧栏发送者归属的 `agent-message` / `relay` 消息，由主会话智能体在运行中或空闲时消费。
  - **显式、单向、一次报告**：不会在轮次结束时自动触发，也不会在发送后再唤醒侧栏会话；它只是向父会话入收件箱，不请求父会话自动回聊，从机制上避免自动乒乓循环。
  - 建议侧栏智能体只在有最终结果时调用一次，不用于寒暄或确认收到；主会话智能体若收到侧栏报告，也不要自动反复回传。
- **不重复造权限**：不再注册任何只读工具 guard。分支的权限仍由 DSH 的 permission preset、approval 与 sandbox 统一控制；主会话的默认设置和拒绝原因都不被插件覆盖。

### 临时会话、转正与物理删除

- **侧栏会话默认是临时的**：`origin: 'side'` 的会话仍是原生持久化 fork（DSH 的 JSONL 日志）。每次 Host 进程代启动时，插件会把上一代遗留、尚未转正的 side 会话**自动归档**（软清理）：重启后左侧列表、搜索、最近分支里都看不到，被 localStorage 恢复的右栏标签也会自动关闭。数据仍留在 DSH 归档列表里可找回，不会被偷偷删除。
- **转正**：右侧栏标签顶部有一条“临时会话”工具条，点 **“转为普通会话”** 后，插件用原生 `sessionController.fork`（不传 `origin`）生成一个**新的普通会话**进入左侧列表，然后归档旧 side 会话并切到新会话。`SessionHeader.origin` 不可改，所以转正一定会产生新的 session id；fork 只复制到“最新已完成轮次”的边界，运行中的轮次不会带过去（运行中按钮禁用）。新普通会话继承该侧聊当前的 Agent 预设、模型与推理强度、权限预设。`byplay` 也有对应的 `promote` action。
- **物理删除**：用户可在左侧会话行的 `…` 菜单选 **“永久删除会话”**（行内二次确认），或点击右侧栏“临时会话”工具条的 **“永久删除”**。Host 会删除会话日志目录、投影缓存文件 `storages/session_projcache/sessions/<id>.json`、Workspace 成员关系、归档/置顶记录，并发出 `api-session/removed` 让界面刷新。`byplay` 的 `delete` action 需要 `confirm: true`。
  - DSH 当前**没有**会话删除/保留的 API，这是插件自带的 out-of-band 清理；只处理本插件了解的 DSH 日志、投影缓存和 Workspace 注册表，不处理第三方插件自己的数据（例如 rewind 快照、共享附件）。
  - **已加载在当前 Host 进程中的会话**：插件在创建或恢复 Agent 时保留了 DSH 返回的 `AgentHandle`；删除时先调用 `handle.dispose()` 释放活动 Agent（停止循环、从 Store 摘除、关闭写句柄），随后**当场**完成物理删除。若 Agent 已不存在、但 Session 对象仍挂在 `ctx.sessions` 中，插件会在 Session 进入 Store 时保留 `sessions.enter()` 返回的公开卸载 disposer，用它把该 Session 从 Store 摘除，再当场完成物理删除。若 Agent 仍在创建途中（`agents.create/resume/createFromData` 尚未返回），删除会被拒绝，等待 Agent 加载完成后再重试。只有加载早于本插件代、因而没有捕获到释放能力的 Agent/Session（例如插件在 DSH 运行中安装或热重载之前就已加载的会话）才回退：立即归档隐藏并写入 `DSH_HOME/storages/dsh-byplay.json`，下次启动 DSH 时完成物理删除；返回的 `pending_reason` 会标明原因（`agent-handle-not-captured`、`session-detach-not-captured`、`release-incomplete` 或 `session-still-live`）。未加载的冷会话一直当场删除。
  - 运行中的会话拒绝删除（先停止本轮）；subagent 会话拒绝删除（由父会话管理）；不能删除正在查看的主会话（先切换到其他会话）；`byplay` 不能删除调用者自己。

## 智能体会话工具：`byplay`

Host 半边注册一个模型可见工具 `byplay`，只操作**普通用户可见会话**；不替代、不修改官方的 subagent / workflow / agent-team 设计，subagent 调用会被拒绝并提示继续使用官方工具。

| `action` | 用途 | 关键参数与返回 |
|---|---|---|
| `create` | 让智能体创建新的**普通独立 Session**；加入调用者所在 Workspace，出现在左侧列表；可选初始任务与标题。新会话不继承调用者的 Agent 预设或权限预设：这两项由用户选择后通过参数显式传入，未传时使用部署默认值；只自动继承调用者当前生效的模型与推理强度（仅写入新会话，不改全局默认模型） | `title?`、`prompt?`、`agent_preset?`、`permission_preset?` → `session_id`、`listed_in_sidebar: true`、`agent_preset?`、`model_inherited`、`model_selection?`、`permission_preset?`、`model_warning?` |
| `list_presets` | 只读查询可供新会话选择的 Agent 预设（`id`、`name?`、`description?`、`is_default`）和权限预设（`value`、`name`、`description?`、`is_default`）。工具说明要求智能体在 `create` 前用 `ask_user_question` 让用户选择这两项 | 无必填参数 |
| `fork` | 让智能体创建当前（或指定）会话的分支并派任务。默认 `sidebar: true`：`origin:'side'`，当来源会话正在主栏显示时，新分支自动以右侧栏标签打开；`sidebar: false`：普通 fork，进入左侧列表。子会话快照来源会话当前生效的 Agent 预设、模型/推理强度、权限预设 | `session_id?`、`at_seq?`、`sidebar?`、`title?`、`prompt?` → 子 `session_id`、`parent_session_id`、`origin`、`listed_in_sidebar`、`agent_preset?`、`model_inherited?`、`model_selection?`、`permission_preset?`、`permission_inherited?`、`settings_warnings?` |
| `send` | 向已有普通会话投递一条有发送者归属的消息（`agent-message` / `relay`），目标运行中则在输入边界收到，空闲则启动新一轮 | `session_id`、`prompt` → `message_accepted: true`、`message_id`。回执仅表示入收件箱，不代表执行完成或回复 |
| `reply_to_parent` | **侧栏会话专用**：显式把最终结果或报告发回该侧栏会话的父主会话，目标由 `header.parentSession` 自动确定，不需要 `session_id`。仅允许 `origin: 'side'` 且有父会话的调用者；永远不自动触发，单向投递且不会唤醒侧栏自身。普通会话/无父会话调用会被拒绝 | `prompt` → `parent_session_id`、`message_accepted: true`、`message_id`、`task_baseline_seq`。回执仅表示已进入父会话收件箱，不代表父会话已回复 |
| `list` | 发现未归档的普通会话（可选排除侧栏分支） | `limit?`（默认 20，最大 50）、`include_side?`（默认 true） |
| `status` | 查看一个或多个目标会话：是否运行、是否归档、来源、最近助手回答（最多 4000 字符，超出标 `truncated`），以及工具派发任务的完成状态 | `session_ids?` / `session_id?` |
| `wait` | 等待本工具派发的任务完成，或超时返回状态。完成判定基于派发前序列水位之后是否提交 `turn/end`，避免刚入队时误判完成 | `session_ids`（最多 12 个）、`timeout_ms?`（默认 60000，最大 300000；0 只检查一次） |
| `promote` | 把一个临时 side 会话转为新的普通会话：原生 fork（不带 origin）进左侧列表并归档旧 side；运行中拒绝；新会话继承该侧聊当前的 Agent 预设、模型/推理强度和权限预设 | `session_id` → `session_id`（新普通会话）、`promoted_from`、`origin: 'ordinary'`、`listed_in_sidebar: true`、`side_archived`，以及继承的设置与 `settings_warnings?` |
| `delete` | **物理删除**一个会话（日志、投影缓存、Workspace 成员、归档/置顶记录）；必须显式 `confirm: true`；已加载且捕获到释放能力（Agent 的 `AgentHandle`，或 Agent 已不存在时的 Session Store 卸载 disposer）的会话先释放再立即删除；加载早于本插件代、未捕获释放能力时回退为待删（归档并在下次 DSH 启动时完成删除）；Agent 创建中则拒绝并提示稍后重试 | `session_id`、`confirm: true` → `deleted`（或回退时 `pending: true, archived, pending_reason`） |

### 并行编排

工具声明为并发安全：模型可在同一响应里同时调用多个 `create` / `fork` / `send`，再调用一次 `wait` 等待多个会话。`list` 和 `status` 也可用于发现与汇总其他会话；每个任务的最终回答由 `last_assistant_text` 返回。`wait` 超时返回 `timed_out: true` 而不是报错，模型可决定继续等待或改做其他工作。

创建新会话的推荐交互：用户未明确指定预设时，智能体先调用 `byplay({ action: 'list_presets' })`，再用 `ask_user_question` 把可选的 Agent 预设与权限预设（名称、说明、默认项）交给用户选择，最后把用户的选择作为 `agent_preset` / `permission_preset` 传给 `create`。如果用户不指定或没有可选项，才省略对应参数并使用部署默认值。侧栏会话需要回报主线时，在得到最终结果后调用一次 `reply_to_parent`，而不是让主线反复轮询或在每轮自动回传。

### 权限与安全边界

- **创建会话不继承预设**：`create` 不再把调用者的 Agent 预设或权限预设复制到新会话；两项都由用户通过智能体询问后显式选择，未指定时使用部署默认值。显式传入的权限预设会在创建前校验，名称为空或不可用时直接拒绝，不会创建一个权限不符的会话；显式传入的 Agent 预设交给 DSH 原生解析，未知预设由原生创建调用拒绝。所有沙箱与审批规则仍由 DSH 的 `permissionPresets` / approval / sandbox 执行，插件不自行批准、不绕过沙箱、不降低审批策略。
- **模型继承**：`create` 读取调用者 Agent 当前生效的 `provider / model / reasoningEffort` 并写入新会话自己的 `model/selection`，不修改部署默认模型；新会话之后可独立切换模型。读取不到调用者模型时保留原生默认并返回 `model_inherited: false`；写入失败时 `model_inherited: false` 且结果带 `model_warning`。
- **侧栏分支继承全部会话配置**：插件的右栏分叉与转正会在分支创建后、首条消息派发前，通过 DSH 原生服务把来源会话当前的 Agent 预设、模型/推理强度、权限预设同步到空白子会话，并在工具结果中报告实际继承的值。若来源权限是 `custom` 或某项写入失败，不会丢弃已创建的分支，而是在 `settings_warnings` 中说明；客户端分支会在控制台记录同步警告。
- **只操作普通会话**：`resolveAgent` 的结果若属于 subagent 路由会明确报错；归档会话拒收任务；不能给自己发 agent task。`delete` 拒绝 subagent 与运行中的会话；`promote` 只接受非归档、非运行中的 `origin: 'side'` 会话。
- **回传边界**：`reply_to_parent` 只读取调用者自身的 `origin: 'side'` 与 `parentSession`，调用者必须是侧栏会话；普通会话、subagent、无父会话的侧栏调用都会在投递前拒绝。父会话归档、缺失或不可用时沿用 `dispatchTask` 的检查失败。它不注册任何 `turn/end` 自动监听，也不修改侧栏的调度状态，因此不会产生自动递归消息。
- **失败透明**：不存在的会话 id 会被拒绝；`create`/`fork` 已创建成功但派发失败时，错误会包含已创建会话 id，提示用 `send` 重试，不静默丢任务；`promote` 已创建普通会话但归档旧 side 失败时，结果带 `warning` 并仍返回新会话 id。
- **不持久化编排队列**：完成跟踪的序列水位保存在当前 Host 进程内；Host 重启后仍可从日志里的 relay 消息与 `turn/end` 推断，`tasks` 映射仅作精确基线优化。插件本身不额外写会话日志或私有事件类型（唯一的插件私有持久化是待删 id 列表）。

## 安装与兼容性

- 从 npm 安装：在 DSH 侧栏打开 **插件 → 添加插件**，输入 `dsh-byplay`（或指定版本 `dsh-byplay@0.6.0`）并确认来源；也可以执行 `dsh plugin --profile <profile> add dsh-byplay`，或由智能体调用 `plugin_manager` 的 `install_bundle`，`target` 填 `dsh-byplay@0.6.0`。
- 在「发现」页浏览安装：打开 **插件 → 实验性插件 → 自定义插件索引**，在 **发现 → 添加索引源** 中填入 `https://cdn.jsdelivr.net/gh/fengyang86/dsh-byplay@main/index.json`（或 Git 索引源 `git+https://github.com/fengyang86/dsh-byplay.git`），然后搜索 **侧聊 / Byplay / `dsh-byplay`**。
- 需要 DSH `^0.3.0-rc.2`；已在桌面端 `0.3.0-rc.2` 实际验证。
- Host 半边无三方运行时依赖（仅 Node 内置模块），Client 半边使用受支持的 `dsh.client` 模块与公共 Slot/Factory/Controller/Resources API；删除用的浏览器通道走 DSH 已认证的 `connection.fetch.register`。
- 本地目录通过 `plugin_manager install_bundle` 安装后是链接，修改源码后调用 `plugin_manager set_plugin`（精确 entry id）触发重载。
- 回归测试：`node --test test/*.test.mjs`（覆盖注册、右栏资源 `conversation` facet、`list_presets`、创建时只继承模型与显式预设、侧栏 fork/转正的当前配置快照、消息投递与拒绝路径、`reply_to_parent` 的单向归属投递与普通会话/无父会话拒绝、promote、启动时软清理、物理删除（冷会话立即删 / 已捕获 handle 的 Agent 立即删 / Agent 已不存在但 Session 仍加载时经 Store disposer 立即删 / Agent 创建中拒绝 / 未捕获释放能力时回退待重启删））。
