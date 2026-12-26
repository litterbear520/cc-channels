# QQ

[简体中文](README.zh-CN.md)

Connect a QQ bot to your Claude Code with an MCP server.

When the bot receives a message in a Direct chat or a group, the MCP server forwards it to Claude and provides tools to reply, send images and files, and take a message back. Claude can also write first, without waiting for a message, to the Direct chat of a paired Sender or to a registered group, for example when a long task finishes. Tool permission prompts are relayed to QQ too, so you can approve them from your phone.

It uses only the official QQ Bot API, and dials out to QQ over WebSocket: you need no public URL, tunnel, or server.

## Prerequisites

- [Bun](https://bun.sh) — the MCP server runs on Bun. Install with `curl -fsSL https://bun.sh/install | bash`. Tested with Bun 1.4.3.
- Claude Code, signed in with claude.ai or a Console API key. Channels are not available through Amazon Bedrock, Google Cloud, or Microsoft Foundry. Tested with Claude Code 2.1.322.
- A QQ account, to create a bot on the QQ open platform. An unverified individual account is enough.

## Quick Setup
> Default Pairing flow for a single-user Direct chat bot. See [ACCESS.md](./ACCESS.md) for groups and multi-user setups.

**1. Create a QQ bot.**

Sign in to the [QQ open platform](https://q.qq.com) and create a bot (机器人).

Open the bot's 开发设置 page. Under 事件订阅与回调地址, choose **WebSocket** as the way events are delivered. If the console lists events to subscribe to, include the Direct chat message event (单聊消息, `C2C_MESSAGE_CREATE`).

Leave the IP allowlist (IP 白名单) empty unless you know the address your machine connects from.

> The bot's creator can open a Direct chat with their own bot with no further step. QQ limits who else can message a bot owned by an individual; see QQ's own documentation for the current rules.

**2. Copy the AppID and AppSecret.**

Both are on the same 开发设置 page. Hold onto them for step 4.

**3. Install the plugin.**

These are Claude Code commands — run `claude` to start a session first.

Add the marketplace, then install the plugin:

```
/plugin marketplace add litterbear520/cc-channels
/plugin install qq@cc-channels
```

The plugin's dependencies are installed from its lockfile when the plugin is installed, or at the latest the first time it starts. It ships no registry configuration, so the install follows your own Bun or npm configuration, mirror included.

**4. Give the server the credentials.**

```
/qq:configure <AppID> <AppSecret>
```

Writes `QQ_BOT_APP_ID=...` and `QQ_BOT_APP_SECRET=...` to `~/.claude/channels/qq/.env`, readable by your account only. `/qq:configure` with no arguments shows whether credentials are set, without printing the AppSecret; `/qq:configure clear` removes them.

> To run multiple bots on one machine (different credentials, separate allowlists), point `QQ_STATE_DIR` at a different directory per instance.

**5. Relaunch with the channel flag.**

Without this no QQ message reaches your session — exit it and start a new one:

```sh
claude --dangerously-load-development-channels plugin:qq@cc-channels
```

Channels are a research preview, and Claude Code loads only the channel plugins on Anthropic's allowlist. This plugin is not on that list, so a start without the flag loads its skills but does not register the channel, and no QQ message arrives. The flag works in interactive sessions only: with `-p` or through the Agent SDK, Claude Code ignores it. Claude Code asks you to confirm it at startup.

Messages arrive only while that session is open. To stay reachable, keep it running in a persistent terminal.

**6. Pair.**

With Claude Code running from the previous step, send your bot any message in a QQ Direct chat — it replies with a Pairing code. If the bot doesn't respond, make sure your session is running with the flag. In your Claude Code session:

```
/qq:access pair <code>
```

The bot confirms in QQ. Your next message reaches the assistant.

**7. Lock it down.**

Pairing is for capturing IDs. Once you're in, switch to `allowlist` so strangers don't get pairing-code replies. Ask Claude to do it, or `/qq:access policy allowlist` directly.

## Access control

See **[ACCESS.md](./ACCESS.md)** for the access policies, groups, mention handling, skill commands, and the `access.json` schema.

Quick reference: IDs are QQ **openids** (long opaque strings, unique to this bot, not QQ numbers — QQ shows them nowhere in its client, so pairing captures them). Default policy is `pairing`. Groups are opt-in, one Pairing code per group.

Anyone on the allowlist can give your Claude Code session instructions, with whatever permissions that session has. Pair only people you would let type into your terminal.

## Tools exposed to the assistant

| Tool | Purpose |
| --- | --- |
| `reply` | Send to a Direct chat or a group. Takes `chat_id` + `text`, optionally `reply_to` (message ID) to show the answer as quoting that message and `files` (absolute paths) for attachments — max 10 files, 25 MB each. Text is sent as Markdown and auto-chunked at 2000 characters. With `reply_to`, the first message goes out as plain text, its Markdown shown as written, because desktop QQ shows a Markdown message that quotes another three times over and a plain-text one once; when QQ refuses the quote, that message is sent again without it. Returns the IDs of the messages QQ confirmed. |
| `download_attachment` | Download all attachments from a specific message by ID to `~/.claude/channels/qq/inbox/`. Returns file paths + metadata. |
| `recall` | Take back a message the bot sent, within two minutes of sending it. Only works on messages sent since the server last started. |

Inbound Direct chat messages trigger a typing status automatically. QQ has none in groups.

QQ offers a bot no way to edit a message, add a reaction, or look up history, so there are no tools for those.

## What Claude sees

A message from a paired Sender arrives in the session as a `<channel>` event:

```
<channel source="qq" chat_id="…" message_id="…" sender_id="…" ts="2026-11-11T09:00:00+08:00">
run the tests and tell me what failed
</channel>
```

One from a group also says who wrote it and whether the bot was mentioned:

```
<channel source="qq" chat_id="group:…" message_id="…" sender_id="…" ts="…" chat_type="group" mentioned="true" user="Alice">
what broke the build?
</channel>
```

A message with images or files carries `attachment_count` and `attachments`; one that quotes an earlier message carries `quoting="true"` and begins with the quoted text as a block quote. Claude answers by passing the tag's `chat_id` to `reply`.

The images and files of a quoted message stand in the block quote as `[image]` or `[file: report.pdf]`. They count in `attachment_count`, are listed in `attachments` after the message's own with a `quoted:` mark, and download with them. QQ sends them with the message, as the SDK's `quoteRef` middleware reads them. One that QQ sends without an address reads `[image] (not downloadable: QQ sent no address)`, is not counted, and is logged.

## Attachments

Attachments are **not** auto-downloaded. The `<channel>` notification lists each attachment's name, type, and size — the assistant calls `download_attachment(chat_id, message_id)` when it actually wants the file. Downloads land in `~/.claude/channels/qq/inbox/`. A download stops at 25 MB or after two minutes. When one attachment of a message cannot be downloaded, the others still are, and the result names the one that failed.

Only recent messages can be fetched this way, and none from before a restart: QQ cannot be asked for a past message, so the server keeps the attachment references in memory.

A voice message reads as `[voice: …]` with the text QQ's speech recognition heard in it (`asr_refer_text`), so Claude can follow it without downloading anything. QQ calls that text a reference result, and it can be wrong, so a voice message never answers a permission prompt. When QQ heard nothing, the message reads `(attachment)`. QQ sends the recording in SILK under an `.amr` name; when QQ also converted it to WAV (`voice_wav_url`), it is listed and downloaded as `.wav`, without QQ's size, which is that of the SILK file. When the WAV cannot be downloaded, the SILK recording is downloaded instead.

Outbound, a `.png`, `.jpg`, `.jpeg` or `.gif` is shown as an image, a GIF animated; anything else arrives as a file. A file over 5 MB goes through QQ's chunked upload, which takes a few seconds longer; one over 25 MB is refused. Files in the state directory other than the inbox, such as `.env`, are never sent.

## Permission prompts

When Claude Code needs approval for a tool call, the prompt is also sent to the Direct chat of every paired Sender, with an 允许 (allow) and a 拒绝 (deny) button under it. Press one, or answer `yes <id>` or `no <id>` (or `y` / `n`) with the ID shown in the prompt. Where QQ does not take the buttons, the prompt arrives as plain text and the written answer still works. The terminal prompt keeps working, and whichever answer comes first wins. A bare "yes" approves nothing. Prompts are never sent to a group, and neither an answer written in a group nor a button pressed there is taken as one. QQ cannot edit a message, so the buttons stay under a prompt that has been answered; pressing one then does nothing.

## State directory

The server keeps its state in `~/.claude/channels/qq/`, or in `QQ_STATE_DIR` when that is set. Every file in it is readable by your account only.

| File | What it holds |
| --- | --- |
| `.env` | The AppID and AppSecret, written by `/qq:configure`. |
| `access.json`, `access.lock`, `approved/` | The access policy, the allowlist, the groups and the Pairings; see [ACCESS.md](./ACCESS.md). |
| `session.json` | The gateway session with QQ and the number of its last event. After a restart the server resumes this gateway session, so QQ can deliver the messages that arrived while the server was down. When QQ no longer takes it back, the server starts a new one and the file is replaced. The file names the process of the server that keeps it; while that process runs, a server started by another Claude Code session starts a gateway session of its own and leaves the file alone. A server restarted in the same session waits up to 3 seconds for the old one to exit. |
| `recent-message-ids.json` | The IDs of the last 1000 inbound messages. A message that QQ delivers again after a resume is not passed on a second time. Only the server that keeps `session.json` writes it. |
| `received.jsonl` | One line for each message passed on to the session, written before the session gets it. A line has `message_id`, `chat_id`, `sender_id`, `ts` (QQ's time), `text` (as Claude sees it, a quoted message included) and `attachments` (the file names; those of a quoted message start with `quoted: `). A line that cannot be written is logged, and the message is passed on all the same. Lines older than 7 days are removed at startup and once a day. The file holds what Senders wrote, in plain text. |
| `sent.jsonl` | One line for each request to send a message: `ts` (UTC), `delivery` (shared by every try of one `reply` call), `part` (which message of it, from 1), `try`, `chat_type`, `chat_hash` (the first 12 hex digits of the chat ID's SHA-256), `format` (`markdown`, `text` or `media`), `mode` (`passive` or `proactive`), for a Passive reply `answering`, `sequence` and, in a group, `answering_mentioned`, then `quoting` and `outcome` (`sent`, `refused`, `unconfirmed` or `unknown`). QQ's answer follows, as far as QQ gave it: `http_status`, `biz_code`, `message_id`, `ref_idx`, `trace_id` (QQ's `x-tps-trace-id`) and `audit_id`. The file holds no text and no Sender or Group ID. A line that cannot be written is logged, and the message is sent all the same. Lines older than 7 days are removed at startup and once a day. |
| `inbox/` | Attachments that `download_attachment` saved. |

How long QQ keeps a gateway session that can be resumed has not been measured against a real bot.

## Limits

- **Direct chats and groups only.** Guild (QQ 频道) is not supported.
- **Replies are metered by QQ.** QQ documents that a bot may answer one inbound message with at most 4 Passive replies within 60 minutes in a Direct chat, and 5 within 60 minutes in a group. QQ allows 50 in a group whose owner or administrator is the bot's developer, but the server cannot tell which groups those are, so it counts 5 in every group. Within those limits the server sends a Passive reply; beyond them, or when nothing has arrived to answer, it sends a Proactive message. Direct chats and groups both take Proactive messages by default, so Claude can write to either at any time. A Direct chat's recipient can switch them off in QQ (允许主动发送消息), and so can a group's owner in the group's settings (机器人主动发言). When QQ refuses a message Claude is told why; nothing is queued or retried.
- **A sent message is one QQ took, not one anyone saw.** QQ gives no receipt that a message was shown. When QQ answers without a message ID, with status 201 or 202, with a non-zero code, or with an `audit_id`, the message is not reported as sent: Claude is told that QQ did not confirm it will be shown, and it is not sent again.
- **A lost answer is not sent twice.** When the connection breaks before QQ answers, the message may or may not have arrived. It is not sent again, and Claude is told so.
- **One long-lived session is the intended setup.** QQ delivers each message to every connection of a bot. If several Claude Code sessions of one account have the plugin enabled, an unknown Sender can be answered more than once, and the sessions share one `received.jsonl` and one `sent.jsonl`. Each still receives every message: only the server that started first resumes `session.json` after a restart, and the others start gateway sessions of their own, because resuming one moves it away from the server using it.

What was seen against a real bot, including where QQ did not enforce its documented limits, is recorded in [docs/research/qq-bot-and-channels.md](../../docs/research/qq-bot-and-channels.md).

## Orca Bot

The same QQ plugin can serve an Orca Bot instead of a Claude Code session. `orca.ts` stays connected to QQ, delivers each inbound message into the Bot's Home Chat through `orca agent send`, and serves the Channel's tools over HTTP on `127.0.0.1`. Orca treats each message as the Bot owner's own words; when the Bot is busy, Orca queues new messages and handles them in order.

### Setup

Create the QQ bot and copy its AppID and AppSecret as in Quick Setup steps 1–2. Credentials, the allowlist and the logs use the same state directory (`~/.claude/channels/qq/`, or `QQ_STATE_DIR`). Without Claude Code, run these commands in `plugins/qq/`, with the same `QQ_STATE_DIR` and `QQ_ORCA_PORT` as the Channel if you set them:

**1. Save the credentials.**

Skip this if you already configured them with `/qq:configure`.

```sh
bun configure.ts set <AppID> <AppSecret>
```

**2. Start the Channel.**

Pass the Bot's name as `orca bot list` shows it:

```sh
ORCA_BOT=<name> bun orca.ts
```

**3. Add the tools to the Bot (once).**

The Channel serves its tools at `http://127.0.0.1:<port>/<random-path>/mcp` (default port `18799`, override with `QQ_ORCA_PORT`). The random path is generated on first start and saved in `orca-tools-path` in the state directory, so the URL stays the same. Print the full URL:

```sh
ORCA_BOT=<name> bun orca.ts url
```

In Orca, open the Bot's Connectors page, choose **Add by URL** and enter that URL, or add it from the command line:

```sh
orca bot tools add <url> --name qq --bot <name>
```

**4. Pair and lock down.**

Send the bot a Direct chat message in QQ. It replies with the command to run in `plugins/qq/` on the computer running the Channel:

```sh
bun access.ts pair <code>
```

Once paired, switch the policy to `allowlist` so strangers no longer receive Pairing codes:

```sh
bun access.ts policy allowlist
```

The other access commands (`status`, `deny`, `remove`, `group`) work through `bun access.ts` as well.

### Background service

To keep the Channel running, set it up as a LaunchAgent on macOS or a systemd user service on Linux. On macOS, the `PATH` that `launchd` gives a job has no `/usr/local/bin`, so set `ORCA_CLI` to the full path of `orca` (usually `/usr/local/bin/orca`) and give `bun` by its full path (`which bun`).

A minimal LaunchAgent (`~/Library/LaunchAgents/com.cc-channels.qq-orca.plist`):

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

### Messages and tools

Messages appear in the Bot's Home Chat as ordinary messages: a bold line saying where it came from (**QQ 私聊**, or the writer's name and **QQ 群**), an HTML comment, then the text. The comment holds the same `<channel source="qq" chat_id="…" message_id="…" sender_id="…" ts="…">` tag as in Claude Code, with `chat_type`, `mentioned` and `user` on Group chat messages and the same attachment and quote attributes. The comment also reminds the Bot to answer with its final message. Orca draws no HTML comment, so you see where each message came from and what it says, and the Bot still reads the tag. The tag cannot come first: Orca hides a chat message that starts with `<channel source=`, taking it for Claude Code's own Channel notification.

The Bot's tools carry a `qq_` prefix: `qq_reply`, `qq_recall` and `qq_download_attachment`. Their parameters match `reply`, `recall` and `download_attachment`.

An answer the Channel sends for the Bot quotes the message it answers only when that message is no longer the last one in the chat: another message arrived after it, or something was sent there after it. An answer to the last message goes without a quote, as Markdown. A quoting answer goes as plain text, since QQ quotes only plain text, and QQ shows it without the quote when it does not take one. In a group, the Channel sees every message only when QQ sends it the whole group, which QQ does once the group's owner turns on "receive all messages" (every message then arrives as `GROUP_MESSAGE_CREATE`, mentions included); otherwise an answer in a group always quotes, since others may have written in between. `qq_reply` follows the same rule: a `reply_to` naming a message that nothing came after is sent without the quote, and the tool's result says so. When a worker the Bot started for a QQ message reports, the Bot sends the result with `qq_reply` and `reply_to` set to that message, so the result quotes it once anything, such as the Bot's acknowledgement, sits between them. Each message's comment reminds the Bot to. A `qq_reply` with `reply_to` naming another message does not count as the answer to the message the Bot is on, so that message's answer is still sent.

A message that is only `停止`, `停` or `/stop` stops the turn the Bot is running, as the Stop button in its Orca chat does, instead of reaching the Bot. The chat is told "已叫停 Bot 正在做的这一轮。", or "Bot 现在没有在做的事。" when nothing was running, or "没能叫停 Bot，请到 Orca 里点停止。" when Orca did not take the Stop. A stopped turn sends nothing more. Orca's command line has no Stop, so the Channel sends it through Orca's local runtime socket, which Orca names in `orca-runtime.json` (`~/Library/Application Support/orca/` on macOS, `~/.config/orca/` on Linux; set `ORCA_RUNTIME_FILE` to use another). That is an interface of Orca's own, not a documented one, so an Orca update can change it; a Stop then fails with the message above.

When the Channel restarts, it waits again for the turns that had not ended, and sends their answers as usual. It keeps them in `orca-turns.json` in the state directory, and keeps in `orca-replies.json` when the Bot last sent each chat something with `qq_reply`, so that a turn the Bot answered that way before the restart sends nothing more. If Orca cannot be asked about a turn (for example, it is not running yet), the turn is kept for the next start; turns older than a day are dropped. An answer sent after a restart does not quote the message it answers, because the quote reference is kept in memory only. A message that arrived while the Channel was stopped reaches the Bot when QQ delivers it again after the restart.

Unlike in Claude Code, the images and files of a message are downloaded before the message is passed on, and the tag lists where they were saved in `attachment_paths`, so the Bot reads them without a tool call. A voice message QQ transcribed is passed on as its text, and its recording is downloaded only when the Bot asks. If an attachment cannot be downloaded, the Bot calls `qq_download_attachment`, which says why. Messages still reach the Bot in the order they arrived.

The Bot answers a message by writing its answer as the final message of its turn, after its last tool call, so the answer also shows in the Home Chat. The Channel sends that final message to QQ, unless it is `NO_REPLY` or ends with it (Orca's marker for staying silent). The Bot uses `qq_reply` only to send images or files, to quote a message or to write to another chat. Once it has sent a chat its answer that way, its final message is not sent there, and the tool's result asks it to end with the same text so that the answer shows in the Home Chat too. If a turn ends with nothing written after its last tool call, the Channel asks the Bot once, in the Home Chat, to write the answer, as Orca's own connectors do; if it still writes nothing, or the ask cannot reach the Bot, the Sender receives "Bot 这一轮没有写出回答，请到 Orca 里看。". If the turn fails, the Sender receives "这条消息没有处理完（<reason>），请稍后再发一次。" in QQ. If the turn ran so long that the message is no longer among the last 100 entries `orca agent read` returns, the Channel cannot tell which message is the answer and sends "这一轮做的事太多，回答没能转回 QQ，请到 Orca 里看。" instead. If Orca does not take the message (for example, the Bot is paused or Orca is not running), the Channel tries 4 times, waiting 2, 5 and 15 seconds between tries, and then sends "这条消息没能交给 Bot，请稍后再发一次。" to the Sender.

### Differences and limits

- **Everyone let through writes as the owner.** Orca treats every message the Channel passes on as the Bot owner's own words, so pair only people you would let use the Bot as yourself, and open a group to all its members only if that holds for all of them.
- **No permission prompt relay.** Orca's own settings govern the Bot's permissions. Text such as `yes <id>` reaches the Bot as an ordinary message.
- **One target per QQ bot.** QQ delivers each message to every connection of a bot. Do not connect the same QQ bot to a Claude Code session and an Orca Bot at the same time.
- **Tested environment.** Checked on macOS with Orca 1.4.313 and a Bot running on Antigravity (Gemini 4 Neon): the tools work, Chinese text and emoji pass through intact, and the Bot reads an image by its file path.

## Troubleshooting

- **The bot does not answer, or only hands out Pairing codes.** The session was started without the flag, or it has exited. Without the flag the server still starts and connects to QQ, but Claude Code drops every message it passes on. The channel is loaded only when "Channels (experimental)" at startup names `plugin:qq@cc-channels`.
- **The session says QQ rejected the credentials.** Run `/qq:configure <AppID> <AppSecret>` again and restart Claude Code: the server reads the credentials only at startup.
- **A Sender did not see a message that was reported as sent.** Find its line in `sent.jsonl` by time or `message_id`. QQ's support can look a request up by its `trace_id`, `message_id` and time; give the time in UTC, as the file does.
- **Connection events are needed.** Start with `QQ_CHANNEL_TRACE=1` to have the routine connects and reconnects written to the server's log.
