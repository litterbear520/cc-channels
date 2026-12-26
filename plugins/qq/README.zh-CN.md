# QQ

[English](README.md)

用一个 MCP server 把 QQ 机器人接到你的 Claude Code 上。

机器人在 Direct chat（单聊）或群里收到消息时，MCP server 把它转给 Claude，并提供回复、发图片和文件、撤回消息的工具。Claude 也可以不等消息，主动给已配对 Sender 的 Direct chat 或已登记的群发消息，例如长任务做完时报告结果。工具权限请求也会转到 QQ，可以在手机上批准。

只使用官方 QQ 机器人 API，由本机通过 WebSocket 主动连接 QQ：不需要公网地址、隧道或服务器。

## 前置条件

- [Bun](https://bun.sh)：MCP server 运行在 Bun 上。安装：`curl -fsSL https://bun.sh/install | bash`。已在 Bun 1.4.3 上测试。
- Claude Code，用 claude.ai 账号或 Console API key 登录。通过 Amazon Bedrock、Google Cloud 或 Microsoft Foundry 使用时没有 Channels。已在 Claude Code 2.1.322 上测试。
- 一个 QQ 账号，用来在 QQ 开放平台创建机器人。未认证的个人账号就够。

## 快速配置
> 这是单人 Direct chat 机器人的默认 Pairing 流程。群聊和多人使用见 [ACCESS.zh-CN.md](./ACCESS.zh-CN.md)。

**1. 创建 QQ 机器人。**

登录 [QQ 开放平台](https://q.qq.com)，创建一个机器人。

打开机器人的"开发设置"页。在"事件订阅与回调地址"里，把事件接收方式选为 **WebSocket**。如果控制台要求勾选订阅的事件，勾上单聊消息事件（`C2C_MESSAGE_CREATE`）。

IP 白名单留空，除非你确定本机出口地址。

> 机器人的创建者不需要额外步骤就能和自己的机器人单聊。个人账号的机器人还能被谁联系，由 QQ 限制，当前规则见 QQ 自己的文档。

**2. 复制 AppID 和 AppSecret。**

两个都在同一个"开发设置"页上，第 4 步要用。

**3. 安装插件。**

下面是 Claude Code 命令，先运行 `claude` 进入会话。

添加 marketplace，再安装插件：

```
/plugin marketplace add litterbear520/cc-channels
/plugin install qq@cc-channels
```

依赖在安装插件时按 lockfile 装好，最迟在第一次启动时装好。它不带任何 registry 配置，安装时用的是你自己的 Bun 或 npm 配置，镜像也一样。

**4. 把凭据交给 server。**

```
/qq:configure <AppID> <AppSecret>
```

会把 `QQ_BOT_APP_ID=...` 和 `QQ_BOT_APP_SECRET=...` 写进 `~/.claude/channels/qq/.env`，只有你的账号可读。不带参数的 `/qq:configure` 显示是否已配置，不会打印 AppSecret；`/qq:configure clear` 删除凭据。

> 要在一台机器上跑多个机器人（不同凭据、各自的 allowlist），给每个实例把 `QQ_STATE_DIR` 指到不同目录。

**5. 带 channel 标志重新启动。**

不带这个标志，QQ 消息进不了会话。退出当前会话，重新启动：

```sh
claude --dangerously-load-development-channels plugin:qq@cc-channels
```

Channels 还是研究预览，Claude Code 只加载 Anthropic 名单上的 channel 插件。本插件不在名单上，所以不带标志启动时只会加载它的 skill，不会注册 channel，QQ 消息到不了。这个标志只在交互式会话里有效：用 `-p` 或通过 Agent SDK 时 Claude Code 会忽略它。启动时 Claude Code 会让你确认。

只有这个会话开着的时候才收得到消息。想一直在线，就把它放在一个常驻的终端里。

**6. Pairing。**

保持上一步的 Claude Code 运行，在 QQ 里给机器人发任意一条单聊消息，它会回一个 Pairing 码。机器人没反应时，先确认会话是带标志启动的。然后在 Claude Code 会话里：

```
/qq:access pair <code>
```

机器人会在 QQ 里确认。之后你发的消息就能到达 Claude。

**7. 收紧。**

Pairing 是用来拿到 ID 的。自己进来之后，切到 `allowlist`，陌生人就不会再收到 Pairing 码。可以让 Claude 做，或直接运行 `/qq:access policy allowlist`。

## 访问控制

访问策略、群聊、@ 的处理、skill 命令和 `access.json` 的结构见 **[ACCESS.zh-CN.md](./ACCESS.zh-CN.md)**。

速查：ID 是 QQ 的 **openid**（一长串不透明字符，每个机器人各不相同，不是 QQ 号；QQ 客户端里看不到，所以靠 Pairing 取得）。默认策略是 `pairing`。群需要逐个登记，每个群一个 Pairing 码。

allowlist 上的任何人都能向你的 Claude Code 会话下指令，权限与该会话相同。只给你愿意让他在你终端里打字的人做 Pairing。

## 提供给 Claude 的工具

| 工具 | 用途 |
| --- | --- |
| `reply` | 发到 Direct chat 或群。参数 `chat_id` + `text`；可选 `reply_to`（消息 ID），让回答显示为引用那条消息；可选 `files`（绝对路径）带附件，最多 10 个，每个 25 MB。文字以 Markdown 发送，超过 2000 字符自动拆分。带 `reply_to` 时，第一条消息以纯文本发送并带引用，里面的 Markdown 原样显示，因为电脑 QQ 把带引用的 Markdown 消息显示三遍、带引用的纯文本只显示一遍；QQ 拒收这个引用时，这条消息不带引用再发一次。返回 QQ 确认了的消息的 ID。 |
| `download_attachment` | 按消息 ID 把某条消息的全部附件下载到 `~/.claude/channels/qq/inbox/`，返回文件路径和元数据。 |
| `recall` | 撤回机器人自己发的消息，限发出后两分钟内，且只能撤回 server 本次启动以来发出的。 |

Direct chat 里收到消息后会自动显示"输入中"。QQ 群里没有这个能力。

QQ 不向机器人提供编辑消息、表情回应和查历史的接口，所以没有对应的工具。

## Claude 看到的样子

已配对 Sender 发来的消息，以 `<channel>` 事件的形式进入会话：

```
<channel source="qq" chat_id="…" message_id="…" sender_id="…" ts="2026-11-11T09:00:00+08:00">
跑一下测试，告诉我哪些挂了
</channel>
```

群里来的消息还会带上是谁写的、有没有 @机器人：

```
<channel source="qq" chat_id="group:…" message_id="…" sender_id="…" ts="…" chat_type="group" mentioned="true" user="小明">
构建是被什么弄坏的？
</channel>
```

带图片或文件的消息有 `attachment_count` 和 `attachments`；引用了之前消息的，带 `quoting="true"`，正文开头是以引用块形式出现的被引用文字。Claude 把标签里的 `chat_id` 传给 `reply` 来作答。

被引用消息里的图片和文件，在引用块里写成 `[image]` 或 `[file: report.pdf]`。它们计入 `attachment_count`，在 `attachments` 里排在这条消息自己的附件后面，标着 `quoted:`，和自己的附件一起下载。QQ 随消息把它们发来，SDK 的 `quoteRef` 中间件也是从这里读。QQ 没给下载地址的，写成 `[image] (not downloadable: QQ sent no address)`，不计数，并记一行日志。

## 附件

附件**不会**自动下载。`<channel>` 通知里列出每个附件的名字、类型和大小，Claude 真要用的时候才调用 `download_attachment(chat_id, message_id)`。文件落在 `~/.claude/channels/qq/inbox/`。下载到 25 MB 或超过两分钟就停止。一条消息里有一个附件下载不了时，其余的照样下载，结果里写明哪个失败了。

只能取近期消息的附件，重启之前的取不到：QQ 没有按 ID 取回历史消息的接口，server 把附件引用记在内存里。

语音消息写成 `[voice: …]`，里面是 QQ 语音识别听出的文字（`asr_refer_text`），Claude 不用下载就能看懂。QQ 把这段文字叫作参考结果，可能听错，所以语音消息不能回答权限审批。QQ 没听出文字时，正文是 `(attachment)`。QQ 发来的录音是 SILK 格式，文件名却是 `.amr`；QQ 另外转好了 WAV（`voice_wav_url`）时，附件按 `.wav` 列出和下载，不写大小，因为 QQ 给的大小是 SILK 文件的。WAV 下载不了时，改下 SILK 录音。

发出去的文件里，`.png`、`.jpg`、`.jpeg`、`.gif` 显示为图片，GIF 会动；其他格式作为文件送达。超过 5 MB 的走 QQ 的分片上传，会多花几秒；超过 25 MB 的会被拒绝。状态目录里 inbox 以外的文件（比如 `.env`）永远不会被发出去。

## 权限请求

Claude Code 的某次工具调用需要批准时，请求也会发到每个已配对 Sender 的 Direct chat，下面带“允许”和“拒绝”两个按钮。点其中一个，或者按请求里给出的 ID 回复 `yes <id>` 或 `no <id>`（也可以用 `y` / `n`）。QQ 不接受按钮时，请求以纯文字送达，文字回答照样有效。终端里的提示照常可用，先到的回答生效。单独一个"yes"不会批准任何东西。请求不会发到群里，在群里写的回答、在群里点的按钮都不算数。QQ 不能编辑消息，所以回答过的请求下面按钮还在，再点不会有任何效果。

## 状态目录

server 把状态存在 `~/.claude/channels/qq/`，设了 `QQ_STATE_DIR` 时存在那个目录。里面的文件都只有你的账号可读。

| 文件 | 存什么 |
| --- | --- |
| `.env` | AppID 和 AppSecret，由 `/qq:configure` 写入。 |
| `access.json`、`access.lock`、`approved/` | 访问策略、allowlist、群和配对，见 [ACCESS.zh-CN.md](./ACCESS.zh-CN.md)。 |
| `session.json` | 和 QQ 网关的会话号，以及最后一个事件的序号。重启后 server 接着用这个会话，QQ 就能补发 server 停着时到的消息。QQ 不再接受这个会话时，server 重新登录，换成新会话。文件里记着保管它的 server 的进程号；这个进程还在运行时，别的 Claude Code 会话启动的 server 自己开一个新会话，不动这个文件。同一个会话里重启的 server 最多等 3 秒，等旧的退出。 |
| `recent-message-ids.json` | 最近 1000 条收到的消息的 ID。续上会话后 QQ 再发一次的消息，不会第二次交给会话。只有保管 `session.json` 的 server 写这个文件。 |
| `received.jsonl` | 收件记录：每条交给会话的消息一行，先写这一行再交给会话。一行里有 `message_id`、`chat_id`、`sender_id`、`ts`（QQ 给的时间）、`text`（Claude 看到的正文，含引用的那条）和 `attachments`（附件的名字，被引用消息的附件以 `quoted: ` 开头）。写不进时记一行日志，消息照常交给会话。超过 7 天的行在启动时和每天一次删掉。文件里是 Sender 写的原文，没有加密。 |
| `sent.jsonl` | 发送回执记录：每次向 QQ 发一条消息的请求一行。一行里有 `ts`（UTC 时间）、`delivery`（同一次 `reply` 的每次尝试都相同）、`part`（这次 `reply` 的第几条消息，从 1 起）、`try`（这条消息的第几次尝试）、`chat_type`、`chat_hash`（chat ID 的 SHA-256 的前 12 位十六进制）、`format`（`markdown`、`text` 或 `media`）、`mode`（`passive` 或 `proactive`）；Passive reply 还有 `answering`、`sequence`，在群里还有 `answering_mentioned`；然后是 `quoting` 和 `outcome`（`sent`、`refused`、`unconfirmed` 或 `unknown`）。后面是 QQ 的回应里有的字段：`http_status`、`biz_code`、`message_id`、`ref_idx`、`trace_id`（QQ 的 `x-tps-trace-id`）和 `audit_id`。文件里没有正文，也没有 Sender 和群的 ID。写不进时记一行日志，消息照常发送。超过 7 天的行在启动时和每天一次删掉。 |
| `inbox/` | `download_attachment` 下载的附件。 |

QQ 把一个会话保留多久、多久之内还能续上，还没有用真机器人测过。

## 限制

- **只支持 Direct chat 和群。** 不支持 Guild（QQ 频道）。
- **回复数量受 QQ 限制。** QQ 文档规定：对一条收到的消息，Direct chat 里 60 分钟内最多 4 条 Passive reply（被动回复），群里 60 分钟内最多 5 条。机器人的开发者是群主或管理员的群，QQ 允许 50 条；但 server 分辨不出是哪些群，所以每个群都按 5 条算。限制之内 server 发 Passive reply；超出之后，或者没有可回复的消息时，改发 Proactive message（主动消息）。Direct chat 和群都默认接收 Proactive message，所以 Claude 随时都能给它们发消息。Direct chat 的接收者可以在 QQ 里关掉“允许主动发送消息”，群主也可以在群设置里关掉“机器人主动发言”。QQ 拒收时 Claude 会得知原因；消息不排队，也不重试。
- **发送成功只说明 QQ 收下了，不说明有人看到。** QQ 不提供消息已显示的回执。QQ 的回应没有消息 ID、状态是 201 或 202、带非零的错误码或带 `audit_id` 时，这条消息不报发送成功：Claude 会得知 QQ 没有确认它会显示，消息也不会再发一次。
- **结果不明的消息不会发第二次。** QQ 还没回应连接就断了时，消息可能已经送达也可能没有。不会再发一次，Claude 会得知这一点。
- **预期用法是一个常驻会话。** QQ 会把每条消息发给同一个机器人的所有连接。同一账号下有多个启用了本插件的 Claude Code 会话时，陌生 Sender 可能被回复不止一次，这几个会话还会共用同一个 `received.jsonl` 和 `sent.jsonl`。每个会话照样收到每条消息：重启后只有最先启动的 server 接着用 `session.json` 里的会话，其他 server 各开自己的会话，因为接着用一个会话会把它从正在用的 server 那里拿走。

对真实机器人的实测结果（包括 QQ 没有按文档执行限制的地方）记录在 [docs/research/qq-bot-and-channels.md](../../docs/research/qq-bot-and-channels.md)。

## Orca Bot

同一个 QQ 插件除了接 Claude Code 会话，也可以接一个 Orca Bot。`orca.ts` 保持与 QQ 的连接，通过 `orca agent send` 把收到的消息送进 Bot 的 Home Chat，并在 `127.0.0.1` 上通过 HTTP 提供 Channel 的工具。Orca 把每条消息当作 Bot 主人本人说的话；Bot 正在忙时，新消息排队按顺序处理。

### 配置

按快速配置第 1–2 步创建 QQ 机器人，记下 AppID 和 AppSecret。凭据、allowlist 和日志共用同一个状态目录（`~/.claude/channels/qq/`，设了 `QQ_STATE_DIR` 时用那个目录）。没有 Claude Code 时，以下命令都在 `plugins/qq/` 目录里运行；设了 `QQ_STATE_DIR` 或 `QQ_ORCA_PORT` 的，要和 Channel 用同样的值：

**1. 写入凭据。**

已经用 `/qq:configure` 配过的跳过这一步。

```sh
bun configure.ts set <AppID> <AppSecret>
```

**2. 启动 Channel。**

Bot 名字照 `orca bot list` 显示的写：

```sh
ORCA_BOT=<名字> bun orca.ts
```

**3. 把工具加给 Bot（只加一次）。**

Channel 在本机 `http://127.0.0.1:<端口>/<随机路径>/mcp` 上提供工具，端口默认 `18799`，用 `QQ_ORCA_PORT` 修改。随机路径第一次启动时生成，保存在状态目录的 `orca-tools-path` 文件里，以后不变。打印完整地址：

```sh
ORCA_BOT=<名字> bun orca.ts url
```

在 Orca 里打开这个 Bot 的 Connectors 页，选 **通过 URL 添加**，填入上面的地址；或者在命令行添加：

```sh
orca bot tools add <地址> --name qq --bot <名字>
```

**4. Pairing 并收紧权限。**

在 QQ 里给机器人发一条单聊消息，它会回复一条要在运行这个 Channel 的电脑上、`plugins/qq/` 目录里执行的命令：

```sh
bun access.ts pair <code>
```

配对完成后，把策略切到 `allowlist`，陌生人就不会再收到 Pairing 码：

```sh
bun access.ts policy allowlist
```

其他访问控制命令（`status`、`deny`、`remove`、`group`）同样通过 `bun access.ts` 执行。

### 后台服务

要让 Channel 一直开着，在 macOS 上做成 LaunchAgent，在 Linux 上做成 systemd 用户服务。macOS 上 `launchd` 给任务的 `PATH` 里没有 `/usr/local/bin`，所以用 `ORCA_CLI` 写出 `orca` 的完整路径（一般是 `/usr/local/bin/orca`），`bun` 也写完整路径（`which bun`）。

最小的 LaunchAgent 配置（`~/Library/LaunchAgents/com.cc-channels.qq-orca.plist`）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.cc-channels.qq-orca</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/bun</string>
    <string>/path/to/cc-channels/plugins/qq/orca.ts</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ORCA_BOT</key>
    <string>YOUR_BOT</string>
    <key>ORCA_CLI</key>
    <string>/usr/local/bin/orca</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/YOUR_USER/Library/Logs/qq-orca.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/YOUR_USER/Library/Logs/qq-orca.log</string>
</dict>
</plist>
```

### 消息与工具

消息以普通消息的形式出现在 Bot 的 Home Chat 里：先是一行粗体，写从哪里来（**QQ 私聊**，或群里写的人的名字加 **QQ 群**），然后是一个 HTML 注释，最后是正文。注释里是与 Claude Code 方式相同的 `<channel source="qq" chat_id="…" message_id="…" sender_id="…" ts="…">` 标签。群消息同样带 `chat_type`、`mentioned` 和 `user`，附件和引用属性也与上文相同。注释里还提醒 Bot 用最后一句回答。Orca 不显示 HTML 注释，所以你在聊天里看到的是每条消息从哪里来、说了什么，Bot 照样读得到标签。标签不能放在最前面：Orca 会把以 `<channel source=` 开头的聊天消息当成 Claude Code 自己的 Channel 通知藏起来。

Bot 看到的工具名带 `qq_` 前缀：`qq_reply`、`qq_recall`、`qq_download_attachment`，参数与 `reply`、`recall`、`download_attachment` 一样。

Channel 替 Bot 发的回答，只在它回答的那条消息已经不是聊天里最后一条时才引用它：那条消息之后又来了消息，或之后往这个聊天发过消息。回答的是最后一条消息时不带引用，按 Markdown 发。带引用的回答按纯文本发，因为 QQ 只能在纯文本消息里引用；QQ 不接受引用时，回答照样发出，只是不带引用。在群里，只有 QQ 把整个群的消息都发给 Channel 时，Channel 才看得到每一条：群主在 QQ 里打开“接收全部消息”以后，每条消息都以 `GROUP_MESSAGE_CREATE` 到达，@ 机器人的也一样。没有打开时，群里的回答一律带引用，因为中间可能有别人说过话。`qq_reply` 也照这条：`reply_to` 指的那条消息之后聊天里没有别的消息时，不带引用发出，工具的结果会写明。Bot 为一条 QQ 消息派出的 Worker 报告后，Bot 用 `qq_reply` 发结果，`reply_to` 设成那条消息，所以只要中间隔着别的消息（例如 Bot 的确认），结果就引用它。每条消息的注释都会提醒 Bot。`reply_to` 指向别的消息的 `qq_reply` 不算 Bot 对当前这条消息的回答，所以当前这条的回答照样发出。

一条消息只有 `停止`、`停` 或 `/stop` 时，不交给 Bot，而是像 Orca 聊天里的停止按钮那样，停下 Bot 正在做的这一轮。聊天里会收到“已叫停 Bot 正在做的这一轮。”；没有在做的事时是“Bot 现在没有在做的事。”；Orca 没接受时是“没能叫停 Bot，请到 Orca 里点停止。”。被叫停的这一轮不再发别的话。Orca 的命令行没有停止命令，所以 Channel 通过 Orca 本机的 runtime socket 发这个请求，socket 的位置写在 `orca-runtime.json` 里（macOS 在 `~/Library/Application Support/orca/`，Linux 在 `~/.config/orca/`；用 `ORCA_RUNTIME_FILE` 可以改用别的文件）。这是 Orca 自己内部用的接口，没有文档，Orca 升级后可能会变；变了的话，叫停会失败，并收到上面那句提示。

Channel 重启后，会接着等重启前还没结束的那几轮，照常把回答发出去。这些轮次记在状态目录的 `orca-turns.json` 里。Bot 每次用 `qq_reply` 给一个聊天发消息的时间记在 `orca-replies.json` 里，所以重启前 Bot 已经用工具回答过的那一轮，重启后不会再发一次。问不到 Orca 时（例如 Orca 还没启动），这一轮留到下次启动再等；超过一天的不再等。重启后发出的回答不带引用，因为引用要用的信息只存在内存里。Channel 停着时到的消息，等重启后 QQ 补发时再交给 Bot。

和 Claude Code 里不同，一条消息的图片和文件会先下载好再转给 Bot，标签的 `attachment_paths` 写着它们存在哪里，Bot 不用调工具就能读。QQ 已转成文字的语音消息按文字转过去，录音要 Bot 要的时候才下载。附件下载不了时，Bot 调 `qq_download_attachment`，结果里写明原因。消息仍按到达的顺序交给 Bot。

Bot 回答一条消息时，把回答写成这一轮的最后一句（在最后一次调工具之后），所以回答在 Home Chat 里也看得到。Channel 把这最后一句发到 QQ；最后一句是 `NO_REPLY` 或以它结尾（这是 Orca 让 Bot 不说话的标记）时，什么都不发。Bot 只在发图片和文件、引用消息或给别的聊天发消息时才用 `qq_reply`。这样给一个聊天发过回答以后，它的最后一句就不再发到那里，工具的结果会提醒它把同样的话写成最后一句，好让回答在 Home Chat 里也看得到。一轮结束时最后一次调工具之后什么都没写，Channel 会像 Orca 自带的连接器那样，在 Home Chat 里请 Bot 再写一次回答，只问一次；仍然没写，或这次请求交不到 Bot，Sender 会收到“Bot 这一轮没有写出回答，请到 Orca 里看。”。这一轮失败时，Sender 会收到“这条消息没有处理完（<原因>），请稍后再发一次。”。这一轮做的事太多、那条消息已经不在 `orca agent read` 返回的最近 100 条里时，Channel 分不出哪一句是回答，改发“这一轮做的事太多，回答没能转回 QQ，请到 Orca 里看。”。Orca 不收消息时（例如 Bot 已暂停或 Orca 没在运行），Channel 共试 4 次，中间分别等 2、5、15 秒，仍不行就给 Sender 发“这条消息没能交给 Bot，请稍后再发一次。”。

### 差异与限制

- **放进来的人都以主人的身份说话。** Orca 把 Channel 交过去的每条消息都当作 Bot 主人本人说的话，所以只给你愿意让他以你的身份使用这个 Bot 的人做 Pairing；群里所有人都符合这一点时，才把群对所有成员开放。
- **不转发权限请求。** Bot 的权限由 Orca 的设置决定，`yes <id>` 这类文字会当作普通消息交给 Bot。
- **一个 QQ 机器人只接一边。** QQ 会把每条消息发给同一个机器人的所有连接，不要把同一个 QQ 机器人同时接到 Claude Code 会话和 Orca Bot 上。
- **实测环境。** 在 macOS 上的 Orca 1.4.313、跑在 Antigravity（Gemini 4 Neon）上的 Bot 测过：工具调用正常，中文和表情原样到达，Bot 能按文件路径看图。

## 排查

- **机器人没反应，或者只会回 Pairing 码。** 会话不是带标志启动的，或者已经退出。不带标志时 server 照样启动并连上 QQ，但它转来的消息都被 Claude Code 丢掉。只有启动时的"Channels (experimental)"提示里出现 `plugin:qq@cc-channels`，channel 才算加载了。
- **会话提示 QQ 拒绝了凭据。** 重新运行 `/qq:configure <AppID> <AppSecret>`，然后重启 Claude Code：server 只在启动时读取凭据。
- **报了发送成功，Sender 却没看到。** 按时间或 `message_id` 在 `sent.jsonl` 里找到那一行。QQ 客服可以凭 `trace_id`、`message_id` 和时间查这次请求；时间按文件里的写成 UTC。
- **需要看连接事件。** 用 `QQ_CHANNEL_TRACE=1` 启动，例行的连接和重连会写进 server 的日志。
