# 独立 Agent 主机：HTTP / WebSocket 契约

`runtime/agent-host/` 提供 `dsh-go-agents`，独立持有外部 Agent 的进程和会话。DSH 是可选对端；未启动 DSH 时，其他后端仍可打开会话。事件顺序、输入登记和取消规则见[主机与观察者](multi-backend-agents.md)。

## 启动、连接与生命周期

`dsh-go-agents serve [--host 127.0.0.1] [--port 0] [--data <dir>]` 只监听指定地址。默认数据目录是 `~/.dsh-go/agents`；启动后 stdout 输出一行 `http://<host>:<port>/?token=<token>`。`--version` 只输出包版本；SIGTERM/SIGINT 先关闭路由、dispose Hub，再退出。

`GET /?token=...` 校验后返回 303 并设置 HttpOnly、SameSite=Strict 的 `dsh-go-agents-auth` cookie。HTTP/WS 接受该 cookie 或 `Authorization: Bearer`；WS 仅接受同源或没有 Origin 的请求。DSH 桥不注册下面的路由，也不提供 `agentBackends/call`、`watch`、`image` Remote 服务；调用方使用独立主机的地址和凭据。

| 入口 | 行为 |
|---|---|
| GET/HEAD `/dsh-go/v1/agent-backends` | 后端检测结果与当前 live 会话 |
| GET/HEAD `/dsh-go/v1/agent-backends/sessions` | 后端保存的会话列表 |
| GET/HEAD `/dsh-go/v1/agent-backends/image` | 当前 live 会话登记的图片字节 |
| WS `/dsh-go/v1/agent-backends/channel` | 既有 op，请求和回执格式保持 `{id,op,...}` / `{id,ok,result\|error}` |

观察者断开只 detach，会话由主机继续持有。重连先 attach 并读取已登记输入的结果，不自动重发输入。`key` 属于此主机内的后端会话，不能把 DSH 或另一个 agent-host 的连接当成同一实例。

## 运行时布局

运行时将包放到 `/opt/dsh-go/agent-host`，`/usr/local/bin/dsh-go-agents` 经 `/opt/node/bin/node` 调用它。包和 shim 属于 engine layer；包源码、版本和 vendor 变化都进入 Android recipe 指纹，manifest 与 runtime.json 记录实际包版本。默认的主机数据目录在引擎升级替换路径之外。

`launch.argv` 仍启动 `dsh web`。调用方须单独启动 agent-host 并保存其启动结果；安装 shim 不会自动启动第二个服务。原生升级白名单须允许 shim 路径，App 的进程托管、连接和退出策略由对应平台接入提供。

## 外部 Agent 图片

外部后端通道 `/dsh-go/v1/agent-backends/channel` 使用主机鉴权和 `{id,ok,result|error}` 请求回执。图片通过既有 `submit` 传入；纯文字请求的格式和语义不变。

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

`open` / `attach` / `capabilities` 返回的 `images` 是主机通道的有效限制：单图和一次输入的图片总字节各取后端限额与 **2 MiB** 的较小者，其他限额仍来自后端。2 MiB 是通道的单帧 base64 传输预算，不是后端原始限额。完整 JSON 请求仍受既有 **4 MiB UTF-8** 帧限制，文字、JSON 转义和元数据也计入；客户端必须在发送前控制帧大小。超限不分块、不重发。

主机将已接纳的图片暂存在私有临时目录，并交给后端真实 `ImageRef`。断开通道只 detach，不清除仍可能被后端读取的文件。明确 `accepted:false` 时立即清理该次图片；已接纳或结果不明的文件保留到会话关闭或后端结束。图片仅在该主机进程的 live session 生命周期内有效，不承诺跨主机重启保存。主机被强制结束时，本实现不能运行清理；遗留临时目录是否以及何时回收取决于环境，不提供自动回收保证。

事件里的图片（输入的回显、助手消息、工具结果）一律是 `{id,width,height,mediaType?,name?}` 描述，不含路径或图片数据；字节用 `GET/HEAD /dsh-go/v1/agent-backends/image?key=&id=` 读取（会话已结束或 ID 不在该会话最近记录的 200 张图里为 404 `not-live` / `not-found`，超过 25 MiB 为 413 `too-large`）。后端回显输入时没带图片（ACP）的，主机用该次 `clientMessageId` 对应的已暂存图片补上描述；接纳回执本身不会生成用户消息。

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
- agy：只能在终端里交互登录。`status` 回 `{method:'paste-code',command:'agy acp --login',requiresTerminal:true,auth:'unknown'}`，`login` 报 `auth-interactive-required`。
- 链接和验证码只在内存里，不进会话日志、事件或安装进度。

## 外部 Agent API Key

Claude Code 和 Codex 可以不登录账号，改用 API Key（官方，或兼容的第三方地址）。owner 在 Agent channel 发：

| op | 输入 | result |
|---|---|---|
| `api-keys` | `backend:'claude'\|'codex'` | `{backend,active:id\|null,keys:[{id,name,baseUrl?,model?,keyTail?}]}` |
| `api-key-save` | `backend,name,baseUrl,key,model?` | 同上；保存后即为 `active` |
| `api-key-use` | `backend,keyId:id\|null` | 同上；`null` 回到账号登录 |
| `api-key-remove` | `backend,keyId` | 同上 |

参数叫 `keyId` 不叫 `id`：`id` 是 channel 请求自己的。一个 Key 就是 dsh-TUI 的中转渠道：该后端数据目录下 `channels.json` 的一行（`id` 由 `name` 派生，同名覆盖），Key 本身写进 DSH 凭据库 `~/.dsh/.credentials.yaml`（0600，引用名 `CHANNEL_DSH_GO_<后端>_<ID>_TOKEN`，不与 dsh-TUI 自己的渠道共用）。后端每次起进程都读当前渠道，所以只影响之后新开的会话，已开会话保持原样；没有当前渠道时 CLI 用自己的账号登录。切换时清掉记住的模型：Claude Code 的模型写进渠道 env（`ANTHROPIC_MODEL` 与各档位、`CLAUDE_CODE_SUBAGENT_MODEL`），Codex 的写进记住的模型并列进模型表。

Key 只上行一次：回执、后端列表和日志都只有末四位 `keyTail`。后端列表的 `claude` / `codex` 行在有当前 Key 时带 `apiKey:{id,name}`，列表不读凭据库。地址按适配器的规则校验（https，仅 localhost 可 http；不带账号、查询、片段或像 Key 的路径段），不合格报 `api-key-url-invalid`；Key 须为可打印 ASCII，否则 `api-key-invalid`；写不进去报 `api-key-store-failed`；没有该 Key 报 `unknown-api-key`；其他后端报 `unsupported`。


## 外部 Agent 调用 DSH

DSH 桥在 sessionController 可用时将回环端点的 `{url,token}` 以私有文件、临时写入后 rename 的方式发布到 `$DSH_HOME/dsh-go/ask.json`（默认 `~/.dsh/dsh-go/ask.json`）。agent-host 只在开新 agent 进程时读取；不可用则不借出工具。请求使用 Bearer 与 `{prompt,sessionId?,key,cwd}`；key 是公开 hub key 在当前 host 生命周期内的稳定 MCP 标识；首次打开成功后绑定，关闭再恢复时复用，端点按 DSH 服务生命周期运行。

`ask_dsh` 单次默认等 150 秒，到点正常返回 `{sessionId,reason:'still-running',text:''}`，MCP 不标 `isError`，提示用该 `session_id` 和空 prompt 再次等待，DSH 继续执行。DSH 桥按该稳定 key 保留未完成问题的 `{sessionId,cursor,requestId}`；空 prompt 命中同一会话时沿原 cursor 续等，并用本次 wait 的游标作为 `throughSeq` 检查 `turn/end`，收到 `idle` / `failed` 后清记录，因此两次调用间已完成的回答仍可读取。真正的 MCP 取消或 HTTP 断开沿现有流程撤回该 requestId 的排队项，找不到则取消会话；自己的等待上限不进入此取消流程。

## 外部 Agent 会话费用

`GET /dsh-go/v1/agent-backends` 的 `live` 列表、channel 的 `list.live`、`open` / `attach` 快照和 `events` 信封都携带 `cost`：没有收到费用报告时为 `null`，否则为公开 `CostReport` 的完整 `{amount,currency,source}`。`amount` 保留原值（含 0 和有限负值），`currency` 保留后端单位，不默认 USD；`source` 为 `backend` 或 `estimate`。客户端应整份替换报告，不把累计金额再次相加；旧主机省略该字段也表示未知。

主机只从当前 live instance 实际接纳的 history 和实时 `turn.end.cost` 取得报告，保留最近一次不同 turn 的报告；缺少 cost 的结束事件不清空已有值。相同 turn 的结束事件按公开 turn 身份只接纳一次，历史与订阅重叠不能让旧报告回退最新值，不按 turn 数字、时间戳或金额大小猜先后。费用状态独立于保留日志上限，attach、detach 和原地对话 reset 不重新记账；关闭后重建的实例从自己的实际 history 开始。此字段不承诺后端没有报告的历史、账单或跨主机重启持久化，也不从 token、context 占用或价格表估算。原始事件保持不变，token 用量仍是各事件的原始字段，未提供会话 token 合计。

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

id 由主机分配为 `acp:custom-<uuid>`，重启后不变，不能用此接口改写预设。label、command 不可为空，字符串不得含 NUL；参数数组原样交给 ACP 工厂，主机不拼 shell 命令。只存这三个字段，env、凭据、MCP 设置不经此接口。

注册仅保存配置；`custom-agents` 仅读配置。常规后端列表会像预设一样探测命令，并给自定义行带 `custom:true`。检测和新建会话仍执行主机上的外部程序；没有自动提交、协议切换或输入重试。App 编辑界面由调用方实现。

配置保存在 Agent 数据目录的 `custom-acp.json`，中枢串行读写，写临时文件后替换；文件损坏报 `custom-agents-invalid`，不会被空列表覆盖。外部手工编辑在重启后生效。

删除只撤销注册，已运行会话仍可按原 key attach，或以原 sessionId resume 到同一个活进程；不会关闭进程、删除历史或重发输入。之后新建该后端进程报 `unknown-backend`；要结束原会话仍显式使用 `close`。删除不存在或预设 id 报 `unknown-custom-agent`。
