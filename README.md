# dsh-ssh

给 DeepSeek Harness 增加「在远程主机上跑命令 / 传文件」的能力。装一次，之后 Agent 就能用
`ssh_exec` 之类的工具操作你在配置里点过名的主机。同一套能力也能作为**独立 MCP 服务端**
给 Claude Desktop、Cursor 等任何支持 MCP 的客户端使用。

- **两种用法**：DSH 插件（Host 工具 + 侧边栏终端 + 设置页）与独立的 MCP stdio 服务端
  （`src/entries/mcp.js`），共用同一套会话、编码和工具实现；MCP 目录可以整体拷贝，配置与程序放在一起。
- **零依赖**：不装任何 npm 包，只用 Node 内置模块 + 系统自带的 OpenSSH 客户端
  （`ssh` / `scp`）。Linux、macOS、Windows 10+ 都能跑。
- **白名单**：只有 `config.hosts` 里声明过的别名能连，别的目的地一律拒绝。
- **不碰 TTY**：密码/口令走 `SSH_ASKPASS`（OpenSSH 8.4+），因此没有终端也能认证；
  密码只出现在子进程环境里，不进 argv、不进日志、不回给模型。
- **中文不乱码**：远端输出按 UTF-8 → GBK 自动解码，Windows 中文主机的 `cmd.exe`
  不需要先 `chcp 65001`；解码在整段字节上做，多字节字符被管道切开也不会碎。
- **常驻会话**：默认每台主机保持一条已认证的登录 shell，连续调用免重复认证，
  `cd` 与环境变量跨调用保留；超时或断开会自动重建，也可用 `fresh: true` 走一次性连接。

## 工具

| 工具                 | 作用                                        | 关键参数                                                                                     |
| ------------------ | ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| `ssh_hosts`        | 列出本 profile 允许的主机与认证方式                    | 无                                                                                        |
| `ssh_exec`         | 在主机上执行一条命令，返回 exit code / stdout / stderr | `host`, `command`, `timeoutMs?`, `fresh?`, `sudo?`, `waitFor?`, `waitSec?`, `waitIntervalSec?` |
| `ssh_upload`       | 本地文件或目录 → 远端                             | `host`, `localPath`, `remotePath`, `mode?`, `chmod?`, `timeoutMs?`                        |
| `ssh_download`     | 远端文件或目录 → 本地（自动建本地目录）                     | `host`, `remotePath`, `localPath`, `mode?`, `timeoutMs?`                                 |
| `ssh_task_start`   | 启动后台任务，立即返回                               | `host`, `id`, `command`, `notify?`, `notifyIntervalSec?`, `watch?`, `watchIntervalSec?` |
| `ssh_task_status`  | 查看任务状态；省略 `id` 则列出该主机全部任务                  | `host`, `id?`                                                                             |
| `ssh_task_log`     | 读取任务日志尾部                                  | `host`, `id`, `lines?`                                                                    |
| `ssh_task_stop`    | 停止正在运行的任务                                 | `host`, `id`                                                                              |
| `ssh_task_remove`  | 删除任务的记录与日志                                | `host`, `id`                                                                              |

任务工具没有超时参数：任务一直运行到命令退出或被 `ssh_task_stop` 停止，这正是把它放到后台的意义。
启动、查询、停止都只花几百毫秒，不需要预算也没有可预算的东西。

参数是严格的：传一个工具不接受的字段会直接报错并列出它接受哪些，而不是悄悄忽略。

单条流输出默认截断到 `maxOutputBytes`（64 KiB），截断会在结果里明确标出。

`ssh_exec` 的结果里有两个额外字段：`via`（`session` 或 `one-shot`）说明这次走的哪条路径，
`stdoutEncoding` / `stderrEncoding`（`utf-8` 或 `gbk`）说明这段输出按什么编码解的。
`ssh_hosts` 的 `session` 字段显示该主机是否已有常驻 shell（`idle` / `running` / 空）。

### 等待条件

`ssh_exec` 的 `waitFor` 让一次调用完成「执行命令，然后等到条件成立」：

```json
{ "host": "5090服务器", "command": "systemctl start nginx",
  "waitFor": "test -f /run/nginx.pid", "waitSec": 30 }
```

循环在主机上执行，因此等待三分钟也只是一次调用、一次往返。条件用主机自己的 shell 写：Linux
与 macOS 写 POSIX 判断，Windows 写 PowerShell 判断（`Test-Path -LiteralPath 'C:\ready'`）。

```mermaid
sequenceDiagram
    participant 模型
    participant 工具
    participant 主机
    模型->>工具: ssh_exec(command, waitFor, waitSec)
    工具->>主机: 执行 command
    主机-->>工具: 命令结果
    工具->>主机: 循环检查 waitFor（在主机内循环）
    主机-->>工具: 条件成立 / 预算用尽
    工具-->>模型: 命令结果 + 等待结果
```

条件未成立时不报错，而是如实说明「等待 N 秒后条件仍未成立」，因为条件迟迟不成立本身是信息，
不是工具故障。条件判断失败（例如路径写错）也不会中断调用。

### 后台任务

超过单次调用时限的命令用后台任务。任务状态存在**主机上**（默认 `~/.dsh-tasks/<id>/`：
`log.txt`、`exit.txt`、`pid.txt`），因此 DSH 重启、插件重载、会话关闭都不会丢失任务：

```mermaid
flowchart LR
    启动[ssh_task_start] --> 主机[主机上的 .dsh-tasks/id]
    主机 --> 日志[log.txt]
    主机 --> 退出码[exit.txt]
    主机 --> 进程号[pid.txt]
    查询[ssh_task_status] --> 主机
    读日志[ssh_task_log] --> 日志
    停止[ssh_task_stop] --> 主机
    删除[ssh_task_remove] --> 主机
```

进程与启动它的连接脱钩：POSIX 用 `setsid` 并令 stdin 指向 `/dev/null`，Windows 用 `start /b`。
退出码由包装脚本自己写入，所以两次查询之间完成的任务仍然报告真实退出码，而不是「进程没了」。

状态有四种，用途不同：

| 状态        | 含义                              |
| --------- | ------------------------------- |
| `running` | 进程仍在，`pid` 有效                   |
| `exited`  | 已结束，`exitCode` 是它自己的退出码         |
| `vanished` | 状态目录还在但进程消失，且没有退出码：主机可能重启过，结果未知 |
| `missing` | 没有这个任务的记录                       |

`vanished` 单独存在是为了不把「进程没了」当成成功。停止任务时 POSIX 会向整个进程组发信号，
避免命令派生的子进程残留。

### 任务结束后回调

`ssh_task_start` 传 `notify` 后，任务结束时会告诉发起本次调用的会话：

```json
{ "host": "5090服务器", "id": "train", "command": "python train.py",
  "notify": "汇报训练准确率" }
```

投递方式取决于会话当时是否正在执行轮次，因为这两件事的代价完全不同。

```mermaid
sequenceDiagram
    participant 会话
    participant 插件
    participant 主机
    会话->>插件: ssh_task_start(id, command, notify)
    插件->>主机: 启动任务
    loop 每 notifyIntervalSec 秒
        插件->>主机: 读取任务状态
    end
    主机-->>插件: exited, exitCode
    alt 会话正在执行轮次
        插件->>插件: 记入待报结果
        会话->>插件: 下一次工具调用
        插件-->>会话: 结果附在该调用的输出之后
    else 会话空闲
        插件->>会话: 投递消息，开启新一轮
    end
```

**会话正在执行轮次时**，消息无法插进去：DSH 会把投递排到当前轮次结束之后，那时工作早已推进。
因此结果记入待报队列，附在该会话下一次任意 SSH 工具调用的输出之后。当前轮次拿到结果，又不会
被打断，也不会多出一轮。

**会话空闲时**，没有可依附的调用，于是投递一条消息开启新一轮。这走 DSH 自身的 `schedule`
服务，因此消息会持久化并唤醒 agent。

检测采用轮询而不是远端反向通知，因为主机没有回到 DSH 的通路。

DSH 给投递加的信封写着「来自用户的定时消息」，它并不知道条目由谁创建。消息正文因此自行声明
来源，读到的 agent 不会把它当成用户下达的指令：

```
后台任务已结束：5090服务器 上的 train
来源：dsh-ssh 的后台任务回调，不是用户的指令。
命令：python train.py
结果：exit=0
下一步：先用 ssh_task_log 读取 train 的日志末尾，再汇报训练准确率。
```

回调和任务的生命周期不同，必须分清：

| | 任务 | 回调 |
| --- | --- | --- |
| 存放在 | 远端主机 | DSH 进程内存 |
| 能活过 DSH 重启 | 是 | 否 |
| 失败时 | 状态仍可查 | 收不到通知 |

因此 `notify` 是尽力送达：任务结束而 DSH 没有运行业务进程时，不会有通知，但任务状态和日志
仍然完整。需要可靠结果时用 `ssh_task_status` 主动查询。

三种无法建立回调的情形会如实写明，而不是静默失效：任务没有启动、当前 profile 没有
`schedule` 服务、调用不在会话中。

### MCP 侧的周期性检查

独立 MCP 服务端运行在 DSH 之外，没有 `schedule` 服务，也无法唤醒客户端：协议里服务端只能
应答调用，`notifications/message` 只写日志，资源更新通知只让客户端缓存失效。所以 MCP 侧改用
`watch`：

```json
{ "host": "5090服务器", "id": "train", "command": "python train.py",
  "watch": true, "watchIntervalSec": 30 }
```

服务端在进程内按间隔检查任务，任务结束后把结果放入待办队列；**下一次任意工具调用**会把这些
结果附在返回内容后面：

```
--- 后台任务已完成 ---
5090服务器 / train：exit=0
  命令：python train.py
  待办：汇报训练准确率
  用 ssh_task_log 读取 train 的日志
```

```mermaid
flowchart LR
    启动[ssh_task_start watch] --> 检查[服务端每 N 秒检查]
    检查 --> 结束{任务结束?}
    结束 -- 否 --> 检查
    结束 -- 是 --> 队列[待办队列]
    队列 --> 下次[下一次 SSH 工具调用附带结果]
```

这是主动轮询，而非推送。区别在于发现时刻：`notify` 在会话空闲时任务一结束就开启新一轮，
会话忙碌时则与 `watch` 一致，附在该会话的下一次工具调用上。之所以如此，是因为 MCP 没有服务端
发起对话的能力，而 DSH 的投递也不会打断正在执行的轮次。

待办结果只存在于服务端进程内，重启即丢；任务的真实状态始终在主机上，可用 `ssh_task_status`
随时查询。

## 常驻会话：免重复认证，保留 cd 与环境变量

一次性 `ssh host <command>` 每次都要重新做 TCP、密钥交换和认证（密码认证通常 1 秒上下），
而且命令之间不保留 `cd` 与环境变量。插件因此默认给每台主机维持一条**已认证的登录 shell**：

- 第一次 `ssh_exec` 建会话，之后同主机的调用直接复用，省掉重复认证。
- `cd /d D:\x`、`set VAR=value` 在后续调用里仍然有效，接近真的登录上去操作。
- `durationMs` 是整次调用的耗时：第一次包含建连与认证，之后通常只剩命令本身的时间。
- Windows 主机跑 `cmd.exe /q`（`/q` 关掉命令回显），Linux / macOS 主机跑默认登录 shell；
  两种情况都用一次性随机标记来切分每次调用的输出与 exit code。
- 会话空闲 `sessionIdleMs`（默认 5 分钟）后自动关闭；插件卸载时全部关闭。
- `ssh_exec` 传 `fresh: true` 可以跳过会话，走一条一次性连接（多行脚本、读 stdin 的
  命令如 `more` / `pause` / `set /p` 用它）。

### 提权：`ssh_exec` 的 `sudo` 参数

Linux 与 macOS 主机上，`ssh_exec` 传 `sudo: true` 即以 root 执行这条命令：

```json
{ "host": "5090服务器", "command": "systemctl restart nginx", "sudo": true }
```

- 密码来源按优先级：`sudoPasswordEnv` → `sudoPasswordFile` → 主机登录 `password`。
- 密码**只经 ssh 的 stdin** 交给 `sudo -S`，不进入命令行、`ps`、侧边栏或调用记录；输出里
  万一出现该密码会被替换成 `[redacted]`。
- 提权调用固定走一次性连接（`via=one-shot`）。常驻会话的 shell 与 sudo 会争抢同一个输入
  流，把密码放在会话里发送会让 shell 读走秘密、sudo 读走后续命令，实测会得到 `exit=127`。
- 命令交给 `sh -c` 执行，所以 `exit`、`cd` 只影响该子 shell，不会关掉主机上的会话。
- Windows 主机传 `sudo: true` 会直接报错：那里的账户本身已是提权的 administrator，再提权需要
  交互式 UAC 确认，无法在无界面 SSH 会话里完成。
- 结果头会标 `[root]`，失败时给出具体原因（密码被拒 / 不在 sudoers / 需要密码但未配置）。

### 连接抖动与 MaxStartups

SSH 服务端可能在**命令执行之前**就断开连接（`kex_exchange_identification`、
`Connection closed by …`、`Exceeded MaxStartups`）。这类失败发生在认证之前，远端什么都没
执行，因此重试是安全的：

- `connectionRetries`（默认 2）控制额外重试次数；只有「连接层失败」且退出码为 255 才重试，
  远端命令自己的非零退出码**不会**被重试。
- 单独的 `kex`/`banner` 抖动按 400ms、800ms 退避；`Exceeded MaxStartups`（sshd 未认证连接
  池被占满）退避更久，因为要等其他会话腾出位置，猛重试只会加剧排队。
- 失败时结果里会多一段 `--- diagnosis ---`，把已知原因翻译成可操作的提示，例如
  MaxStartups 对应「调大服务端 MaxStartups 或关闭闲置会话」，而不是只丢一句 ssh 原文。
- 结果头会标出重试次数（`(retried 2x)`），`attempts` 字段给出实际尝试次数。

实测一台会间歇返回 `Exceeded MaxStartups` 的主机：加索引前 10 次调用成功 4 次，加之后
成功 9 次；剩余失败会明确告诉你是服务端连接池满了。

限制与代价，用之前值得知道：

- **Windows 会话里命令必须单行**；要串多步就用 `&`，或者 `fresh: true` 跑多行脚本。
- 会话内命令**串行执行**（一条 shell 只有一个 stdin），并发的 `ssh_exec` 会排队。
- **超时 = 重置会话**：shell 阻塞在命令里时没法从管道里单独打断它（Windows 没有信号通道），
  所以超时会杀掉整条 `ssh`，下一次调用重新连接，上一轮的 `cd`/变量丢失；结果里
  `timedOut: true`、`sessionReset: true`。
- 不要在会话里跑 `exit` / `logout`，那会关掉 shell；下一次调用会自动重建。
- Win32-OpenSSH **不支持 `ControlMaster` 连接复用**，所以这里复用的是登录 shell，而不是
  SSH 连接池；stdout 与 stderr 仍然各走各的流，只是同属这一条会话。
- 想要旧行为（每条命令一条新连接）就把 `sessionMode` 设成 `off`。

## 中文与编码

Windows 中文主机的 `cmd.exe` 把 `dir`、`type` 这类输出按 **GBK（代码页 936）** 写出来。
`chcp 65001` 改的是控制台代码页，对一个已经按 GBK 写了字节的进程没有补救作用，
所以插件改为自己解码：

- `remoteEncoding: auto`（默认）：先按**严格 UTF-8** 解，失败再按 GBK 解；ASCII 在两种编码
  下相同，因此绝大多数 shell 输出不受影响。
- `remoteEncoding: utf8` / `gbk`：强制指定，适合自动判断不合心意的极端情况。
- 解码在**整段字节**上做，不按 chunk 解，所以中文不会在管道分块处变成 `�`。
- 侧边栏「SSH 终端」里的实时输出用同样的规则增量解码；纯 ASCII 先显示，遇到非 ASCII
  才决定编码，不会先刷一屏乱码再改。
- 结果头会标出实际用的编码，例如 `--- stdout (gbk) ---`，方便确认是不是解对了。

如果某条命令自己切了代码页（例如 `chcp 65001` 后输出 UTF-8），下一次调用的自动判断会
跟着变，因为解码是每次调用独立做的。


## 命令行：`dsh-ssh`

`src/entries/cli.js` 管理同一份 `config/config.json`，不打开窗口、不需要 DSH：

```bash
node src/entries/cli.js list                     # 列出主机（口令脱敏）
node src/entries/cli.js add --name prod --host example.com --user deploy --os linux --auth key
node src/entries/cli.js add --name win  --host 10.0.0.9 --user administrator --os windows \
               --auth password --password-env WIN_PASS
node src/entries/cli.js edit prod --port 2222 --description "线上机"
node src/entries/cli.js show  prod               # 单台主机的 JSON，password 显示为 ***
node src/entries/cli.js remove prod --yes
node src/entries/cli.js test  prod               # 真连一次，跑 ver / uname -a
node src/entries/cli.js exec  prod -- 'df -h'    # 在常驻会话里跑一条命令
node src/entries/cli.js path                     # 打印当前使用的 config.json
node src/entries/cli.js gui                      # 打开下面的 tkinter 窗口
node src/entries/cli.js mcp                      # 前台跑 MCP stdio 服务端
node src/entries/cli.js serve start              # 后台跑 MCP HTTP 服务（见下）
node src/entries/cli.js client add cursor        # 把 HTTP 端点写进客户端配置
```

- **少了参数就提问**：`node src/entries/cli.js add` 不给任何参数时逐项询问（别名、地址、端口、用户、
  系统、认证方式，必要时还有私钥路径或口令来源）。
- **脚本里不会卡住**：stdin 不是终端时，缺少必填项会直接报错并提示该用哪个参数，不会写出
  一台空主机；管道喂答案也支持（`printf 'a\nb\n...' | node src/entries/cli.js add`）。
- 口令可以用 `--password`（明文入库）、`--password-env`、`--password-file` 三种给法；
  切换认证方式为 key 时会自动清掉遗留的 password 字段。
- 写文件是原子的，字段顺序固定，表单之外的字段（如 `extraOptions`、未知顶层键）原样保留。
- 退出码：0 成功，1 失败，2 用法错误——适合脚本判断。

## HTTP 服务：常驻，供多客户端共用

stdio 每次都要由客户端拉起一个进程，而且一个进程只服务一个客户端。`serve` 把同一套工具
跑成**常驻 HTTP 服务**（MCP Streamable HTTP），多个客户端、多次会话共用一个进程，常驻登录
shell 也因此能跨调用复用。

```bash
# 后台启动（脱离当前终端），默认 127.0.0.1:8765/mcp
node src/entries/cli.js serve start
node src/entries/cli.js serve start --port 8765 --token s3cret           # 需要 Authorization: Bearer s3cret
node src/entries/cli.js serve start --host 0.0.0.0 --token-env MY_TOKEN  # 令牌从环境变量读

node src/entries/cli.js serve status        # 运行中? pid / 地址 / 会话数
node src/entries/cli.js serve logs --lines 40
node src/entries/cli.js serve stop
```

- 服务进程分离（detached），关掉终端不影响；记录写在配置旁的 `serve.json`，日志在
  `serve.log`，两者都写在配置文件所在的 `config/`，仍是绿色目录。
- **令牌不落盘**：`--token` 只通过环境变量交给子进程，`serve.json` 只记变量名；
  客户端配置里用 `${DSH_SSH_HTTP_TOKEN}` 占位。
- 端口被占用会**明确失败**（exit 1，日志写明 `EADDRINUSE`），不会假装启动成功。
- 会话空闲 `--session-idle-ms`（默认 30 分钟）后回收；`DELETE /mcp` 立即结束会话。

HTTP 协议面（一个端点搞定全部）：

| 方法 | 作用 |
|---|---|
| `POST /mcp` | JSON-RPC 请求；`initialize` 返回 `Mcp-Session-Id`，后续请求带回该头 |
| `GET /mcp` | SSE 流（本服务不主动推送，仅保活） |
| `DELETE /mcp` | 结束会话 |
| `GET /` | 服务信息（版本、会话数、是否要令牌） |
| `GET /healthz` | 存活探针，`{"ok":true,"sessions":N}` |

不带 `Mcp-Session-Id` 的业务请求会被 400 挡掉（只有 `initialize` 能开新会话），避免误用别人的
会话；批请求（JSON 数组）与 2024-11-05 ~ 2025-06-18 的协议版本都支持。

### 把端点写进客户端配置

```bash
node src/entries/cli.js client show cursor          # 只打印，不改文件
node src/entries/cli.js client add  cursor          # 写入 ~/.cursor/mcp.json
node src/entries/cli.js client add  claude-desktop  # 写入 Claude Desktop 配置
node src/entries/cli.js client add  claude-code     # 写入 ~/.claude.json
node src/entries/cli.js client add  file --file D:/path/mcp.json
```

只改 `mcpServers` 这一个键，其余内容原样保留，并在改动前留一份 `.bak`。要带认证就加
`--token-env DSH_SSH_HTTP_TOKEN`，会写成 `"Authorization": "Bearer ${DSH_SSH_HTTP_TOKEN}"`。

## GUI：tkinter 窗口

不用起服务、不用开浏览器，一个本地窗口，**两个页签**：

```bash
node src/entries/cli.js gui          # 自动找一个带 tkinter 的 Python 启动
python src/gui/app.py    # 或者直接跑脚本
```

**双击即开**：Windows 上双击 `bin/dsh-ssh-gui.vbs`，窗口打开后启动器立即退出，不残留控制台。
`bin/dsh-ssh-gui.cmd` 做同样的事，区别是双击时会有一次短暂的控制台闪现，适合排查启动问题。

`--detach` 是这两者的底层机制：窗口交给独立进程，调用方立刻返回。

```bash
node src/entries/cli.js gui --detach   # 返回一个退出码，窗口在后台打开
```

启动失败时（没有 Python、缺少 tkinter）`bin/dsh-ssh-gui.vbs` 会留一个窗口显示原因，而不是悄无声息
地什么都不发生。

**主机页**：左边是主机表（别名 / 地址 / 认证），右边是选中主机的表单，下面是全局设置。

- 认证方式选「私钥」只显示私钥路径，选「密码」才显示口令块，避免无关字段干扰。
- 口令来源三选一：直接填写（明文，输入框以 `*` 显示）、环境变量、密码文件。
- 「新建 / 删除 / 复制」、`Ctrl+S` 保存；有未保存改动时状态行会标「● 未保存」。
- 「测试连接」会先落盘再用 `src/entries/cli.js test` 后台验证，结果以对话框和状态行显示，不阻塞界面。
- 只改它认识的字段，文件里其余内容（含未知键）原样写回；保存前检查别名非空、不重复、端口合法。

**服务页**：管理上面那个 HTTP 服务，不用记命令。

- 状态灯 + pid + 地址 + 会话数，自动刷新（默认 4 秒，可关）。
- 「启动服务 / 停止服务」；监听地址、端口、访问令牌都能在界面里填，启动失败会直接弹出服务日志。
- 「复制 / 测试」端点；「写入客户端配置…」可选 Cursor / Claude Desktop / Claude Code / 任意文件，
  并预览将写入的 JSON。
- 「记住令牌」默认**不勾选**：勾选才会把令牌明文存进 `config/config.json` 的 `httpServe`，否则只作用于本次运行。

需要 Python 3.8+ 且带 tkinter（Windows 官方安装包默认自带）。没有 GUI 的环境继续用命令行，
两者读写同一份文件。

## 作为 MCP 服务端（Claude Desktop / Cursor / 其他客户端）

插件依赖 DSH 的 Loader 提供配置和工具上下文，离开 DSH 就用不了。`src/entries/mcp.js` 把同一套 SSH
能力按 **MCP stdio** 暴露出来：任何支持 MCP 的客户端都能调用 `ssh_hosts` / `ssh_exec` /
`ssh_upload` / `ssh_download`。它和插件共用 `src/ssh/session.js`、`src/base/encoding.js`、
`src/tools/`，所以常驻会话、GBK 自动解码、超时重置、`fresh` 一次性连接的行为完全一致。

### 绿色目录：配置和程序放在一起

这个目录是可拷贝的：没有安装步骤、没有注册表、默认不往用户目录写配置。MCP 服务端默认读
**程序目录下 `config/config.json`**，所以把整个 `dsh-ssh/` 复制到任意位置、在 `config/`
里放一份 `config.json` 就能跑：

```
dsh-ssh/
├── bin/
│   ├── dsh-ssh / dsh-ssh.cmd         # 命令行启动器（Linux/macOS 与 Windows）
│   └── dsh-ssh-mcp / dsh-ssh-mcp.cmd # MCP 启动器（客户端把 command 指向它）
├── config/
│   ├── config.json          # 你的配置（已 .gitignore，不会进仓库）
│   └── config.example.json  # 模板，复制成 config.json 再改
└── src/...
```

```bash
# 在目录里直接跑
node src/entries/mcp.js
node src/entries/cli.js list
.\bin\dsh-ssh.cmd add --name prod --host example.com --user deploy

# 或者从任何地方指向这个目录
node D:/Tools/dsh-ssh/src/entries/mcp.js

# Windows 上也可以用启动器，客户端把 command 设成它
D:\Tools\dsh-ssh\bin\dsh-ssh-mcp.cmd
```

配置解析顺序：`--config <path>` → `$DSH_SSH_CONFIG` → **程序目录下 `config/config.json`**。
文件是 JSON，字段与插件的 `config` 相同；改文件后下一次调用自动生效（按 mtime 重读），
不用重启 MCP 进程。整个 MCP 链路不依赖 `node_modules`，复制目录 + 一个 Node 就能运行。

只有密码认证会在系统临时目录生成一个**一次性** `askpass` 脚本，进程退出时删除；如果连这个
也不想落在系统临时目录，把 `askpassPath` 指向你自己的 helper（它仍需从 `DSH_SSH_SECRET`
环境变量读口令）。

```json
{
  "hosts": [
    {
      "name": "prod",
      "host": "example.com",
      "port": 22,
      "username": "deploy",
      "os": "linux",
      "auth": "key",
      "identityFile": "~/.ssh/id_ed25519"
    },
    {
      "name": "win",
      "host": "203.0.113.10",
      "username": "administrator",
      "os": "windows",
      "auth": "password",
      "passwordEnv": "DSH_SSH_WIN_PASSWORD"
    }
  ],
  "commandTimeoutMs": 60000,
  "connectTimeoutSec": 15,
  "maxOutputBytes": 65536,
  "remoteEncoding": "auto",
  "sessionMode": "auto",
  "sessionIdleMs": 300000
}
```

密码建议走 `passwordEnv`（在客户端配置里给 MCP 进程注入环境变量）或 `passwordFile`；
直接写 `password` 也能用，但是明文。`hosts`、`auth`、`os`、`extraOptions` 等字段含义与
插件的配置表完全一致。

### 客户端配置

Claude Desktop（`claude_desktop_config.json`）与 Cursor（`.cursor/mcp.json`）形状相同：

```json
{
  "mcpServers": {
    "dsh-ssh": {
      "command": "D:/Tools/dsh-ssh/bin/dsh-ssh-mcp.cmd",
      "args": [],
      "env": { "DSH_SSH_WIN_PASSWORD": "..." }
    }
  }
}
```

`command` 也可以写成 `node`、`args` 写 `["D:/Tools/dsh-ssh/src/entries/mcp.js"]`，效果一样；
Windows 上把 node 写成绝对路径更稳（客户端不一定继承 PATH）。默认配置在程序目录的
`config/config.json`，所以不需要 `--config`；要共用别处的配置再加
`"--config", "D:/shared/ssh-config.json"`。
`env` 里放 `passwordEnv` 引用的变量。

Windows 上把 `command` 换成 `node.exe` 的绝对路径更稳（客户端不一定继承 PATH）。
`bin/dsh-ssh-mcp` 进 PATH 后也可以把 `command` 直接写成它。

### 协议行为

- JSON-RPC 2.0，stdio 换行分帧；stdout 只走协议消息，诊断信息一律进 stderr。
- 支持 `initialize`（2024-11-05 ~ 2025-06-18，认识客户端版本就原样回显）、`ping`、
  `tools/list`、`tools/call`，以及 `notifications/initialized`、`notifications/cancelled`
  （取消会中止对应调用并回收它的 ssh 进程）、`logging/setLevel`。
- 工具执行失败返回 `isError: true` + 文本，不会因为一条命令失败就把服务进程带下去。
- `tools/list` 会带 MCP 注解（`readOnlyHint` / `destructiveHint` / `openWorldHint`），
  客户端可据此决定要不要二次确认。
- 与插件相同的取舍：同一主机的会话命令串行、Windows 会话只接单行命令、超时重置会话、
  读 stdin 的命令用 `fresh: true`。

DSH 自己也可以通过 MCP 客户端插件连接这个服务端（`transport: stdio`），此时会多出一套
`mcp__dsh-ssh__*` 工具；只在 DSH 里用的话，插件本身更直接。

## 在设置面板里配置（推荐）

插件自己注册了一个设置页：**设置 → 左侧「SSH 主机」**。每台主机是一张可折叠的卡片，
卡片内分成「连接」和「认证」两组；改完点「保存这台主机」即写回 profile 的
`cordis.patch.yml` 并立即生效（走 DSH 的 `settings` 服务，带版本冲突检测，不会覆盖你在
别处同时做的修改）。

- 面板与 YAML 是**同一份配置**的两个视图，改哪个都行。
- 密码三种给法，面板里都能填：直接填「密码」（明文存进 profile）、填「密码所在环境变量名」、或填「密码文件路径（0600）」。直接填最省事，但会以明文写入 `cordis.patch.yml`。
- **只显示用得上的字段**：选「私钥」只出私钥路径，选「密码」才出口令来源。
- **就地校验**：别名是否为空或含空白字符、端口范围、私钥是否填写、密码三种给法是否至少有一种，当场标出并禁用保存。
- **别名可以用中文**：除空白字符外不加限制，中文、符号都可以；空白字符会让别名当主机名时无法被 OpenSSH 解析。
- 主机多了以后，卡片标题行显示别名、地址、认证方式、系统类型和待补项数，折叠起来也能一眼看完。
- 这个设置页属于 Client 半区，**改完 client 代码后需要重启一次 `dsh web`** 才会出现。

## 配置（YAML，等价于表单）

插件行由 bundle 插入，你在 profile 的 patch 层覆盖它的 `config`
（`~/.dsh/profiles/<profile>/cordis.patch.yml`）。**同名覆盖是整段替换**，所以把要保留的
字段一起写；没写的字段会用插件默认值。

```yaml
- id: dsh-ssh
  name: dsh-ssh
  config:
    commandTimeoutMs: 60000      # 命令默认超时
    connectTimeoutSec: 15        # TCP/认证连接超时
    maxOutputBytes: 65536        # 每条流( stdout/stderr )的字节上限
    remoteEncoding: auto         # auto | utf8 | gbk（见「中文与编码」）
    sessionMode: auto            # auto（常驻会话）| off（每次新连接）
    sessionIdleMs: 300000        # 常驻 shell 空闲多久关闭
    # sshPath: ssh               # 需要时改绝对路径
    # scpPath: scp
    hosts:
      # 1) 密钥登录（推荐）
      - name: prod
        host: example.com
        port: 22
        username: deploy
        description: 示例：密钥登录的主机
        auth: key
        identityFile: ~/.ssh/id_ed25519
        strictHostKeyChecking: accept-new

      # 2) 密码登录：口令放环境变量，不写进配置文件
      - name: staging
        host: 203.0.113.10                      # RFC 5737 文档专用地址，示例用
        username: root
        auth: password
        passwordEnv: DSH_SSH_STAGING_PASSWORD   # 启动 dsh 前 export
        # passwordFile: ~/.ssh/staging.pass     # 或者放 0600 文件里
```

主机字段：

| 字段 | 默认 | 说明 |
|---|---|---|
| `name` | 必填 | 工具里用的别名；唯一 |
| `host` | 同 `name` | 省略时用别名当主机名，可直接复用 `~/.ssh/config` 里已有的 Host 别名 |
| `port` | `22` | |
| `username` | 交给 ssh 决定 | 省略时用 ssh 自己的解析（含 `~/.ssh/config`） |
| `os` | `auto` | 主机系统类型：`auto`（首次使用时自动探测）、`linux`、`macos`（都是 POSIX shell）、`windows`（cmd.exe）；见下 |
| `auth` | `agent` | `agent`（密钥/ssh-agent/ssh_config 全交给 OpenSSH）、`key`、`password` |
| `identityFile` | — | `auth: key` 时的私钥；带上 `IdentitiesOnly=yes` |
| `password` | — | 直接写密码（**明文保存在 profile 的 `cordis.patch.yml`**，图省事用） |
| `passwordEnv` / `passwordFile` | — | 密码（`auth: password`）或私钥口令（`auth: key`）的来源；与 `password` 三选一，优先级 `password` > `passwordEnv` > `passwordFile` |
| `strictHostKeyChecking` | `accept-new` | `accept-new` / `yes` / `no` / `ask` |
| `knownHostsFile` | ssh 默认 | 想隔离 known_hosts 时指定 |
| `extraOptions` | `[]` | 原样追加 `-o Key=Value`，例如 `ProxyJump=bastion` |
| `connectTimeoutSec` / `commandTimeoutMs` | 继承全局 | 单主机覆盖 |

全局字段：`sshPath` / `scpPath`（默认 `ssh` / `scp`）、`commandTimeoutMs`、`connectTimeoutSec`、
`maxOutputBytes`、`remoteEncoding`、`sessionMode`、`sessionIdleMs`、`askpassPath`、`scpMode`（见下）。

### os：主机系统类型

`os` 有三个取值：

| 取值 | 含义 |
|---|---|
| `auto`（默认） | 首次用到这台主机时自动探测一次，结果记住 |
| `linux` | 明确是 Linux（POSIX shell） |
| `macos` | 明确是 macOS（POSIX shell） |
| `windows` | 明确是 cmd.exe（Windows 自带 OpenSSH 的默认 shell） |

**自动探测**的原理：跑一条 `(uname -s 2>/dev/null || echo NO_UNAME)`。macOS 与 Linux 都有 `uname`，
分别输出 `Darwin` 与 `Linux`；cmd.exe 里没有 `uname`，于是走回退分支输出 `NO_UNAME`
（`2>/dev/null` 在 cmd.exe 里被当成文件名，但 `||` 回退照样执行，探测不会失败）。
三种 shell 下这条命令都是合法语法，输出却各不相同。探测结果按主机缓存，一台主机只探一次；
探测失败时按 `linux` 处理。`ssh_hosts` 会同时返回 `os`（配置值）与 `detectedOs`（已探明的值，
未探时为空）。

`os` 影响两处：

- **命令语法**：`ssh_exec` 的命令原样交给远端 shell，所以 Windows 主机要写 cmd.exe 的命令
  （`dir`、`echo %USERNAME%`、`type a.txt`），Linux 与 macOS 主机写 POSIX 命令（`ls`、`echo $USER`、
  `cat a.txt`）。`&&` 三边都支持。`ssh_hosts` 会返回每台主机的 `os`，据此选语法。
- **权限位**：Windows 没有 POSIX 权限位，`ssh_upload` 传 `chmod` 时会跳过 chmod，并在结果里
  如实写明「未应用（该主机没有权限位）」，而不是执行一条必然失败的 `chmod`。Linux 与 macOS 都有
  权限位，`chmod` 照常执行（`--` 是 POSIX 的结束选项标记，GNU coreutils 与 BSD `chmod` 都接受）。

远端路径在 Windows 主机上按 SFTP 路径解释，`C:/Users/name/file.txt`、`C:\Users\name\file.txt`
与相对路径都可用。

### 目录传输：tar 优先，scp -r 兜底

`ssh_upload` 与 `ssh_download` 都支持目录。模型可以在每次调用时用 `mode` 决定方式：

| `mode`  | 行为                                                          |
| ------- | ----------------------------------------------------------- |
| `auto`  | 默认。主机有 tar 就用 tar，没有就用 `scp -r`，并在结果的 `note` 里说明退回了什么          |
| `tar`   | 始终用 tar 管道；主机没有 tar 时退回 `scp -r`，同样写明                        |
| `scp`   | 始终用 `scp -r`，不探测 tar                                        |

两种方式的落点完全一致：上传到 `/data/x` 得到 `/data/x/<目录名>/…`，下载到本地 `D:\x` 得到
`D:\x\<目录名>\…`。单文件始终走 scp，`mode` 对它无影响。

tar 路径保留权限位、空目录、符号链接和含空格/中文的名字；`scp -r` 会丢掉空目录与权限位，这是回退
时结果里会提示的原因。

**中文文件名必须用 pax 格式**。这是实测踩到的坑：GNU tar 归档里存的是原始字节，Windows 的 bsdtar
解包时按本地代码页解释，`中文.txt` 会变成 `涓枃.txt`。加上 `--format=pax` 后归档内声明 UTF-8，
两侧都能正确还原。bsdtar 与 GNU tar 都支持该格式，所以两端固定使用。

全局配置项 `dirTransfer`（`auto` / `tar` / `scp`）给不带 `mode` 的调用提供默认值，`tarPath` 可指定
本地 tar 可执行文件。

### scpMode：远端路径怎么交给 scp

- `sftp`（默认）：**原样传**。OpenSSH 9+ 的 `scp` 默认走 SFTP 协议，远端路径**不经过远端 shell**，
  空格、单引号、`$` 都是普通字符，天然安全。
- `legacy`：按**远端 shell** 规则加引号。只有在对端/客户端确实走旧版 rcp 协议时（给 scp 加了 `-O`，
  或用 OpenSSH < 9 的老客户端）才需要；在现代客户端上设成 `legacy` 会让引号变成文件名的一部分。

> `ssh_exec` 与会话命令走动的是 ssh 命令行，命令串确实由远端 shell 解释；这两条与 `scpMode` 无关。

改完配置后，Host 插件会通过 Loader 的 patch 层热加载；`ssh_hosts` 可以马上验证读到的内容。

## 跨平台

- 只调用 `ssh` / `scp`，参数以 argv 数组传递、**不经过本地 shell**，所以路径带空格、
  引号都不会被本地 shell 拆坏；Windows 上同样不会走 `cmd.exe`。
- Windows 10+ 自带 OpenSSH 客户端（`ssh.exe` / `scp.exe`），无需额外安装。
  密码认证需要 `SSH_ASKPASS` 指向一个可执行 helper：插件会自动生成一个 `.cmd` 包装；
  若你的 Win32-OpenSSH 拒绝执行 `.cmd`，请改用 `auth: key`/`agent`（推荐），
  或用 `askpassPath` 指到你自己的 helper。
- 远端路径按 `scpMode` 处理：默认（`sftp`）**原样传给 scp**，空格/单引号都安全；
  只有 `scpMode: legacy` 才按远端 shell 规则加引号。本地路径会展开 `~` 并转成绝对路径。
- 认证成功时 OpenSSH 也可能往 stderr 写提示（如后量子告警、known_hosts 提示），
  **判失败只看退出码**。

## 安全边界

- 命令以配置用户的权限在远端真实执行，远端没有任何沙箱；`ssh_exec` 可以改远端文件、
  重启服务、装包。
- 密码/passphrase 只经子进程环境变量传给 `ssh`，askpass 脚本本体不含明文；工具返回值
  与错误信息都不包含密钥。
- `strictHostKeyChecking` 默认 `accept-new`（首次信任，之后校验）。要更严就设 `yes`
  并预先把主机密钥写进 `known_hosts`。
- `~/.ssh` 目录不存在时 ssh 会警告「Failed to add the host to the list of known hosts」，
  但仍能连接；想消掉就先 `mkdir -p ~/.ssh && chmod 700 ~/.ssh`。



## 侧边栏 SSH 终端

模型跑 SSH 命令时，右侧栏可以打开一个 **「SSH 终端」** 页面（右侧栏的「+」→ 选择 SSH 终端），
呈现方式接近真的 ssh 登录上去操作：

```
14:12:03 prod  $ ls -la /srv
               total 12
               drwxr-xr-x 2 root root 4096 ...
14:12:03 prod  ↳ exit 0 · 412ms
```

- 每一行是「时间 + 主机 + 内容」三列，列宽固定，长行换行后仍然对齐在正文列上
- 命令行带主机名与 `$` 提示符，stdout 常规色、stderr 红色、结束行灰色（失败/超时标红）
- 顶部有实时状态点、主机筛选、输出搜索、跟随最新开关，以及复制与清空
- 数据来自 Host 的同源 SSE 端点 `GET /plugins/dsh-ssh/live`（先发快照再发增量，15 秒心跳）
- 只保留最近 800 行且总量不超过 20 万字符；Host 侧保留最近 400 条事件，其中同一命令的
  输出最多占一半，其余留给命令行与结束行
- 单行超过 2000 字符会截断并标注，单条命令的极端输出不会挤掉其他命令的记录
- 断线由浏览器自动重连；重连重放的快照按事件时间跳过，不会重复显示
- 样式只用 `--dsw-alias-*` 主题 token，跟随 DSH 主题，不自带皮肤

## 项目结构

```
dsh-ssh/
├── package.json          # 包清单：入口、资源导出、构建与校验脚本
├── README.md
├── bin/                  # 可执行启动器（无需安装，PATH 可选）
│   ├── dsh-ssh  dsh-ssh.cmd             # 命令行
│   ├── dsh-ssh-mcp  dsh-ssh-mcp.cmd     # MCP 服务端
│   └── dsh-ssh-gui.cmd  dsh-ssh-gui.vbs # 图形窗口
├── config/
│   ├── config.example.json  # 配置模板
│   └── cordis.patch.yml     # bundle 插入的插件行与默认配置
├── dist/
│   └── client.js         # Client 产物：由 scripts/build-client.mjs 生成，随源码提交
├── locale/{en,zh}.json   # 插件在插件管理页的标题/描述
├── assets/icon.svg       # 插件图标
├── scripts/              # 构建与校验：客户端、schema、面板规则、窗口
└── src/
    ├── entries/          # 三个可执行入口
    │   ├── host.js       #   Host 插件入口：只做装配
    │   ├── cli.js        #   命令行入口
    │   └── mcp.js        #   独立 MCP 服务端入口（stdio JSON-RPC）
    ├── base/             # 与远端无关的基础件
    │   ├── process.js    #   子进程：有界输出、超时、取消、进程组回收
    │   ├── encoding.js   #   UTF-8/GBK 自动解码（整段 + 实时增量）
    │   └── retry.js      #   连接重试与失败诊断
    ├── ssh/              # 与远端打交道
    │   ├── openssh.js    #   ssh/scp 参数构造、主机查找
    │   ├── connection.js #   凭据解析 + SSH_ASKPASS helper
    │   ├── remote-run.js #   一次性远程命令
    │   ├── session.js    #   每台主机的常驻登录 shell
    │   ├── sudo.js       #   提权（口令走 ssh 的标准输入）
    │   ├── wait.js       #   条件等待
    │   ├── transfer.js   #   tar 流、scp 回退、目录判定
    │   ├── detect.js     #   远端操作系统探测
    │   └── remote.js     #   OS 相关的命令拼装
    ├── config/           # 配置模型
    │   ├── file.js       #   行配置 -> 规范化后的 hosts + 警告
    │   └── settings.js   #   Config schema（设置面板表单的来源）
    ├── tasks/            # 后台任务
    │   ├── task.js       #   远端任务目录的启动、查看、停止、删除
    │   ├── watch.js      #   周期性检查与待报结果
    │   └── notify.js     #   结束回调：提示词、投递、忙闲判定
    ├── panel/            # 侧栏终端的服务端
    │   ├── live.js       #   有界活动日志
    │   └── route.js      #   同源 SSE 端点
    ├── tools/            # 面向模型的工具
    │   ├── index.js      #   装配：一处列出九个工具，两个入口共用
    │   ├── hosts.js  exec.js  upload.js  download.js
    │   ├── task/         #   start / status / log / stop / remove 与共享支撑
    │   └── support/      #   参数校验、输出 schema、待报结果的附加
    ├── mcp/              # MCP 适配层：复用同一批工具，只换协议与配置来源
    │   └── config.js store.js core.js stdio.js http.js service.js tools.js server.js
    ├── cli/              # 命令行
    │   ├── main.js       #   命令表与分派
    │   ├── args.js  help.js
    │   ├── hosts.js      #   主机编辑、连接探测
    │   ├── serve.js      #   后台服务与客户端注册
    │   ├── gui.js        #   窗口启动（含 --detach）
    │   └── prompt.js     #   行输入 / 隐藏口令输入
    ├── client/           # 客户端源码（打进 dist/client.js）
    │   ├── entry.js      #   装配：注册设置页与侧边栏面板
    │   ├── panel/        #   rows.js（纯行模型）与 page.js（React 页面）
    │   ├── settings/     #   设置页
    │   └── shared.js  css.js  jsx.js
    └── gui/              # tkinter 配置窗口
        ├── app.py        #   窗口本体与入口
        ├── hostform.py   #   主机编辑表单
        ├── widgets.py    #   可滚动容器
        ├── dialogs.py    #   消息对话框
        ├── configfile.py #   读写 config/config.json
        ├── servicectl.py #   服务记录、存活与健康探测
        └── choices.py    #   固定词表与显示标签
```

依赖里只有 `@deepseek-ai/schemastery`（Config schema 用），Transport 仍是系统 OpenSSH。
`esbuild` 只在构建客户端时用到，属开发期依赖。

## 卸载

```
dsh plugin --profile web remove dsh-ssh
```

或从 profile 的 `cordis.patch.yml` 里删掉 `dsh-ssh` 覆盖项、并从
`package.json` 的 `dsh.profile.bundles` 里移除 `dsh-ssh`。
