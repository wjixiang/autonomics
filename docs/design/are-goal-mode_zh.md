# ARE Goal Mode 的第一条执行路径

P0.1 至 P0.3 已接入 Gateway 的认证 API 和 OpenAPI。工作台的「任务中心」已接入目标、任务与收件箱。周期性自动化和自动路由仍待实现。

第一期要验证一件事。用户指定目标和验收条件，启动一次工作，关闭界面，重启 Gateway，仍能看到上次执行的证据、需要核对的问题和下一步。用户可以在同一个 Task 下指定另一个获准使用的 Harness 继续，前一次尝试仍可追溯。

## 从工作台操作

![任务中心的目标验收和关联任务（示例数据）](task-center-goals.png)

从活动栏、命令面板或移动端的更多菜单打开「任务中心」。页面可见时每 5 秒刷新一次，写入后立即刷新。关闭界面不影响 Gateway 调度。

1. 打开已绑定工作区的项目，在「目标」里新建目标，每行填写一项验收条件。每个目标只属于一个项目。
2. 在目标下新建任务，或从「任务」页选择本项目的进行中目标。工作区由项目固定，选择执行器后可立即运行、按本地时间安排一次执行，或等待已有会话认领。创建时可指定备用执行器。接续前需保存检查点，核对共享范围并明确确认。
3. 在「收件箱」回答原生问题、审批权限、复核结果或处理错过的计划。标为已读只影响未读计数。执行失败或结果不确定时，从任务详情查看记录再决定是否核对、重试或接续。
4. 接受结果时保存证据快照。回到目标，逐项引用已接受的关联任务并填写验收意见。符合关闭条件后手动关闭目标。

在 `apps/gui` 下运行 `npm run test:task-center`，通过模拟 Gateway 响应验证浏览器交互。

### 真实 Harness 端到端测试

测试启动独立的临时 Gateway 和工作区，使用本机已登录的 ACP 适配器，会消耗模型额度。先在 `apps/gui` 下运行 `npm run build:gateway`，确保 Playwright Chromium 可用。然后在仓库根目录运行以下命令。

```sh
# 默认使用 codex-acp
cargo test --locked -p gateway --test task_center_live -- --ignored --nocapture

# 先定时执行，再退回结果，保存检查点并交给 Claude Code 接续
AUTONOMICS_TASK_LIVE_SCHEDULE=1 AUTONOMICS_TASK_LIVE_HANDOFF=1 \
  cargo test --locked -p gateway --test task_center_live -- --ignored --nocapture
```

设置 `AUTONOMICS_LIVE_ACP_PRESET=claude-code` 可从 `claude-agent-acp` 开始。开启接续时，第二次尝试使用另一个适配器。`AUTONOMICS_LIVE_ACP_COMMAND` 和 `AUTONOMICS_LIVE_ACP_ARGS`（JSON 字符串数组）只覆盖首个执行器。

测试通过浏览器创建目标和任务，核对实际 ACP 回合及其输出。接续场景还会检查第二次执行是否使用检查点中的调整值，以及第一次的结果和复核意见是否保留。随后测试删除临时会话，重启 Gateway，在收件箱复核并完成验收，检查失效会话入口、证据原文和目标引用的摘要。

## 项目范围和历史数据

目标的 `original.project_id` 记录所属项目，任务通过 `input.goal_id` 继承该项目的工作区。创建目标前需先保存项目。项目归档后禁止新建目标、创建任务和派发新尝试，已经派发的回合仍可结束。含目标的项目可以归档和恢复，不能永久删除。

任务中心按项目查询 `GET /api/v1/goals`、`GET /api/v1/tasks`、`GET /api/v1/inbox`，三者都接受 `?project_id=<项目 ID>`。保留值 `global` 只返回无项目的旧记录。省略参数仍可查询全部记录。此范围用于组织工作，同一 Gateway 的认证客户端仍可按 ID 访问记录。

Gateway 启动时检查旧的 `goalIds`。只有一个项目引用目标、该项目已绑定工作区且所有子任务的工作区都匹配时，才将项目 ID 写入目标。旧的独立任务和无法确定归属的目标保留在全局工作台。已有的任务记录、复核证据和定时计划保留。修改项目的旧关联列表无法移动已经归属项目的目标。

## 删除目标和任务

在任务中心详情页或项目侧栏右键菜单选择「删除目标」或「删除任务」。确认框会显示要删除的对象和关联任务。删除后无法撤销。聊天记录、工作区文件和其他目标保留。

- 单独删除任务会移除其计划、执行记录、检查点、复核证据和收件箱条目。原会话保留目标绑定。为保留验收证据，目标历史引用过的任务不能单独删除。
- 删除目标会在同一事务中删除目标、验收历史和已确认的全部子任务，并解除相关会话绑定。正在执行或待核对的任务会阻止这两种删除操作。
- `DELETE /api/v1/tasks/{id}` 提交 `{"version":3}`。
- `DELETE /api/v1/goals/{id}` 提交 `{"version":2,"tasks":{"<task UUID>":3}}`。每个子任务 ID 都必须对应当前任务版本。没有子任务时可省略 `tasks`。
- 成功返回 204，目标或任务不存在返回 404，版本、关联任务集合或执行状态冲突返回 409。删除后保留已使用的 ID，防止延迟重试再次创建任务。若写入删除记录后进程退出，Gateway 下次启动时补做会话解绑。

## ACP 会话绑定与认领

打开已有会话的「会话设置 → 项目目标与任务」。选择进行中的目标后，下次普通消息会带上最新目标、约束和验收条件。绑定本身不会发送消息。原生斜杠命令保持原样。

新建任务时勾选「等待已有会话认领」。随后在同项目、同执行器的空闲会话中选择任务并点击「认领并执行」。未绑定目标的会话会自动绑定该任务的目标。已绑定其他目标时需先切换或解绑。认领沿用会话历史和权限，完成后保留原会话和任务关联。选择「仅保留目标」可恢复目标级工作，选择「未绑定目标」可解除关联。历史记录和验收证据保持不变。重试和接续仍使用新会话。

| 接口 | 内容 |
| --- | --- |
| `PUT /api/v1/acp/sessions/{id}/work` | 提交 `{"goal_id":"<UUID>"}` 或 `{"goal_id":null}`，成功返回 204 |
| `PUT /api/v1/tasks/{id}` | 增加 `"await_claim":true`，与定时互斥。任务进入 `awaiting_claim`，不占用工作区，可取消 |
| `POST /api/v1/acp/sessions/{id}/claim` | 提交 `task_id`、`run_id` 和任务 `version`。成功返回已预留的任务，后台绑定会话并执行。过期或重复认领返回 409 |

会话摘要、详情和更新事件的 `work_context` 保存 `project_id`、`goal_id` 和可空的 `task_id`、`run_id`。没有绑定时整个字段为 null。任务预留时将 `current.claimed_session_id` 和工作区占用一并持久化，派发时再保存具体的会话和回合标识。派发前重启沿用认领会话。已有执行或待核对的会话不能重新绑定。分叉会话不继承执行权。

## Agent 与项目目标、任务的双向连接

在已绑定工作区的项目中启动 ACP 会话，挂载内置 `autonomics-research` MCP。Gateway 通过会话授权和工作区确定项目，每次调用都会重新检查。无项目工作区、已归档项目、文献核查专用会话、探测请求和直接访问 `/mcp` 的客户端均不提供这些项目工具。工具不能指定其他项目、工作区或执行器。

| 工具 | 会话和最低权限 | 用途 |
| --- | --- | --- |
| `project_work` | 项目会话或任务执行会话，Read-only | 项目会话可列出目标和任务、按 `goal_id` 筛选或用 `task_id` 读取当前结果。执行会话只读取本任务及其目标 |
| `project_create_goal` | 项目会话，Curate | 提交 `goal_id`、`objective`、非空的 `criteria` 字符串数组及可选 `constraints` |
| `project_create_task` | 项目会话，Full | 提交 `task_id`、`goal_id` 和 `objective`。默认启动独立的 ACP 会话。可用 `await_claim: true` 等待认领，或用 `scheduled_at` 指定未来的 UTC 毫秒时间戳 |
| `project_checkpoint` | 任务执行会话，Curate | 用 `project_work` 返回的 `task.version` 和完整 `checkpoint` 覆盖当前检查点。仅允许当前运行绑定的会话和回合提交，取消后禁止写入 |

调用示例（每行依次为工具名和参数）：

```text
project_create_goal {"goal_id":"dbebcd03-9362-42f5-9147-81eb078bd655","objective":"核对基线报告","criteria":["列出缺失的数据划分信息"],"constraints":["只读检查现有文件"]}
project_create_task {"task_id":"13993de7-8040-498c-815e-aaa4cab970cb","goal_id":"dbebcd03-9362-42f5-9147-81eb078bd655","objective":"查看报告中的数据划分说明"}
project_work {"task_id":"13993de7-8040-498c-815e-aaa4cab970cb"}
```

创建调用由发起方生成 UUID。重试同一请求时复用 UUID，避免重复启动。派发会使用当前会话的 Harness，可能消耗模型额度。自动新建的执行会话继承该 Harness 的 MCP 挂载和访问设置，工具操作权限采用 Ask。执行会话无法通过这些工具继续派生任务。项目会话通过查询获取结果，后台完成不会向原聊天自动发送消息。

Gateway 在取得派发许可时把目标版本、目标描述、约束和当前验收条件保存到 `current.goal_context`，并随任务说明、工作区 ID、任务 ID、尝试 ID 及已有接续检查点发送给 Agent。即使执行器没有挂载 MCP，仍会收到这份上下文并通过 ACP 返回最终结果。任务详情可展开查看各次派发的目标快照。已有目标后续修订不改变旧快照。检查点仅记录进度，任务复核、目标验收和关闭仍由用户操作。

## P0.1 可用的手动任务 API

使用 Gateway 现有的认证方式访问以下路径。客户端生成一个 UUID 作为 Task ID 和创建幂等键。相同 ID 和输入可以安全重发，输入不同会返回 HTTP 409。

| 方法与路径 | 行为 |
| --- | --- |
| `PUT /api/v1/tasks/{id}` | 创建并返回任务。默认立即执行，可指定一次性执行时间 |
| `GET /api/v1/tasks` | 按最近更新顺序读取任务 |
| `GET /api/v1/tasks/{id}` | 查询任务、当前 Run 和历史尝试 |
| `POST /api/v1/tasks/{id}/runs/{run}/cancel` | 记录取消意图，针对绑定的回合请求取消 |
| `POST /api/v1/tasks/{id}/runs/{run}/reconcile` | 人工确认未知尝试已停止并记录核对意见 |
| `POST /api/v1/tasks/{id}/runs/{run}/retry` | 对失败、取消或已核对放弃的尝试，以相同输入开启新 Run |

先按下节创建目标。创建任务时必须传入目标 ID 和已启用的 Harness ID。可省略 `workspace_id`，如果显式提供则必须与项目一致。

```json
{
  "objective": "检查当前工作区中的测试报告，列出尚未验证的项目。",
  "goal_id": "<goal-id>",
  "harness_id": "<harness-id>"
}
```

读取响应中的 `current.id` 作为操作路径的 Run ID，轮询详情获取最新结果。新 Run 仍使用原 Task 的输入，不会自动携带会话历史。旧 Run 的操作会返回 HTTP 409。每次执行请求独立 ACP 会话，权限模式为 Ask，需要批准时通过现有 ACP 会话处理。绑定信息在 `current.binding` 中。同一工作区已有未解决 Run 时，立即执行的任务返回冲突。定时任务到期后等待工作区空闲。

任务以单行快照保存在 `<state_dir>/control-plane.db`。提交结果时保存回复、可用的用量和路径记录，不复制文件内容。执行成功后 Task 为 `needs_review`，由用户复核。重启时只自动继续尚未取得派发许可的 `preparing`。已派发的 Run 根据匹配的 ACP 终态补记结果，恢复时可能缺少用量、路径或回复。没有可靠终态时进入 `unknown` 并保留工作区占用。确认旧执行已停止、已核对外部副作用后，向 reconcile 提交 `{"confirmed_stopped":true,"note":"核对过程和结论"}`。该操作保留原始结果并将 Run 记为 `abandoned`，不会触发重试。

## P0.2 目标与人工验收

以下路径均相对于 `/api/v1`。客户端生成 Goal、条件和 Task 的 UUID。Goal 和 Task 各自维护 `version`，下列写操作使用对应对象详情中的最新值。过期版本或不匹配的 Run 返回 HTTP 409。示例中的版本号只用于说明请求形状。

### 建立目标与任务

`PUT /goals/{id}` 创建目标。重复提交同一份原始定义返回当前状态。目标至少包含一项条件，条件 ID 在目标内唯一。

```json
{
  "project_id": "<project-id>",
  "objective": "交付可复现的评测报告",
  "constraints": ["保留原始训练配置"],
  "criteria": [
    {"id": "32e012bd-cb02-430f-aad1-1380b01bf811", "description": "报告标明数据划分版本"}
  ]
}
```

通过 `GET /goals` 和 `GET /goals/{id}` 查看目标。`original` 保留创建时的定义，顶层 `criteria` 是当前条件，`history` 保存操作和审核人。创建 Task 时可额外传入 `allowed_harness_ids`，列出初始执行器以外允许手动接续的 Harness ID。已有独立任务仍可复核。用 `GET /tasks?goal_id={id}` 查看同一目标下的任务。

### 复核与接续

下面的路径相对于 `/tasks/{id}/runs/{run}`，使用当前 Task 的 `version`。

| 路径 | 请求示例 | 效果 |
| --- | --- | --- |
| `POST /review` | `{"version":4,"decision":"return","reviewer":"Lin","note":"缺少数据划分版本"}` | 保留成功的 Run，Task 转为 `changes_requested` |
| `PUT /checkpoint` | `{"version":5,"checkpoint":{"completed":["基线评测"],"pending":["验证数据划分"],"decisions":[],"verification":["单元测试通过"],"artifacts":["report.md"]}}` | 替换本次尝试的检查点，未提供的列表为空 |
| `POST /continue` | `{"version":6,"harness_id":"<目标执行器>","confirmed_workspace_id":"<原工作区>","confirm_share":true}` | 对退回、失败或取消的任务创建新 Run，保留原尝试和检查点 |
| `POST /review` | `{"version":10,"decision":"accept","reviewer":"Lin","note":"已核对报告","evidence":"评测报告中记录的数据划分为 split-v2"}` | 对新 Run 复核，Task 转为 `accepted`，固化文本证据和 SHA-256 摘要 |

复核只接受尚未复核的成功 Run。省略 `evidence` 时使用该次回复，缺少非空证据时无法接受。证据是文本快照，文件路径不会触发读取或归档。审核人字段由已通过 Gateway 认证的调用者填写，不提供独立身份认证。

接续前应向用户展示任务说明、`goal_constraints`、`current.checkpoint`、目标执行器和工作区范围。新 Run 的 `context` 保存所选检查点。任务说明和目标约束随 Prompt 一起发送，复核意见、历史聊天、文件内容和之前的权限批准不会自动复制。约束文本是执行指导。执行器仍能通过自身工具访问获准使用的目录，确认共享前须核对实际工作区和供应商。普通 `retry` 沿用上一尝试的执行器和输入上下文，不引入之后保存的检查点。

### 逐项验收与关闭

向 `POST /goals/{id}/actions` 提交命令，使用 Goal 的版本。

```json
{
  "version": 1,
  "reviewer": "Lin",
  "action": {
    "kind": "accept",
    "criterion_id": "32e012bd-cb02-430f-aad1-1380b01bf811",
    "task_id": "<Task UUID>",
    "run_id": "<已复核的 Run UUID>",
    "note": "报告与数据清单均标为 split-v2"
  }
}
```

- `accept` 仅引用同一目标下已接受的当前 Run，记录条件修订号、证据摘要和说明。可通过该 Task 查回独立证据，即使会话已删除。
- `revise` 需要 `criterion_id` 和新 `description`。该条件的修订号递增，旧验收保留在历史中，当前条件必须重新确认。
- `pause` 和 `resume` 控制新派发。在途回合继续执行。若暂停先于提交许可，准备中的尝试以失败结束，恢复后可显式重试。
- `close` 仅在目标活跃、全部当前条件已确认且没有执行中或结果未知的 Run 时生效。关闭后不能再修改目标或派发新工作。

## P0.3 一次性定时任务与 Agent Inbox

### 创建和取消计划

在 `PUT /api/v1/tasks/{id}` 的请求体中增加 `scheduled_at`。它使用 UTC Unix 毫秒时间戳，首次提交时必须在未来。下面的 JavaScript 示例生成十分钟后到期的请求体。

```js
const input = {
  objective: "整理当前工作区中的测试结果",
  goal_id: goalId,
  harness_id: harnessId,
  scheduled_at: Date.now() + 10 * 60 * 1000,
}
```

重发请求时复用原 UUID 和原时间戳。相同请求即使在到期后重发也只返回已有任务。省略时间或传入 `null` 时仍走立即执行路径。首次执行之后的手动重试和接续不会重新设置定时器。

- 为兼容已有 Run 操作路径，创建时预留 `current.id`，状态为 `scheduled`。此时不占用工作区、不创建 ACP Session。到期前可用原有 `cancel` 接口取消。
- 调度器由 Gateway 持有，关闭客户端不影响执行。工作区忙或目标暂停时，已到期任务继续等待。到期领取和工作区占用一起提交。若在启动 Harness 期间暂停目标，则按 P0.2 的规则记录失败。
- 启动时对所有已到期但尚未领取的计划保守处理，包括上次因工作区忙而等待的任务。Task 和 Run 进入 `needs_confirmation`。向 `POST /api/v1/tasks/{id}/runs/{run}/confirm` 提交 `{"version":2}`，以实际版本为准。确认后立即尝试执行。工作区忙、目标暂停或版本过期返回 HTTP 409，不消耗确认。也可取消。
- 尚未到期、待确认或正在执行的任务都会阻止关闭所属 Goal。已取得派发许可的 Run 按原有证据恢复规则处理。

### 查看和处理待办

`GET /api/v1/inbox` 返回所有受管 Task 的当前待办，按更新时间倒序排列。响应包含 `task_id`、`run_id`、`version`、`goal_id`、`workspace_id`、`objective`、`kind`、`updated_at`、`scheduled_at`、`read` 和可空的 `request`。客户端应使用当前条目的标识与版本。执行详情与证据从对应 Task 读取。

| kind | 处理方式 |
| --- | --- |
| `missed_schedule` | 确认执行或取消 |
| `review` | 复核本次成功结果 |
| `changes_requested` | 保存检查点后接续 |
| `failure` | 检查错误并决定是否重试 |
| `reconciliation` | 核对旧执行与副作用 |
| `permission`、`question` | 通过下面的 decision 接口答复仍然有效的 ACP 请求 |

`PUT /api/v1/inbox/{task_id}/{run_id}/read` 接受 `{"version":4,"read":true}`。原生请求还须传入 `request_id`。改为 `false` 即恢复未读。已读状态随任务保存，不改变 Task 版本、复核结果或权限。不同待办类型及不同原生请求独立计数。

`POST /api/v1/inbox/{task_id}/{run_id}/decision` 要求提供原始 `request.request_id`。例如，选择 `request.options` 中实际提供的选项。

```json
{
  "version": 3,
  "request_id": "<当前请求 UUID>",
  "decision": {"outcome": "selected", "option_id": "allow-once"}
}
```

问题使用 `{"outcome":"answered","content":{"answer":"unit"}}`，字段须符合当前问题表单。取消请求使用 `{"outcome":"cancelled"}`。标记已读或答复成功返回 HTTP 204。无效选项或表单返回 HTTP 400。版本、Run 或原生请求失效时返回 HTTP 409，刷新 Inbox 并等待有效的新请求。原生审批和问题只从对应会话的活动回合读取，重启后不会重放旧批准。

## 现有接入点

| 现有实现 | 对设计的影响 |
| --- | --- |
| [ACP Manager](../../crates/acp/src/manager.rs) 的 `wake_scheduled_queue` 依赖当前 LiveSession 和进程内计时器 | 保留“在此聊天稍后发送”。独立的后台工作由 Gateway 持久化，到期后才申请 Session |
| 同一模块的 `send_prompt_tracked` 在忙时拒绝，向调用者返回进度通道和结果通道。`send_prompt_tracked_with_id` 接受预分配的 turn ID | Gateway 在派发前持久化绑定。通道只解决进程存活期间的结果交付 |
| [ACP 存储](../../crates/acp/src/storage.rs) 支持按会话和序号读取事件。[事件类型](../../crates/acp/src/types.rs) 中部分事件缺少 turn ID | 恢复时按会话和回合精确关联。禁止用最新消息或 Session 空闲推断某次 Run 成功 |
| [Headless runner](../../crates/headless/src/acp_runner.rs) 已区分 run、session 和 turn，且依赖 Gateway 客户端。[Manifest](../../crates/headless/src/manifest.rs) 已有耗时、模型和用量字段 | 沿用标识和审计字段语义。Gateway 直接调用 ACP，避免反向依赖 Headless。旧 CLI 调用保持原有生命周期 |
| [Handoff](../../crates/acp/src/handoff.rs) 将历史摘录限制为 36,000 字符，工具记录另限 8,000 字符 | 任务检查点独立保存。跨供应商默认不携带聊天历史 |
| [RSS 调度器](../../crates/bib-base/src/rss.rs) 已由宿主管理订阅刷新 | 后续可以从订阅结果创建 Task，保留原有抓取与去重逻辑 |

## 谁能宣布工作完成

首版在 Gateway 内增加 `control_plane` 模块，持久化存储由 Gateway 管理。领域状态转换只接受标识、版本、命令和证据引用。ACP 适配器负责将执行结果翻译为命令。GUI、CLI 都通过 Gateway 提交命令。普通聊天不自动创建任务。

| 对象 | 持久化内容 | 决策权 |
| --- | --- | --- |
| Goal | 目标、约束、带稳定 ID 的验收条件、修订号、暂停或关闭记录 | 用户逐项确认依据，所有当前条件通过后显式关闭 |
| Task | Goal 引用（旧数据可为空）、工作说明、workspace ID、允许的执行器、检查点、当前尝试、版本 | ARE 决定能否派发，用户接受或退回结果 |
| Run | Task ID、尝试序号、输入及策略快照、实际 Harness 和模型、可空的 Session 与 Turn 引用、结果、用量与证据 | 适配器报告一次尝试的事实，ARE 保存结果 |
| Session | 原有 ACP 会话和事件 | Harness 管理执行上下文，ACP 负责连接及协议交互 |

每个新 Task 必须属于一个 Goal。同一项目下的所有目标和任务共用该项目绑定的工作区。每次 ACP Run 使用一个受跟踪回合，Harness 内部可执行多次工具调用。新建或复用会话均按 `(session_id, turn_id)` 关联。会话删除或回退不能改写已保存的验收决定。证据需有独立快照或带版本和摘要的引用，引用失效时显示缺失，重新验收前必须补齐。

例如，评测脚本正常退出，但报告缺少数据划分记录。Run 可以成功，Task 进入待审，Goal 的“可复现”条件仍未通过。用户退回并补充要求，第二次 Run 读取上次结果和待办。新报告通过后，验收记录关联具体条件版本、Run、报告摘要和审核人。修改条件后旧记录留档，不能自动满足新版本。

## 派发、崩溃和恢复

1. 创建 Task 时保存请求幂等键、输入摘要和可选的 UTC 到期时间。相同作用域和键的重试返回已有 Task，内容冲突则拒绝。支持立即执行、等待认领和一次性定时。Gateway 停机期间到期的任务重启后进入待确认，避免过时指令直接执行。
2. 单个 Gateway 调度器在事务内检查到期时间、Goal 状态和 Task 版本，原子地将可执行 Task 标为执行中并创建 `preparing` Run。对 `(task_id, attempt)` 加唯一约束，每个 Task 最多一个未解决的 Run。首版同一工作区内的托管写任务串行，外部进程和普通聊天仍可能修改文件。
3. 校验工作区、授权、预算和执行器可用性。无法强制执行的必要限制应阻止派发。创建空 Session 后，预分配 turn ID，以条件更新保存绑定并将 Run 改为 `dispatching`，再次检查暂停和取消状态。只有成功更新的调用者可以向 ACP 提交该 ID 一次。提交确认后改为 `running`。提前到达的终态不能被确认回写覆盖。
4. 收到 `end_turn` 且无错误时，将 Run 成功、结果摘要、证据引用、Task 待审及对应待办在同一控制层事务中提交。失败或取消分别记录。无法识别的结束原因进入核对。按 Run ID 与当前尝试校验更新，重复结果无额外效果，旧尝试的迟到消息仅追加审计记录。
5. 重启时先核对未解决的 Run，再允许新派发。ACP 与控制层之间没有跨库原子提交，外部工具也可能已经产生副作用。恢复规则如下。

| 中断位置 | 恢复动作 |
| --- | --- |
| 仍为 preparing | 依照先绑定后提交的约束，此时尚未发送 Prompt。清理能确认归属的空会话，重新检查调度条件 |
| dispatching 或 running，找到对应回合的可靠终态 | 按同一结果处理逻辑补记。成功但缺失产物时在待审项中标明，禁止自动验收 |
| 已绑定但无法确认是否发送、是否结束，或证据冲突 | 标为 `unknown`，保留工作区占用并生成核对项。检查原执行器和实际产物，确认旧执行已停止并处理可能的副作用后，才允许显式重试 |
| 已提交结果，客户端未收到通知 | 客户端重读待办和结果，禁止重新执行 |

特别注意 ACP Manager 对 `turn_end` 的写入使用条件成功分支，写入失败后仍可能返回通道结果并广播 `TurnFinished`。运行中可据通道结果独立落库。重启后若两边都没有可靠结果，事件缺失不能证明执行从未发生。通用 `error` 事件只有在能确认属于该回合且代表终止时才可用于判定失败。

暂停 Goal 阻止之后的派发。取消在途 Run 先记录请求，再通知适配器，有确认后才标记取消。若正常完成先发生，保留实际结果和取消请求。停止 Harness 不保证其启动的外部作业已停止。

## Inbox 和切换执行器

Inbox 从待审、待核对、失败和待决策状态生成。关闭提示只影响已读状态。审批操作携带 Task 版本、Run ID 及原请求 ID，过期请求拒绝执行。原生权限请求随会话失效时提示重新请求，禁止将旧批准重放到新会话。强制拦截由实际执行操作的 Harness、MCP Relay 或沙箱落实。

切换时展示将发送的任务说明、约束、已完成项、待办、决定、验证结果和指定产物。用户确认目标供应商和数据范围后创建新的 Run，重新检查工作区可见范围、工具授权和费用限制。只过滤提示词无法限制执行器读取挂载目录。若不能满足数据边界，停止派发。已完成的检查点仅提供背景，不能授予权限。

## 建议交付顺序与验收

1. **手动 Task 与 Run**。用可控的假 ACP 执行器验证并发领取只提交一次、提交后断电不盲重发、结果先于提交确认到达时终态不回退、重复通知只产生一项待审。
2. **Goal 与复核**。验证正常结束但证据不足时目标仍开放，退回后切换 Harness 保留两次尝试，修改条件使旧验收失效，删除会话后仍可查阅验收历史。
3. **一次性定时与 Inbox**。验证关闭 GUI 后 Gateway 仍能执行，停机错过到期时间时等待确认，暂停与取消竞争时无额外派发，旧审批无法授权新尝试。

之后再将周期触发器映射为具有唯一发生标识的 Task。等到确有第二种执行适配器需要接入，再根据实测差异提取能力协商接口。自动跨供应商切换、通用事件总线和独立计算作业调度均留待后续设计。
