# 多后端 Agent：主机、通道与会话

本文维护外部 Agent 的主机侧协议与生命周期。DSH 自有聊天继续使用原链路；Claude、Codex 和 ACP 会话由 `runtime/bridge/dsh-go-bridge/lib/agents/` 托管，客户端使用 `packages/dsh_client/lib/src/agent_backends_api.dart`。图片和交接包的逐字段约束见[桥契约](bridge-contract.md)。

适配器公开合同来自 dsh-TUI 的 `src/agent/`；无界面入口为 `src/agent-backends.ts`。本仓使用 `lib/vendor/agent-backends/manifest.json` 固定的构建，更新通过 `runtime/lib/vendor-agent-backends.mjs` 生成，不在桥中读取适配器私有状态或手改打包文件。

## 1. 谁拥有会话

会话属于主机中枢，不属于 WebSocket、Relay 流或页面。一个主机上的 HTTP/WS 与正式 Gateway 共用同一个 hub；路由借用它，插件生命周期负责最终释放。观察者断开只撤销自己的订阅，进程继续运行。显式 `close`、后端结束、空闲回收或中枢退出才结束 live 会话。

| 身份 | 含义 | 不能替代什么 |
|---|---|---|
| `backendId` | `claude`、`codex`、`acp:<key>` | 不能把一个后端的 sessionId 交给另一个恢复 |
| `key` | `<backendId>/<sessionId>`，当前主机内定位会话 | 不能证明进程还是上次那个实例 |
| `instanceId` | 每次真实建立 live 对象的新身份 | 不能跨进程重建沿用 |
| `clientMessageId` | 当前 live 实例内一次输入的幂等身份 | 不等于单次网络请求 `id` |
| `turnToken` | 当前 live 实例中观察到的回合意图身份 | 不等于后端自己的 `turn` 编号 |
| 请求 `id` | 把这次请求与回执、安装进度关联 | 不给业务写操作增加自动重试资格 |

`open` 的 `target` 为 `{kind:'create',cwd}` 或 `{kind:'resume',sessionId,cwd?}`。create 没给目录时使用主机用户目录；`~`、`~/...` 在主机展开。resume 若命中仍在运行的同 key，会复用该 live 实例；否则按该后端的公开恢复能力打开新实例。跨后端只能生成交接包、经用户确认后新建会话，主机不自动发送包。

启动按顺序执行容量检查、关闭被选中的空闲会话、打开后端和接入事件。正在关闭但尚未完成 dispose 的进程仍占容量。电脑默认最多4个 live 进程、空闲30分钟；原生手机启动链用宿主写入的 DSH_GO_RUNTIME_ROOT 或 DSH_GO_OHOS_NATIVE_LIBRARY_DIR 标记选择2个进程、空闲10分钟，显式内部参数仍优先。10分钟是资源策略值，不是性能测量结论。只有没有观察者且状态为 idle/disposed 的会话可回收，扫描周期1分钟，严格超过阈值后的下一次可执行扫描才回收。运行中、等待权限或仍被观察的会话不作为空闲受害者。

同一宿主判断还决定公开 `BackendHost.sandboxAvailable`：手机传 `false`，电脑省略并沿用适配器默认行为。它告诉适配器该宿主没有可用沙箱，不代表已经授予手机 MCP 或免除具体工具的审批。不能从观察者 App 的平台、Linux 或 ARM 推断这个宿主标记。

## 2. 承载与准入

agent-backends 的所有入口沿用主机的 owner 准入。HTTP/WS 由桥的 `requestAdmission` / `rejectionOf` 边界决定；Gateway 方法从可信 `ctx.invocation.peer` 读取身份，不接受请求 JSON 自称的 owner。服务通过公开 Registry、Cordis 上下文和 `typertRemote` 注册。借给外部 Agent 的 `ask_dsh` 使用独立回环服务及令牌，见第9节。

| 承载 | 入口 | 行为 |
|---|---|---|
| HTTP | GET/HEAD `/dsh-go/v1/agent-backends` | 后端检测结果与 live 列表；`lang=en\|zh`，`refresh=1` |
| HTTP | GET/HEAD `/dsh-go/v1/agent-backends/sessions` | 指定 backend 的离线目录，可选 cwd |
| HTTP | GET/HEAD `/dsh-go/v1/agent-backends/image` | 指定 key/id 的已登记图片 |
| WebSocket | `/dsh-go/v1/agent-backends/channel` | 命令回执、观察事件、安装进度 |
| Relay unary | `agentBackends/call` | `{request:{op,...}}`，一次命令派发 |
| Relay stream | `agentBackends/watch` | `{request:{key}}`，只订阅已存在会话 |
| Relay read | `agentBackends/image` | 只读图片，与混合读写命令分开分类 |

旧 Remote Host 的固定 allowlist 不会因为客户端认识这些名字就自动放行。Host 必须把 call/image 加到 unary 集合、watch 加到 stream 集合，并安装重载对应构建；`canReachAgentBackends` 只代表客户端载体能路由。Host 返回 METHOD_NOT_ALLOWED 或 gateway/invocation-unavailable 时，客户端读作 agent-backends/unsupported。

call 含有 open/submit/install/cancel 等写操作，整体不属于可重读集合。超时、失联、响应超限都不允许再派一次。只有独立只读 image 在 Host 明确报告响应超限且已协商 transfer 时可以重读。不能换成另一个端点、协议、后端或主机来解释一次未知结果。

## 3. 帧与快照顺序

WebSocket 建立后收到 `{op:'ready',v:1}`。客户端帧携带 `{id,op,...}`，对应回执为 `{id,ok:true,result}` 或 `{id,ok:false,error:{code,message}}`。只有 op 可分派，未知 op 返回 `unknown-op`。WebSocket 入站帧限制为4MiB；Relay watch 的待发 JSON 队列上限为4MiB，超限只结束该观察者并报告 watch-overflow，不关闭后端。这些预算不等于后端日志或整图读取的峰值内存上限。

open/attach 成功的 result 包含 key、backendId、sessionId、instanceId、activeTurn、cwd、status、model、title、events、submissions、capabilities，以及可空的会话 cost。`activeTurn` 是 `{turn,turnToken}` 或 null；取消目标由同一信封的 instanceId 与 turnToken 组成。

增量信封是 `{op:'events',key,instanceId,activeTurn,events,cost}`。终止通知是 `{op:'closed',key,reason}`。观察者要按自己当前的主机、channel、key 和实例接纳消息，不能把旧订阅的迟到消息接到新主机视图。

主机先订阅后端事件并暂存，再等待 history。设历史中最大 seq 为 H：先接纳 history，丢弃暂存中 seq≤H 的事件，其余按到达顺序接纳；无 seq 的事件按原合同保留，不冒充已经有统一去重身份。此后切入 live 接收，不在 history 与 subscribe 之间留下丢事件的空窗。

每次 attach 建立自己的快照/增量边界：先排好快照，再释放期间暂存的增量。WebSocket open/attach 先发送成功回执，后发送该订阅的 push；Relay watch 第一项为 `{op:'attached',...snapshot}`，之后才是 events/closed。在同一观察者 channel 内，同 key 后来的 attach、detach、close 会撤销尚未完成的旧 attach；清理期间的新 attach 也必须先让旧 Down 通知到达。独立观察者的订阅互不替代。

Relay open 的 unary 返回到 watch 首帧之间可能发生事件，所以 watch 首快照是该时刻的完整保留视图。客户端用它替换旧视图，不把两份快照简单串接。open 已成功、后续 watch 失败时，主机上的 live 不会被自动关闭。客户端需通过 live 列表核对并显式 attach，不能把这次 open 当作从未执行。

## 4. 输入只派发一次的边界

提交为 `{id,op:'submit',key,input:{text,clientMessageId,images?},placement?}`，placement 为 turn/steer/followup/now。非法图片在领取 clientMessageId 前拒绝；通过校验后，中枢先登记身份，再准备文件、调用适配器。

同一 live 实例内，相同 clientMessageId 与相同输入指纹（placement、text、images 的 JSON 结构）共享原 promise，不再次调用后端；指纹改变则报 `input-id-conflict`。该登记独立于可裁剪的事件日志。输入回声使用 clientMessageId 归属；接纳回执本身不生成虚假的 user.message。

| `input.delivery.state` | 主机已知事实 | 客户端处理 |
|---|---|---|
| `received` | 已登记输入，派发尚未结算 | 保留待核对状态，不创建第二次输入 |
| `accepted` | 适配器返回接纳 | 不代表生成完成或副作用成功 |
| `refused` | 返回了明确拒绝结果 | 展示具体结果，由用户决定新的操作 |
| `unknown` | 派发结果未获得确定回执 | 停在待核对；不自动重发或换路 |

`submission` 使用 `{key,clientMessageId}` 查询保存的回执；attach 的 submissions 带出本实例已知登记。查询返回 null、网络错误或主机重启后找不到 live，都不能反推“输入肯定没执行”。这是一份 live 实例内的派发约束，不是跨主机崩溃的持久化事务，也不是对 provider 内部重试或工具副作用次数的证明。

重连只恢复观察。App 应保存主机身份、backendId、key、instanceId 和未决输入身份；进程重建时要明确新实例与旧实例的区别，不自动把旧未决输入注入新进程。

## 5. 取消针对所见回合

取消为 `{id,op:'cancel',key,cause:'user'|'interrupt',target:{instanceId,turnToken}}`。调用方保存用户点击停止时看到的 target，后续 UI 更新不能把该意图改成下一轮。忙碌状态缺少 target 报 `cancel-target-required`；过期目标记 skipped，不调用后端 cancel。

取消有三类独立事实：`turn.cancel.request`、`turn.cancel.receipt` 和目标本身的 `turn.end`。receipt 包含 cancelId、target 和 outcome；outcome 可为 confirmed、skipped、unknown、failed。stillQueued 缺失表示未知，不能等价为空队列。confirmed 不伪造 turn.end；unknown/failed 也不被客户端包装成成功。

目标仍有效时，主机在广播请求前设围栏。后端确认且该目标的 turn.end 已到达后，才解除围栏并接纳新输入；两者先后顺序不影响条件。同一目标、同一 cause 复用当前取消结果，冲突意图返回稳定错误。若后端在旧同号回合未结束时又开始相同 turn，单靠后来的 end 不能识别是哪次，歧义会保留至会话关闭。

Dart 使用 `AgentTurnTarget` record、`.turn` 与 `cancel(turn:)`。Host 回执为 unknown/failed 时，cancel 抛出 DshRemoteException，details 携带原回执；confirmed/skipped 正常结束。客户端不自动读取新 target 后再取消一次。

## 6. 能力与操作

capabilities 描述当前会话实际提供的公开能力。布尔为 false、结构化能力为 null 或列表为空时，不能据后端名字制造开关。models、modes、effort 的选择值来自该会话自己的声明。

| op | 关键字段 / 结果 | 对应能力 |
|---|---|---|
| `list`、`sessions` | 后端检测/live；指定 backend 的离线目录 | catalog 存在才声明 resumable |
| `open`、`attach`、`detach`、`close` | target 或 key；快照或空回执 | 主机生命周期 |
| `capabilities` | key → 当前能力快照 | 会话公开 capabilities |
| `install` | backend；返回安装最终结果 | 以 list 的 install 声明为准 |
| `auth`（会话） | key、action=status/login | 会话 auth.status/login |
| `auth`（主机） | backend、action，查询或取消已启动登录时带 loginId | 主机登录流程；与 key 分支互斥 |
| `permission` | requestId、decision | permissions |
| `question` | requestId、answers 或 null | questions |
| `model`、`mode`、`effort` | 选择值；effort 可 null | models/modes/effort |
| `compact`、`init` | key | compact/init |
| `context` | 当前占用概况 | context |
| `task-stop`、`task-output` | taskId | tasks |
| `account`、`commands` | key | account/commands |
| `handoff` | key → 当前保留日志的事实包 | 主机确定性投影 |

离线目录为空不等于后端没有会话；不支持 catalog 的后端返回空目录且不声明 resumable。恢复依赖各自后端的原生 resume 或 ACP session/load，不通过另一个后端猜测 sessionId。

### 6.1 安装

未检测到安装时，list 对支持安装的后端给出 `install:{kind,version}`。CLI 存在、配套包完整、已经登录是不同事实；安装完成不会自动登录、打开会话或提交输入。

| 后端 | 安装种类 | 版本与落点 |
|---|---|---|
| Claude | `claude-sdk` | 当前 vendor 对应的 SDK 版本；主机 agents 数据目录 |
| Codex | `npm-global` | `@openai/codex@0.177.4`；主机 npm global prefix |
| Pi | `npm-global` | `@earendil-works/pi-coding-agent@1.10.0` 与 `pi-acp@0.0.36` 一起安装；主机 npm global prefix |
| agy | `agy-script` | Linux 上的官方脚本；`version:'latest'`，安装到 `/usr/local/bin` |

Claude CLI 与 Claude Agent SDK 是两个安装事实。包管理器优先 Node 旁的 JS 入口，再查 PATH；只有 Claude 的私有目录安装在 npm 缺失时使用 pnpm。Codex 与 Pi 使用 npm global，并明确保留 optional 包。只有公共默认 registry 的明确下载失败允许一次镜像下载尝试，鉴权失败、私有源或生命周期脚本失败不切源。这是软件包下载重试，不是 Agent 输入重试。agy 从固定官方 URL 下载脚本，成功后才执行；下载失败照实返回，没有替代源。

同 backend 的并发安装调用共享一个任务和最终结果，不同 backend 分别管理进度。Codex、Pi 和 agy 的安装命令退出成功后，再调用该后端的公开 detect，探测到才算装好；Claude 沿用 SDK 私有目录的安装与加载判据。用户设置的命令覆盖不被改写。安装任务结束后清掉该后端的检测缓存。hub 退出会取消并等待正在管理的安装子进程结束。

后端检测的主机等待窗口通常为20秒，手机 ACP 为45秒；这只结束主机等待，不等于已终止探测进程。列表当前仍等这一批各后端检测完成，没有逐条推送。手机 npm global prefix 为 `/usr/local`，普通 APK 引擎升级保留该处已安装包与命令，整棵 rootfs 重置仍会丢失。

WebSocket 安装进度使用 `{op:'install-progress',requestId,backend,stage,...}`，与最终回执分开。Remote 的 unary install 目前只返回最终结果，没有安装进度流；不能借纯 attach watch 发起安装。Claude 没有可在此会话完成的登录流程时返回主机登录要求。ACP 的登录问题可由 `question.request` 的 purpose=auth 表达，仍由用户回答，不能自动替用户批准。

### 6.2 登录

会话 `auth` 由 key 定位，status 返回该会话的公开登录状态及是否存在 login 能力。没有 login 能力时不会替换成另一种登录流程；Claude 返回主机上的 `claude login` 提示，完成后由用户关闭并恢复会话。登录状态、CLI/SDK 安装情况和模型请求成功是不同事实。

主机登录使用 `{op:'auth',backend,action,...}`，不需要先创建会话，也不自动安装、open 或 submit。不能在同一请求同时传 key 与 backend。Codex 的无 loginId `status` 会运行一次 `codex login status`，返回 `auth:'ok'|'missing'|'unknown'`；只有已识别的“未登录”结果才是 missing，其他失败和未知输出不能当作未登录。主机继承到非空 OPENAI_API_KEY、CODEX_API_KEY 或 CODEX_ACCESS_TOKEN 时也不会经此入口替换认证。

显式 `login` 再做状态检查，只有 missing 才启动一次 `codex login --device-auth` 并返回新 loginId。已登录返回 `auth-already-signed-in`，状态不明返回 `auth-state-unknown`，同后端已有未结束尝试返回 `auth-busy`。该入口不负责切换账户；list、安装完成、attach 或错误恢复都不会自动启动登录。

| 请求 / 状态 | 含义与后续动作 |
|---|---|
| `status` + backend + loginId | 只读该次尝试的内存状态，不再执行 CLI |
| `starting` | 已尝试启动 CLI，尚未得到可转发的官方挑战 |
| `waiting` | 返回本次 CLI 输出的 url 和 code，由用户完成登录 |
| `completed` / `failed` / `timed-out` | CLI 已结算；completed 只表示登录命令成功，不能证明模型可用 |
| `cancel` + backend + loginId | 只停止指定尝试，等待自有子进程结算后返回状态 |
| `cancelled` | 本次进程已按取消路径结算，不保证撤销在竞争中已写入的凭据 |

旧 loginId 返回 `auth-flow-not-found`，不会指向后来的尝试。每次尝试只保存在当前 hub 内存中；丢失 login 回执、断线或主机重启不能触发客户端自动再发 login。正常成功会清掉该后端的检测缓存，不自动替换已经运行的 Agent 会话。

登录仅转发已识别的 Codex 官方设备网址、原生验证码和结构状态；原始 stdout/stderr 不进入安装进度、会话事件或诊断日志，终态清除挑战字段。状态探测和登录分别有10秒、15分钟的停止计时；清理仍等待自有进程 close，hub 退出也会等待登录清理，不能把计时值当作 Windows 所有后代进程已退出的证明。

`acp:agy` 的主机 status 如实返回 `auth:'unknown'`、`method:'paste-code'`、`login:false`、`requiresTerminal:true` 和 `agy acp --login` 提示。其非 TTY 贴码流程尚未接通，login 返回 `auth-interactive-required`；没有自动输入授权码或伪造设备码。协议的 answer 请求须显式 loginId，当前有效的 Codex 尝试也不接受该操作（unsupported），不能据此宣称贴码流程已经实现。

## 7. 日志、图片与费用的不同生命周期

保留日志删除已结算 attempt 的临时 assistant.delta；tool.result 只清理同 callId、同 parentCallId lane 的临时 tool.output。live 批次发布时将日志裁到20,000项；初始 history 目前按后端返回完整接纳，不能把这个数当作日志内存或首快照的硬上限。attach 得到的是当时的保留视图，不保证无限历史。输入身份登记与费用报告不随此数组裁剪丢失。

事件图片只暴露元数据；实际字节按当前 key/id 读取，最多记住本会话最近200个图片引用。输入遵守后端声明与桥的传输上限，临时文件保留到明确拒绝或会话清理；未知结果不能当作已经不再读取图片。精确媒体类型、尺寸和字节限制见[桥契约](bridge-contract.md)。

cost 是后端最近报告的 `{amount,currency,source}`，没有报告时为 null。它已经是会话金额，逐份替换，不累加；0、有限负值、非 USD 单位和 estimate 来源都原样保留。重复终态按 live 实例中的公开 turn 身份处理，不能用金额大小或时间猜修订。观察者接入只读快照，不重新记账。

cost 信封供客户端替换自己的会话摘要，不生成新的 usage 事件。当前客户端是否展示该字段，要看 DTO/界面实际消费；不能仅凭桥发送就宣称界面已支持。逐调用 usage、turn.end.usage 和 context.usage 的统计范围不同，当前不把它们混成一个“真实总 token”或按猜测价格换算账单。

后端 debug/warn/stderr 和安装诊断在写日志入口清理已识别的凭据格式及 URL 路径/查询；诊断清理不修改会话事件正文。它不是任意自由文本都不含秘密的保证。

## 8. 自定义 ACP 与授权边界

owner 可通过 `custom-agents`、`custom-agent-add`、`custom-agent-remove` 查询和维护本机配置；字段与错误见[桥契约](bridge-contract.md)。配置只有 label、command、args，后端 ID 由主机分配并持久保存。添加保存配置并通过公开 ACP 工厂构造后端对象，不执行外部命令；常规检测和 open 才执行命令。

删除注册不会关闭已经运行的会话；仍可 attach 或 resume 到同一个 live 实例，新建进程则拒绝。配置读写串行，写失败保留上一份内存注册，损坏文件不会被自动清空。这三项操作进入共享 commands 表；不同载体仍须通过各自 owner 准入，Remote Host 的部署支持是独立条件。

桥不把伙伴私人记忆附加到外部 Agent 输入，也不默认注入手机能力 MCP。自定义命令注册不构成手机能力授权；未来的手机能力授权须由独立明确协议表达并保留原生审批门，不能从 backend 名称、Linux/ARM 环境或同一 sessionId 推断授权。

## 9. ask_dsh 与普通 DSH 会话

桥在创建外部会话时，通过公开 `BackendHost.mcpServers` 借给它一个名为 `dsh` 的 stdio MCP 服务，唯一工具为 `ask_dsh`。目前 ACP 适配器会把这项配置交给 Agent；桥提供配置本身不证明 Claude 或 Codex 的原生后端已经接通。实现入口为 [dsh-ask.js](../../runtime/bridge/dsh-go-bridge/lib/agents/dsh-ask.js) 与 [dsh-ask-mcp.js](../../runtime/bridge/dsh-go-bridge/lib/agents/dsh-ask-mcp.js)。

### 9.1 主机上下文与会话复用

stdio 服务把工具调用转为回环 HTTP 请求：端点只监听 `127.0.0.1` 的随机端口，并要求创建服务时生成的令牌。主机还为每次外部进程打开尝试注册独立 context，在历史种子接纳后才将它绑定到实际 key。MCP 子进程从主机环境取得 contextId；工具参数只有 prompt 和可选的 session_id，不能自称另一个 key 或修改主机记录的 cwd。未绑定的 context 返回 `agent-session-not-ready`，未知或已结束的 context 返回 `agent-session-ended`。

配置或打开失败、被丢弃的重复实例候选、会话关闭、后端结束和 hub 销毁都会撤销对应 context。重建同 key 不恢复旧 context；普通观察者断线不会终止进程 context。撤销 context 会中断其未结束调用，但不删除已经建立的普通 DSH 会话。

每个外部 key 默认记住一个 DSH sessionId；首次非空问题创建普通 DSH 会话，后续省略 session_id 时复用。显式 session_id 优先，并成为这个 key 的后续默认。这个 ID 属于 DSH 会话，不是外部 Agent 的 key 或 sessionId。相同 key 的调用依次执行，在轮到自己时才读取默认 ID；关闭后恢复到同 key 可以继续使用 hub 生存期内记住的 ID，hub 重启后不持久化这份映射。

不同 key 同时指向同一个显式 DSH 会话时，本服务只允许一个在处理，另一个返回 `dsh-session-busy`，不额外提交问题。公开 state 已有 running、queue 或 pendingInput 时，新非空问题也被拒绝；空 prompt 只等待已有工作，没有默认 ID 时不能用空 prompt 创建会话。这些检查只协调本服务内部的调用，不保证与 DSH Go 界面的并发提交形成原子互斥。

### 9.2 回答、审批与取消

工具调用普通 DSH SessionController，产生的会话显示在 DSH Go 列表中，审批与问题仍在 DSH Go 处理。它不自动回答问题、批准权限、复制其他会话的审批策略或直接授予外部 Agent 手机 MCP。Pi 是否实际接收临时 MCP 配置及 Claude/Codex 原生后端是否透传，须分别验证，不能由桥已经生成配置推断。

非空 prompt 生成一次 requestId，并只派发一次。DSH 返回 input-required 时，工具说明正在等待用户处理；用户处理后可用同一 session_id 和空 prompt 再等。有新 prompt 的调用在 wait 返回 idle 时仍检查 turn/end：以提交前游标为下界，通过 `throughSeq` 将上界固定在同一次 wait 返回的 `state.cursor`，只读取这个事件窗口。已经出现部分文字也不能掩盖失败；非 completed 返回 failed，并转成 MCP `isError:true`，completed 才保留回答。空 prompt 只是等待既有工作，不承担这一新提交回合的失败判定。失败或结果未知都不自动重提 prompt。

取消 MCP 请求、stdin 关闭或外部进程 context 撤销都会中断该次等待。收到 MCP cancellation 的调用不再输出回执，stdin 关闭后不再写 stdout；context 撤销中断回环连接时，仍在运行的 stdio 服务可以返回失败。若本次已尝试派发 prompt，异常清理只做一次公开 state 查询，按本次 requestId 匹配队列项的 rpcId，再以该项实际 id 调用 remove。没有提交身份的调用不清理队列，也不按文字、队首或最近回合猜归属。

只要队列不可读、该项已经被领取，或读取后 remove 失败，就不能声明已撤回。原异常不会被改成撤回成功，也不会改用只带 sessionId 的 cancel。公开接口尚无按本次输入或目标回合原子取消的能力，已经开始的输入可能继续执行，之前的工具副作用也不会回滚。清理查询使用独立信号并等待底层结算，没有本入口另设的短超时；中断等待不等于任务已停止或立即完成清理。

### 9.3 等待进度与超时

等待在主机内按30秒切片继续，HTTP 仍是一次请求、一次最终响应。MCP 请求在 `params._meta.progressToken` 提供字符串或整数时，stdio 服务每30秒发送该 token 的 `notifications/progress`；0和空字符串有效，缺失或类型错误则不发。每个调用独立严格递增计数，只表示仍在等待，不表示已完成工作量；未知 total 省略。成功、失败、取消或 stdin 关闭后清理定时器，其他并发调用的计数不受影响。协议规则见 [MCP Progress](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress)。

[agy 当前官方 CLI MCP 文档](https://antigravity.google/docs/mcp/?tab=cli)给出的默认等待上限是工具调用180秒、连接及列工具300秒；这是文档值，不是对本机已装版本的实测。[MCP Lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#timeouts)允许客户端收到 progress 后选择重新计时，没有要求所有客户端如此。尚未实测 agy 是否发送 progressToken、是否据此重置180秒计时；本桥没有为 ACP 条目写入未经确认的 timeoutSeconds，30秒通知也不构成外部工具不会超时的保证。

## 10. 验证边界

`runtime/tests/bridge-agent-*.test.mjs` 以公开 AgentBackend/AgentSession 合同覆盖会话、订阅、输入和取消的行为；部分用真实 vendor 驱动本地假 ACP 子进程。`bridge-agent-remote-engine.test.mjs` 在提供 DSH_PREFIX 后使用实际 Registry/Cordis/Gateway；未提供时跳过，不算通过。

Dart 的 carrier/AgentChannel 测试验证客户端协议接线。真实 Windows `.cmd`、真实 Agent 登录/恢复、手机资源与实际 Noise/Relay 断线必须分别验证。假后端、正式 Gateway 本地门和真实网络三者不能相互代替；检查没有自动重发时应同时记录请求次数、输入身份、回执与后端事件，而不只检查最终文字是否出现。
