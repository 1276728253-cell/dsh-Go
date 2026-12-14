# 桥 HTTP 契约：错误与能力协商

桥继续使用 `/dsh-go/v1`。认证通过后，`GET /dsh-go/v1/capabilities` 返回协议主版本、桥实现版本和已实现的路由家族；`HEAD` 返回相同响应元数据而不带正文。客户端按 `v` 比较可解析的协议；`bridge` 只供诊断，不能按它推断权限或资源是否存在。

## 响应

```json
{
  "v": 1,
  "bridge": "0.4.0",
  "capabilities": [
    "inventory", "occupancy", "native-ui", "native-stream",
    "native-media", "native-files", "plugin-config", "session-deletion",
    "companion", "companion-prompt-context", "companion-recall", "companion-signals",
    "speech", "exec-hosts", "agent-backends"
  ]
}
```

`bridge` 由桥的 package.json 提供，示例值不是兼容门槛。能力列表为当前实现的固定声明；新增名字可以被旧客户端忽略，已有名字不改变含义。缺少协议响应与 `capabilities: []` 不同：前者是旧桥或无法协商，后者明确没有宣告能力。

| 能力 | 已实现的路由家族 |
|---|---|
| `inventory` | GET/HEAD `/inventory` |
| `occupancy` | POST `/occupancy` |
| `native-ui` | `/contributions`、`/views/...`、`/invoke`、`/assets/...` |
| `native-stream` | WS `/stream`；仍需当前连接 hello/welcome 协商 |
| `native-media` | `/media/...`；仍需有效媒体 lease |
| `native-files` | `/files/{request}/upload`、`/complete`；仍需当前文件选择请求 |
| `plugin-config` | `/plugin-config`、`/plugin-config/{entryId}` |
| `session-deletion` | `/sessions/deletion`、`/sessions/delete` |
| `companion` | companion 状态、events、memories、context、export、screen-lines |
| `companion-prompt-context` | `/companion/prompt-context` |
| `companion-recall` | `/companion/recall` 及 bind/revoke/bindings |
| `companion-signals` | `/companion/signals`、`/companion/signals/stream` |
| `speech` | `/speech`、`/speech/tts`、`/speech/asr` |
| `exec-hosts` | GET/HEAD `/exec-hosts`；WS `/exec-hosts/channel` 还要求本机 App 通道已启用 |
| `agent-backends` | GET/HEAD `/agent-backends`、`/agent-backends/sessions`、`/agent-backends/image`；WS `/agent-backends/channel`；正式 Remote `agentBackends/call`、`agentBackends/watch`、`agentBackends/image` |

能力只说明协议代码存在。删除前必须重新读取 `/sessions/deletion` 并取得 `supported: true`；回忆、signals、媒体与文件继续检查其既有运行状态、用户同意、归属和当前代次。固定列表既不授权删除，也不表示已经启用任何插件。GET 与 HEAD 都走已有 Connection 认证和 Host/Origin 守卫，响应 `Cache-Control: no-store`；其他方法是 405 `method-not-allowed`。

## 外部 Agent 的 Remote 通道

`AgentBackendsApi` 与 `AgentChannel` 在 HTTP 载体上走桥路由，在 Remote 载体上走下面三个 Gateway 端点。三者都只认 `ctx.invocation.peer` 为未撤销的 owner，请求里的身份字段不算数；HTTP、WebSocket 与 Remote 共用插件生命周期内的同一个 hub（`agents/remote.js`）。

| 端点 | wire args | 返回值与副作用 | Dart 分类 |
|---|---|---|---|
| `agentBackends/call` | `{request:{op,...}}` | `{ok:true,result}` 或 `{ok:false,error:{code,message}}`；open、submit、cancel、权限/问题答复及会话控制 | 一次调用；混合读写，不重放 |
| `agentBackends/watch` | `{request:{key}}` | 首项 `{op:"attached",...snapshot,capabilities}`，之后为 `events` / `closed`；只 attach 已存在会话 | 流，不重放 |
| `agentBackends/image` | `{request:{key,id}}` | `{base64}`；只读会话已登记的图片 | 只读；Host 报 `RESPONSE_TOO_LARGE` 后可经 transfer 重读 |

命令校验在 `agents/commands.js`，与 WS 共用（含 `sessions` 与 `close`；`attach` 在 call 上只返回一次快照）。create 缺省目录是主机 home，`~` / `~/...` 由主机展开。Remote 客户端的 open 只执行一次，返回 key 后开 watch，以 watch 首快照作为 `AgentAttachment`，所以 open 与订阅之间的事件也在日志里；watch 失败时会话仍在主机上，之后 attach 即可，不再 open。close 先释放本客户端对该 key 的订阅，其他观察者仍收到 `closed`。断线不重发输入、不换后端。WS 的 `install-progress` 不变；Remote 的 install 只返回最终结果。

每个 watch 未消费的缓冲上限 4MiB，超出以 `watch-overflow` 结束该观察者，会话不受影响，客户端重新 attach。图片沿用 25MiB 原始字节上限，HTTP 与 Remote 共用读取函数；Dart 端在解码前后都核对上限。

`canReachAgentBackends` 只表示本地载体会路由，不表示远端已放行。外部 `ds-harness-remote` Host 要把这三个端点加入 allowlist（watch 归为流），旧 Host 的拒绝原样上抛。

## App 执行主机通道

本机 profile 启用上游 `@deepseek-ai/dsh-client-ui-exec-host` 套件，并将桥配置 `appExecHosts` 设为 `true`，才会把 App 保存的 SSH 电脑登记进上游 `execHosts`。桥默认不开启此通道；远程 DSH 仍沿用上游 SSH config provider。App 使用 `localConnectionProvider` 的 HTTP carrier，目标必须是 loopback；不会随当前选中的远程 DSH 连接发送手机主机列表。Android 与 OHOS 由 `app/lib/app.dart` 自动订阅 `app/lib/state/exec_host_bridge_state.dart` 的通道，iOS 不自动启用。通道随前台生命周期工作：进入 hidden/paused/detached 时关闭 WS 并收尾 App 持有的 SSH 作业，回前台重新握手、同步主机清单，不重放旧命令。OHOS 既有远程连接后台服务不为该通道保活；关闭 SSH 通道不证明远端进程已经退出。

`GET /dsh-go/v1/exec-hosts` 返回 `{v:1,enabled,available,connected,hosts}`。`enabled` 是本机通道配置，`available` 表示本机通道开启且上游注册表服务存在，`connected` 表示 App 通道在线；三者都不表示某台电脑已经连通。每台主机只包含 `id,name,host,port,user,hostKeyType,hostKeyFingerprint,handle`，以及已有的 `phase,error`。执行主机句柄为 `app-ssh-<saved-id>`。原有 `execHostOption/*` 接口负责选择电脑、浏览目录和写入会话工作目录，不增加另一套业务 RPC。

WS `/dsh-go/v1/exec-hosts/channel` 同时要求 Host owner 与 loopback TCP 来源，沿用当前 carrier 认证，不接受 query token。owner 被撤销、桥卸载或通道换代时关闭旧连接。服务器首先发送 `{v:1,type:"ready"}`；App 随后以 `{v:1,type:"hosts",hosts:[...]}` 发送上述七个保存字段，不发送密码、私钥、口令或 attach token。缺少已确认指纹的主机可出现在列表里，但连接前必须回到 App 确认；握手指纹改变时拒绝连接，不自动接受新指纹。

| 消息 | 方向 | 字段与语义 |
|---|---|---|
| `open` / `opened` | 桥→App / App→桥 | `id,hostId,command` / `id`；一个 id 对应一条 SSH exec 通道 |
| `stdin` / `stdout` / `stderr` | stdin 桥→App，其余反向 | `id,seq,data`；data 为 base64，每帧最多 32 KiB 原始字节，各流 seq 从 0 递增 |
| `ack` | 接收方→发送方 | `id,stream,seq`；每流只有一帧未确认，数据进入受背压约束的消费管道后确认 |
| `eof` / `cancel` | 桥→App | `id`；排空已接收输入后关闭 stdin / 取消当前通道，不重放命令 |
| `exit` | App→桥 | `id,code,signal`；stdout、stderr 排空及 SSH session 完成后报告；未知退出码为 null |
| `error` | App→桥 | `id,code,message`；只返回稳定代码与中性文字，不传原始凭据异常 |
| `status` | 桥→App | `hostId,phase,error?`；区分 connecting 与 preparing；SSH exec 打开不等于 daemon 已 ready |

stdin 的 ACK 允许早于整帧发完；发送方逐帧等待 ACK，使 SSH 上传与待处理输入保持有界。ACK 不表示远端进程已经读取。SSH EOF 在排空所有输入后发送，不消耗数据窗口额度。App 报告 SSH 原始退出信号名，桥在官方 subprocess 接缝将标准信号统一成 Node 的 `SIGTERM` 等名字，未知扩展信号保留为 null。

保存地址、用户、端口、指纹变化或删除主机时回收旧通道；断线、应用进入后台及 owner 撤销同样回收。重连只同步主机列表，不重放 open。取消只承诺回收 App 管理的 SSH 通道；不承诺远端自行脱离的后代进程终止。没有收到可观察的结束结果时调用失败，不能伪造 exit 0。上游 SSH provider 的受管 Node、daemon、协议与 hash 校验继续使用官方实现；桥只在该 provider 的公开 subprocess 服务作用域内提供 App 字节传输。

单纯修改显示名不取消正在运行的命令。rc.1 的注册表没有公开的原位改名接口，已有注册的名称在下次 App 通道或注册表服务重挂时刷新；保存列表仍立即使用新名称。更新密码或私钥沿用 App 既有 SSH 语义：下一次认证读取新凭据，已认证连接不因全局账号或模型设置变更而中断。

传输错误码为 `EXEC_HOST_APP_OFFLINE`、`EXEC_HOST_SSH_CONNECT_FAILED`、`EXEC_HOST_SSH_AUTH_FAILED`、`EXEC_HOST_SSH_HOST_KEY_UNTRUSTED`、`EXEC_HOST_SSH_HOST_KEY_CHANGED`、`EXEC_HOST_SSH_CHANNEL_CLOSED`、`EXEC_HOST_SSH_HOST_REMOVED`。上游引导阶段保留自己的错误码。App 的 `execHostBridgeStatusProvider` 按 saved SSH id 提供阶段；最终选择或浏览是否成功仍以上游 RPC 结果为准。

## 外部 Agent 图片

外部后端通道 `/dsh-go/v1/agent-backends/channel` 沿用 owner 鉴权和 `{id,ok,result|error}` 请求回执。图片通过既有 `submit` 传入；纯文字请求的格式和语义不变。

```json
{
  "id": 7,
  "op": "submit",
  "key": "codex/session-id",
  "input": {
    "text": "请描述图片",
    "clientMessageId": "message-id",
    "images": [{"mediaType": "image/png", "base64": "<标准 base64>", "name": "picture.png"}]
  }
}
```

`images` 可省略或为空数组；非空时必须有后端的 `images` 能力。每项的 `mediaType` 与实际图片格式一致，`name` 可省略，最多 256 个字符；base64 使用标准字母表和补齐，不接受 data URL。主机从 PNG/JPEG/GIF/WebP 头部读取宽高，检查 `images.limits` 的类型、数量、单图与总字节、单边与总像素限制。此检查不等于完整解码，不会缩放或修复图片，也不会使用来端提供的主机路径或尺寸。

`open` / `attach` / `capabilities` 返回的 `images` 是桥上的有效限制：单图和一次输入的图片总字节各取后端限额与 **2 MiB** 的较小者，其他限额仍来自后端。2 MiB 是桥的单帧 base64 传输预算，不是后端原始限额。完整 JSON 请求仍受既有 **4 MiB UTF-8** 帧限制，文字、JSON 转义和元数据也计入；客户端必须在发送前控制帧大小。超限不分块、不重发。

主机将已接纳的图片暂存在私有临时目录，并交给后端真实 `ImageRef`。断开通道只 detach，不清除仍可能被后端读取的文件。明确 `accepted:false` 时立即清理该次图片；已接纳或结果不明的文件保留到会话关闭或后端结束。图片仅在该主机进程的 live session 生命周期内有效，不承诺跨主机重启保存。主机被强制结束时，本实现不能运行清理；遗留临时目录是否以及何时回收取决于环境，不提供自动回收保证。

事件里的图片（输入的回显、助手消息、工具结果）一律是 `{id,width,height,mediaType?,name?}` 描述，不含路径或图片数据；字节用 `GET/HEAD /dsh-go/v1/agent-backends/image?key=&id=` 读取（会话已结束或 ID 不在该会话最近记录的 200 张图里为 404 `not-live` / `not-found`，超过 25 MiB 为 413 `too-large`）。后端回显输入时没带图片（ACP）的，桥用该次 `clientMessageId` 对应的已暂存图片补上描述；接纳回执本身不会生成用户消息。

图片输入格式错误为 `bad-image`，类型或能力不支持为 `unsupported`，数量或尺寸超限为 `image-limit`，字节超限为 `image-too-large`。这些拒绝都在占用 `clientMessageId` 和调用后端之前发生；暂存失败或会话在暂存期间关闭则以 `accepted:false` 回执结束，同样不调用后端。

## 外部 Agent 安装

未安装且当前宿主支持安装的后端，其列表行带 `install:{kind,version}`。`install` 命令接受 `backend`；安装进度仍为 `{op:'install-progress',backend,requestId,stage,...}`，最终结果为 `{ok:true}` 或 `{ok:false,tail}`，与通道自身的请求回执分开。相同后端的并发请求共享一次安装和各自的进度订阅，不同后端有独立任务；关闭中枢会取消并等待所有安装任务结算。

| 后端 | 安装范围 | 版本 |
|---|---|---|
| Claude | agents 数据目录内的 Claude Agent SDK，沿用 npm/pnpm 选择 | vendor 公布的 SDK 版本 |
| Codex | `npm install --global @openai/codex`，包含 optional 平台包 | 0.177.4 |
| Pi | 同一次 npm global 安装 Pi 和 pi-acp | `@earendil-works/pi-coding-agent` 1.10.0、`pi-acp` 0.0.36 |
| agy | Linux 上用官方安装脚本，装到 `/usr/local/bin` | `latest`（由脚本决定） |

全局 npm 沿用宿主 prefix、registry、HOME、PATH 和代理环境，不改写用户环境或认证配置。手机 rootfs 的 prefix 是 `/usr/local`，该目录已在启动 PATH；新增包与命令会跨 APK 引擎升级保留，完整重置 rootfs 仍会丢失。只有公共默认 registry 的明确下载失败允许一次 npmmirror 下载尝试；各包作用域的私有 registry、鉴权或 lifecycle 错误不切源。Codex 不省略 optional 依赖。

安装命令成功后再探测一次该后端，探测到才算装好；安装结束会清掉该后端的检测缓存。

agy 从 `https://antigravity.google/cli/install.sh` 下载到临时文件，下载成功后才执行 `bash <file> -d /usr/local/bin`；下载失败不执行、不换来源，结束后删掉临时文件。只在 Linux 上提供；版本由官方脚本决定。

安装成功不等于已登录、沙箱可用或模型请求成功。安装器不自动 open、login、submit，不改 backend/host，不修改用户模型或权限选择。PRoot/tawcroot 中原生二进制、Pi 后续工具下载和真实登录仍需单独验证。

## 外部 Agent 主机登录

`auth` 带 `backend` 时登录宿主上的 CLI，不需要会话；带 `key` 时仍是会话自己的登录。

- Codex：`{op:'auth',backend:'codex',action:'status'}` 跑 `codex login status`，回 `auth:'ok'|'missing'|'unknown'`；环境里有 `OPENAI_API_KEY` / `CODEX_API_KEY` 算 `ok`。`action:'login'` 在未登录时启动一次 `codex login --device-auth`，立即回 `{loginId,state:'starting'}`；之后用 `status` + `loginId` 轮询，识别出官方提示后为 `state:'waiting'`，带 `url`（只会是 `https://auth.openai.com/codex/device`）和 `code`。结束时 `state` 为 `completed`、`failed`、`cancelled` 或 `timed-out`（15 分钟），完成后清掉 Codex 的检测缓存。已登录时 `login` 报 `auth-already-signed-in`（设备登录会先清掉现有登录）；同时只有一个登录，第二个报 `auth-busy`。`cancel` + `loginId` 结束这次登录。
- agy（`backend:'acp:agy'`）：使用短命 `agy acp` 进程执行 ACP v1 认证，不创建会话。`status` 回 `{method:'acp',command:'agy acp',login,auth,methods}`；只有 agent 声明 `agentCapabilities.auth.status` 时才发 `auth/status`，否则 `auth:'unknown'`，不会通过 `authenticate` 或 `session/new` 探测登录。
- 链接和验证码只在内存里，不进会话日志、事件或安装进度。

agy 的 `methods` 为 `[{id,label,kind:'oauth'|'api-key'|'terminal'}]`，`id/label` 来自 ACP 广告的 `id/name`。可由 agent 完成的 `oauth-personal` 标为 `oauth`，`gemini-api-key` 标为 `api-key`；terminal 方法及其他方法标为 `terminal`。这是主机 UI 的呈现分类：例如 `agent-platform` 需要主机上的 ADC/project/location 配置，不表示其 ACP `type` 就是 terminal，也不把 ADC 当作 OAuth。初始化尚未完成时，作业的 `methods` 为 `[]`；初始化后保留本次声明的列表。

`{op:'auth',backend:'acp:agy',action:'login',methodId?}` 立即给出 `{loginId,state:'starting',methodId,methods}`。省略 `methodId` 只选择已声明的 `oauth-personal`，不会自动选第一个方法。显式方法必须被当前进程声明，且允许 agent-owned `authenticate`；terminal/legacy terminal-auth 方法不调用 `authenticate`。不支持的选择使作业以 `error:'auth-method-unsupported'` 失败。只有显式 `force:true` 才尝试退出已有认证：先验证方法和 `agentCapabilities.auth.logout`，再发 wire `logout`，成功后才 `authenticate({methodId})`；缺少能力时作业报 `auth-logout-unsupported`，退出失败不继续登录。普通登录不发 `logout`。

作业通过 `status` + `loginId` 轮询；省略 `loginId` 也会找回当前未完成作业，不再起一个认证进程。`cancel` + `loginId` 取消该作业；取消与 Hub 关闭都会等待已创建的自有子进程实际 `close`。若尚在等凭据 provider、没有子进程，取消可以先完成，迟到 provider 不得启动进程。收到匹配的 `authenticate` 成功响应并收尾后才是 `completed`；仅 CLI 退出码 0 不证明认证成功，取消也不承诺回滚已发生的凭据变化。失败作业返回稳定 `error` 与清理过的有限 `tail`。

状态查询的 `authenticated/not_required` 映射为现有 `auth:'ok'`，`unauthenticated` 映射 `missing`，未知状态映射 `unknown`；其中 `not_required` 不代表某个账号已登录。查询/初始化预算为 10 秒，登录交互预算为 15 分钟，这是 Host 的等待策略，不是 agy 凭据有效期；停止后仍等待子进程收尾。未取得可靠的 ACP 授权链接合同前不返回臆造的 `url/code`，也不进入设备码式的 `waiting`；CLI 的 `login --no-browser` 粘码流程不等于 ACP `authenticate` 或设备码轮询。方法语义参见 [agy ACP 文档](https://antigravity.google/docs/ide/extensions/acp/) 和 [ACP v1 authentication](https://agentclientprotocol.com/protocol/v1/authentication)。

## 外部 Agent API Key

Claude Code 和 Codex 可以不登录账号，改用 API Key（官方，或兼容的第三方地址）；`acp:agy` 支持向子进程提供官方 Gemini Key。owner 在 Agent channel 发：

| op | 输入 | result |
|---|---|---|
| `api-keys` | `backend:'claude'\|'codex'\|'acp:agy'` | `{backend,active:id\|null,keys:[{id,name,baseUrl?,model?,keyTail?}]}` |
| `api-key-save` | `backend,name,key,baseUrl?,model?` | 同上；保存后即为 `active`；Claude/Codex 仍必填 `baseUrl` |
| `api-key-use` | `backend,keyId:id\|null` | 同上；`null` 解除主机 Key 覆盖，使用 CLI 自身环境和登录 |
| `api-key-remove` | `backend,keyId` | 同上 |

参数叫 `keyId` 不叫 `id`：`id` 是 channel 请求自己的。Claude/Codex 的 Key 是 dsh-TUI 的中转渠道：该后端数据目录下 `channels.json` 的一行（`id` 由 `name` 派生，同名覆盖），Key 本身写进 DSH 凭据库 `~/.dsh/.credentials.yaml`（0600，引用名 `CHANNEL_DSH_GO_<后端>_<ID>_TOKEN`，不与 dsh-TUI 自己的渠道共用）。后端每次起进程都读当前渠道，所以只影响之后新开的会话，已开会话保持原样；没有当前渠道时 CLI 用自己的账号登录。切换时清掉记住的模型：Claude Code 的模型写进渠道 env（`ANTHROPIC_MODEL` 与各档位、`CLAUDE_CODE_SUBAGENT_MODEL`），Codex 的写进记住的模型并列进模型表。

`acp:agy` 只接受 `name/key`，非空 `baseUrl/model` 报 `bad-request`。它的 `backends/acp-agy/api-keys.json`（新文件 0600）仅存 `active` 与 `{id,name,tokenRef}`，不使用中转渠道或模型配置；Key 同样存 DSH 凭据库，引用前缀为 `CHANNEL_DSH_GO_ACP_AGY_`。新 ACP 会话、目录查询及主机登录/状态检查进程在启动时读取所选 Key，按 [agy 官方 ACP 文档](https://antigravity.google/docs/ide/extensions/acp/) 注入 `GEMINI_API_KEY`；已有进程保持启动环境。无 active 时保留父进程的 `GEMINI_API_KEY`，所以解除覆盖不等于强制账号登录；已选凭据不可用时拒绝启动；主机登录/状态路径的该错误码为 `api-key-store-failed`。Key 保存/切换本身不调用 `authenticate`，`force` 登录也不移除所选 Key 或父环境。这提供认证材料，不代表已经核实真实 agy 的认证持久性或账单路由。

Key 只上行一次：回执、后端列表和日志都只有末四位 `keyTail`。后端列表的 `claude` / `codex` / `acp:agy` 行在有当前 Key 时带 `apiKey:{id,name}`，列表不读凭据库。Claude/Codex 的地址按适配器规则校验（https，仅 localhost 可 http；不带账号、查询、片段或像 Key 的路径段），不合格报 `api-key-url-invalid`；Key 须为可打印 ASCII，否则 `api-key-invalid`；写不进去报 `api-key-store-failed`；没有该 Key 报 `unknown-api-key`；其他后端报 `unsupported`。

## 外部 Agent 调用 DSH

DSH 桥在 sessionController 可用时将回环端点的 `{url,token}` 以私有文件、临时写入后 rename 的方式发布到 `$DSH_HOME/dsh-go/ask.json`（默认 `~/.dsh/dsh-go/ask.json`）。agent-host 只在开新 agent 进程时读取；不可用则不借出工具。桥自己的 hub 不读此文件，开会话时直接借出同一端点。请求使用 Bearer 与 `{prompt,sessionId?,key,cwd}`；key 是公开 hub key 在当前 host 生命周期内的稳定 MCP 标识；首次打开成功后绑定，关闭再恢复时复用，端点不再根据 agent 生命周期返回410。

`ask_dsh` 单次默认等 150 秒，到点正常返回 `{sessionId,reason:'still-running',text:''}`，MCP 不标 `isError`，提示用该 `session_id` 和空 prompt 再次等待，DSH 继续执行。DSH 桥按该稳定 key 保留未完成问题的 `{sessionId,cursor,requestId}`；空 prompt 命中同一会话时沿原 cursor 续等，并用本次 wait 的游标作为 `throughSeq` 检查 `turn/end`，收到 `idle` / `failed` 后清记录，因此两次调用间已完成的回答仍可读取。真正的 MCP 取消或 HTTP 断开沿现有流程撤回该 requestId 的排队项，找不到则取消会话；自己的等待上限不进入此取消流程。

## 外部 Agent 会话费用

`GET /dsh-go/v1/agent-backends` 的 `live` 列表、channel 的 `list.live`、`open` / `attach` 快照和 `events` 信封都携带 `cost`：没有收到费用报告时为 `null`，否则为公开 `CostReport` 的完整 `{amount,currency,source}`。`amount` 保留原值（含 0 和有限负值），`currency` 保留后端单位，不默认 USD；`source` 为 `backend` 或 `estimate`。客户端应整份替换报告，不把累计金额再次相加；旧主机省略该字段也表示未知。

主机只从当前 live instance 实际接纳的 history 和实时 `turn.end.cost` 取得报告，保留最近一次不同 turn 的报告；缺少 cost 的结束事件不清空已有值。相同 turn 的结束事件按公开 turn 身份只接纳一次，历史与订阅重叠不能让旧报告回退最新值，不按 turn 数字、时间戳或金额大小猜先后。费用状态独立于保留日志上限，attach、detach 和原地对话 reset 不重新记账；关闭后重建的实例从自己的实际 history 开始。此字段不承诺后端没有报告的历史、账单或跨主机重启持久化，也不从 token、context 占用或价格表估算。原始事件保持不变，token 用量仍是各事件的原始字段，未提供会话 token 合计。

## 看屏台词

`POST /dsh-go/v1/companion/screen-lines` 仅接受 Host owner，目标必须是完整伙伴预设的会话。请求为 `{sessionId,id,text,saidAtUtc,source:{provider,model}}`；`id` 沿用手机实际展示时的 `screen:<sessionId>:<uuid>`，时间为原说话时刻的 UTC 毫秒，模型来源取自生成那句台词的实际请求。

引擎按台词 id 去重，在当前轮结束、下一轮读取历史前追加普通 assistant 记录。会话格式需要完整 turn/step 信封；因此每条台词会占一个记录中的轮和步骤，但不会启动模型请求或构造用户消息。原说话时间保存在 `data.saidAtUtc`，日志自身的 `event.time` 仍是实际提交时间。压缩与历史窗口使用原有消息规则。

成功响应为 `{ok:true,status}`，状态是 `appended`、`queued`、`duplicate` 或 `dropped`。队列只在当前引擎进程内，App 单次投递，断线和旧接口失败静默结束，不重放。新 bridge 遇到未安装引擎追加接口时返回 503 `companion/screen-lines-unavailable`。App 不为此另发能力或版本探测。完整模式不再发送临时 `screen` context 事件，原 `screenEvents` 声明移除；轻量模式的本地事件行为保留。

此 HTTP 路由沿用现有 carrier 范围：本机与 SSH 可达。非 HTTP carrier 使用现有 `session/prompt` 的独立类型分支，wire args 为 `{request:{kind:"companion-screen-line",sessionId,id,text,saidAtUtc,source:{provider,model}}}`，不带普通 prompt 的 `requestId`、`mode`、`content`。旧引擎的实际 codec 因缺少这三个必需字段而在 dispatch 前拒绝；不能在合法普通 prompt 上只附加一个屏幕标记，因为旧 codec 会丢弃未知字段、继续接受用户输入。

新分支只接受真实 `ctx.invocation.peer.principal.kind === "owner"`，请求里的 provenance 不授予权限，没有 invocation 的直接内部调用也不视作 owner。HTTP 与 RPC 共用 `dshGoCompanionScreenLines` 服务、完整伙伴 preset 校验和原 Agent 队列。普通 queue/steer prompt 保持原路径。RPC 成功仅返回既有 `{accepted:true}` 作为本次请求的处理确认，不承诺台词已经落盘；旧端拒绝或断线由 App 原有台词投递支路静默结束，不退回用户 prompt 或命令，不跨重连重放。

本仓 Relay carrier 已将该 args 通过原 `harness.remote.call` 信封发送，未增加白名单端点。本地验证覆盖真实 codec、Gateway、SessionController、Agent 与 Dart tunnel；外部 Relay Host 的端到端验证为 **NOT_RUN**。它仍要求外部 Host 把该请求原样送入新版引擎，并提供实际 owner Peer；不能用本仓 fake Host 的行为证明外部插件已经支持。

## 错误形状

桥业务错误使用 `{error:{code,message}}`。已有 `v` 保留；plugin-config 的安全字段路径是 `error.path`。原稳定错误码、HTTP 状态以及 session、companion 的命名空间不改。桥总兜底的未知路由是 404 `route-not-found`；路由内资源缺失继续用原来的 `not-found`、`entry-unavailable` 等码。

客户端先读嵌套 `error`，再兼容旧平铺 `{code,message}`。文本或 HTML 仍映射到 `dsh-go/http-<status>`，不直接把 HTML 当作显示消息。

通用认证拒绝保留原传输形状。桥自身 HTTP 和 stream upgrade 只接受 Host owner；新宿主沿用 WebServer 传入的已认证 Peer，伙伴嵌套路由复用同一身份并继续检查撤销和连接关闭，不重复进入另一个插件的认证服务。使用公开 `connection.admit()` 且已移除旧 `requestRejection()` 的宿主由 WebServer 执行路由认证，inventory 的 `routeGuardMode` 为 `native`；旧宿主继续使用补丁或桥的路由守卫。`routeGuard` 仍由无凭据探针测量。上游 webserver 可在桥之前拒绝，`zzzz-plugin-config-readability.diff` 仍可回答旧平铺的 `host-unavailable` 503；桥自身的 unavailable 响应为嵌套形式。不能把“业务错误统一”解读为反向代理或上游守卫的每个响应都必定具有 `error`。

## 客户端入口与 404

`DshGoApi.readDshGoBridgeCapabilities()` 返回 `DshGoBridgeCapabilities?`。只有无机器码或 `route-not-found` 的 404 返回 null（旧桥/未协商）。非 404、其他机器码、错误 JSON/字段、未知协议主版本都抛出，不缓存成“不支持”。未知整数主版本产生 `dsh-go/unsupported-version`；缺少或不合法的 `v` 是协议错误。未知能力名允许保留，调用方只识别自己使用的名字。

`readDshGoContributions` 的成功 200 校验显式 `v:1`；`previous` 应来自同一桥、同一组 caps 的先前成功读取，304 直接返回该对象，不重复检查已经解析过的主版本。成功不先发能力查询，桥实现版本较高或较低也不改变 v1 的解析。

| contributions 结果 | 行为 |
|---|---|
| 200，`v:1` | 正常返回，无额外协商 |
| 304，已有先前成功读取的 previous | 返回同一 previous 对象，无额外协商 |
| 404，嵌套或平铺的资源码 | 原码抛出，无额外协商 |
| 404，`route-not-found` | 返回 null，无额外协商 |
| 404，无码；能力响应 v1 包含 native-ui | 抛原 HTTP 404，不隐藏实现不一致 |
| 404，无码；能力响应 v1 不含 native-ui | 返回 null，明确未宣告 |
| 404，无码；协商端点也无路由 | 返回 null，保持旧桥降级，含义仍是未协商 |
| 协商中 401/403/5xx、其他结构化404、网络异常、未知主版本 | 实际错误向上传播 |

`ClientInventoryApi.readBridgeInventory()` 对 404 使用同样的顺序，检查的能力名为 `inventory`：先读嵌套错误，再兼容平铺错误；资源码抛为 `client-inventory/<code>`，保留消息、path 和 status；`route-not-found` 直接返回 null；只有无码404才调用上述协商入口。协商明确有 inventory 时抛 `client-inventory/http-404`，无此能力或旧桥未协商时才返回 null。协商自身的错误保持 `dsh-go/...` 或协议/传输异常，不改写成 inventory 不支持。

inventory 成功仍只发一个请求，成功模型保持原有读取方式；其非404 HTTP错误仍是 `client-inventory/http-<status>`。`readClientInventory()` 是尽力聚合接口，boot 与 bridge 这两个可选部分失败时仍降低 tier；它没有把失败保存成“桥不支持”。需要区分资源错误的调用方使用 `readBridgeInventory()`。

占位表的 `bootRev` 是上报页面的 graph，`currentRev` 是桥读取 inventory 时的 graph。合法的插件变更或仍打开的旧页面可以使两者不同；桥保留旧表，同时返回 `occupancy.stale: true`。Dart 的 `BridgeInventory.occupancyStale` 保留该信号；聚合时即使独立的 `GET /` 失败、尚未完成或取得的仍是旧 graph，也不能把它改判为新鲜表。`stale: false` 不覆盖客户端已有的缺表、缺 `bootRev` 或与页面版本不同的判断；旧桥缺省该字段时沿用这些旧判据。该标记只描述这次桥响应的快照，不保证两次 HTTP 读取原子一致，也不增加协商或重试请求。

每次需要探测时重新读取，没有进程级缓存或第二套连接状态机。`timeout` 是每个 HTTP 请求的超时，不是整个方法的共享预算；无码404时最多再做一次能力请求，网络等待最坏接近两倍 `timeout`（默认约16秒）。成功、资源错误与明确路由缺失不增加请求。显式 `route-not-found` 是当前请求的直接路由缺失证据，当前 API 不接收调用方缓存的协商对象。持有其他代次声明的调用方不应据旧声明覆盖当前结果。

## 新旧双向兼容

| 组合 | 行为 |
|---|---|
| 支持嵌套和平铺错误的旧客户端 + 新桥 | 成功体与既有路由保持兼容；新增协商端点不影响旧调用 |
| 新客户端 + 未实现协商端点的 v1 桥 | contributions 的 v1 成功照常；协商端点旧404返回 null；旧平铺错误仍可读取 |
| 新 App + 新桥 | v决定可解析性，列表决定实现是否宣告；资源404不再泛化成旧桥 |
| 新 App + 无桥 Host | 业务端点与协商端点均旧式404时仍可降级；认证/服务器错误不会误报无桥 |
| 新 App + 未支持的主版本 | 抛 `dsh-go/unsupported-version`，不套用v1默认值 |
| 非 HTTP carrier | 原生 API 沿用 `dsh-go/unsupported`，inventory 沿用 `client-inventory/unsupported`；不创建旁路连接 |

contributions 的 HTTP 成功体必须显式携带 `v`；缺少或不合法的值是协议错误。`DshGoContributions.fromJson` 是宽松模型读取器，缺省值不改变 HTTP 合同。plugin-config 客户端先读嵌套 `error`，再兼容平铺字段；服务端无需重复输出平铺别名。

## 缓存与契约验证

协商入口不缓存结果。调用方若缓存协商对象，必须按当前 Host/mux generation 管理失效；不得永久缓存 null，也不得把旧代次的声明用于新连接。

`bridge-http-errors.test.mjs` 使用 loopback HTTP 与模拟 Cordis/Connection，验证能力列表、GET/HEAD 元数据一致、HEAD 无正文、动态权限接口独立以及401/403/503入口。`route-guard.mjs`、`native-bridge.mjs` 覆盖实际 Host 路由契约。Dart fake Host 覆盖旧桥、空能力列表、未知能力、资源404、协商失败、主版本检查和成功读取的请求次数。

## 外部 Agent 交接包

owner 在 `/dsh-go/v1/agent-backends/channel` 发送 `{id,op:"handoff",key}`，成功仍使用 `{id,ok:true,result}`。这是只读操作：从该 live session **当前保留**的事件日志提取结构化事实，不读取主机文件、私人记忆或其他会话，不调用模型，不自动新建目标会话，不自动 submit。调用方应展示包、让用户确认后，自行将确认内容作为目标后端新会话的首条输入。sessionId 不跨后端恢复。

结果固定为 `v:1`、`scope:"retained-session-log"`，`source` 含 `key,backendId,sessionId,eventCount`，以及下表中的数组字段；缺失信息保持空数组。日志可能已经压缩或裁剪，scope 不承诺完整历史。每条事实的 `source` 含保留日志从 0 开始的 `eventIndex`、事件 `type`、存在时的 `seq`；数组内条目再带 `itemIndex`。该索引仅定位本次保留快照，不是永久历史编号。

| 字段 | 提取依据与界限 |
|---|---|
| `goals` | 最新有效 `goal.change.goal` 的 `id,objective,phase,blockedReason?`。`clear` 清除，`round` 不替换目标。不会把用户普通文字猜成目标。 |
| `completed` / `todo` | 最新 `todo.write` 完整快照，保留 `kind:"todo-status",text,status`；completed 状态进前者，其余进后者。这是后端报告的计划状态，不是验证通过。 |
| `decisions` / `constraints` / `userLimits` | 当前中立合同没有一般语义的对应字段，均为空。权限结果、自然语言和工具名不会自动变成目标后端的决策或授权。 |
| `files` | 非 error 的结果 presentation：read.path、files 的明确交付、search 的结果路径、diff 的路径与移动目标。保留类型和出处，路径按报告值复制，不检查文件当前存在或内容。 |
| `changes` | 非 error 的 `tool.result.presentation.card:"diff"`。只复制合同内的 diff 字段；`oldText:null` 保持未知，不解释成空文件。调用阶段的拟议 diff、失败结果都不构成已报告改动。 |
| `verifications` | `kind:"terminal-result"`，保留真实 `exitCode,signal,isError,output`，未知值为 null。只报告进程结算；exitCode 0 不自动等于测试通过。标题与 cwd 可来自精确匹配的前置 terminal call，并以 `callSource` 指出来源。 |
| `userMessages` | 仅 `user.message.source:"user"` 的 text 原文及出处，作为待确认的用户陈述。不会把“测试通过”等用户文字变为验证事实。 |

tool call/result 只按同一 parentCallId、turn、step 和 callId 关联；若调用已不在保留日志内，不补猜标题或 cwd。`session.reset` 清除当前 goal/todo 状态和待关联调用；此前已记录的用户陈述、文件与结算结果仍以各自出处保留，不能据此推断重置后的文件现状。每个数组按原日志与条目顺序输出，不添加当前时间或随机数，不作生成式归纳；同一来源标识和同一日志序列产生相同输出。

injected、system.prompt、compaction 文本、任意 custom/native 数据和未结算流片段不进入包。即使包中包含命令输出或用户原话，它们也只是待确认的源材料；包本身不授予目标后端执行权限。

成功回执按现有通道 **4 MiB UTF-8** 消息上限检查，包括 id 与信封；超限返回 `handoff-too-large`，不暗中截断、不换协议、不发送到其他后端。key 不属于 live session 返回既有 `not-live`。本协议只交付结构化包，不声称客户端的确认界面已实现。

## 自定义 ACP 后端

owner 在 Agent channel 使用以下操作，回执仍为 `{id,ok,result|error}`：

| op | 输入 | result |
|---|---|---|
| `custom-agents` | 无 | `{agents:[{id,label,command,args}]}` |
| `custom-agent-add` | `agent:{label,command,args:string[]}` | `{id,label,command,args}` |
| `custom-agent-remove` | `backend:<自定义后端id>` | `{}` |

id 由主机分配为 `acp:custom-<uuid>`，重启后不变，不能用此接口改写预设。label、command 不可为空，字符串不得含 NUL；参数数组原样交给 ACP 工厂，桥不拼 shell 命令。只存这三个字段，env、凭据、MCP 设置不经此接口。

注册仅保存配置；`custom-agents` 仅读配置。常规后端列表会像预设一样探测命令，并给自定义行带 `custom:true`。检测和新建会话仍执行主机上的外部程序；没有自动提交、协议切换或输入重试。App 编辑界面由调用方实现。

配置保存在 Agent 数据目录的 `custom-acp.json`，中枢串行读写，写临时文件后替换；文件损坏报 `custom-agents-invalid`，不会被空列表覆盖。外部手工编辑在重启后生效。

删除只撤销注册，已运行会话仍可按原 key attach，或以原 sessionId resume 到同一个活进程；不会关闭进程、删除历史或重发输入。之后新建该后端进程报 `unknown-backend`；要结束原会话仍显式使用 `close`。删除不存在或预设 id 报 `unknown-custom-agent`。
