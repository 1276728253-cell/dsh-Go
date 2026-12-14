# dsh-go-agent-host

DSH Go 的独立外部 agent 主机，常驻管理 Claude Code、Codex 和 ACP 会话。
观察者断开只取消订阅，会话继续运行；重新连接后可以附着到同一会话。
运行需要 Node.js 22 或更新版本，包本身没有 npm 运行时依赖。

## 安装和启动

```sh
npm install -g dsh-go-agent-host
dsh-go-agents --version
dsh-go-agents serve
```

默认只监听 `127.0.0.1`，端口由系统分配，数据存放在 `~/.dsh-go/agents`。
可以显式指定监听地址、端口和数据目录：

```sh
dsh-go-agents serve --host 127.0.0.1 --port 0 --data /path/to/agents
```

启动后 stdout 输出一行 `http://127.0.0.1:<port>/?token=<token>`，供本机或 SSH
引导读取。每次启动生成新令牌。该地址属于登录凭据，不应写入共享日志。
SIGTERM 和 SIGINT 会关闭连接、释放会话及后端进程，再退出。

自定义后端配置保存在 host 数据目录，重启后保留。各 CLI 的登录凭据仍由
对应 CLI 自己保存，`--data` 不改变它们的凭据目录；host 重启不会自动重新登录。

## 连接

访问启动 URL 会返回 303，并设置 HttpOnly cookie `dsh-go-agents-auth`。
HTTP 和 WebSocket 同时支持该 cookie 或 `Authorization: Bearer <token>`。
WebSocket 接受同源或没有 Origin 的请求；SSH 客户端使用自己的端口转发地址。

接口为 `/dsh-go/v1/agent-backends`，会话目录与图片分别在 `/sessions`、`/image`，
WebSocket 在 `/channel`。channel 首帧为 `{op:'ready',v:1}`，操作和事件沿用
DSH Go 的外部 agent 协议。输入不会自动重发。

agent-host 可以在没有安装或启动 DSH 的主机上独立使用。DSH 是可选对端，
不负责 agent-host 的启动、鉴权或数据目录。

## 诊断日志

后端 debug/warn/stderr 和安装输出沿用 `diagnostics.js` 去除已知密钥格式、
URL 路径及查询，异步写入数据目录的 `logs/agent-host.log`；原 stderr 仍保留
脱敏文本。新日志文件按 0600 创建。每个文件按 2 MiB 轮转，只留一个 `.1`
副本；待写记录也限 2 MiB，超额的新记录及单条超大 UTF-8 记录整条丢弃，
以计数提示。正常关闭在会话与安装清理后写完已接纳的日志；
写入失败只在 stderr 报错误码并停用本次文件写入，不影响服务或安装。
没有跨进程共用目录的轮转协调，也不保证
SIGKILL 或断电前的最后记录已经落盘。启动 URL 仅按原约定输出到 stdout。

## 可选的 DSH 对端

每次打开新的 agent 进程时，host 读取 `$DSH_HOME/dsh-go/ask.json`；未设置
`DSH_HOME` 时使用 `~/.dsh/dsh-go/ask.json`。描述文件由 DSH 的桥发布，只有
`url` 和 `token`。读取不到可用描述时，会话仍正常打开。

读到描述的新会话获得 stdio MCP 服务 `dsh`，工具为 `ask_dsh`。DSH 可以晚于
agent-host 启动；之后新开的会话会发现它，已经运行的会话保持原来的工具配置。
同一 Hub 会话的调用依次执行，并默认续用 DSH 会话。关闭后在同一个 host
进程中恢复该会话，会保留这项关联和未完成问题的等待位置。MCP 使用提前
分配、随后绑定到公开 hub key 的稳定标识；它不随每次恢复更换。host 重启
后不保留这张内存映射。

每次调用默认等待 150 秒；仍在执行时返回 `still-running`，使用返回的
`session_id` 和空 prompt 继续等待。真正取消工具或关闭 MCP 输入才撤回工作。
发现文件对应一个 DSH 主机；同一 `DSH_HOME` 中多个 DSH 进程的并发更替
没有协调协议。

## 后端来源

`lib/vendor/agent-backends` 来自
[dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI) 的打包产物，来源提交与摘要在
随包的 `manifest.json` 中。更新通过仓库的 `runtime/lib/vendor-agent-backends.mjs`
生成；Claude SDK 由安装操作独立安装到数据目录。
