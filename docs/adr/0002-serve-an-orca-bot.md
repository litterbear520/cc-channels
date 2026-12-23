# Serve an Orca Bot from the QQ plugin

The QQ plugin gains a second entry point, `plugins/qq/orca.ts`, that serves an Orca Bot and shares all the QQ gateway, access, attachment and logging code with the Claude Code entry point. It passes each inbound message into the Bot's Home Chat through `orca agent send`, and serves the Channel's tools over HTTP on `127.0.0.1` for the Bot to add by URL. We considered three other designs and rejected them:

- **A built-in Orca connector.** Orca's connectors come from a fixed set of sources (Slack, GitHub, Linear, Discord, Telegram, Feishu / Lark and iMessage), and plugins cannot add new ones.
- **Loading the Claude Code Channel into the Bot.** Orca starts a Bot's Claude Code in non-interactive mode (`stream-json`), where Claude Code ignores `--dangerously-load-development-channels` and does not register the Channel. Claude Code's channels reference says so, and a test with a dummy Channel showed it registering only in an interactive session. The other agents Orca runs, such as Antigravity, have no Channels at all.
- **Orca Webhooks.** QQ checks a webhook endpoint with an Ed25519 signature made from the bot's AppSecret, which Orca Webhooks cannot answer. A webhook's content reaches a Bot as "information, not instructions", not as the owner's own words. And webhook delivery goes through Orca Cloud instead of staying on the local machine.

## Consequences

- The `orca` command (`agent send`, `agent wait`, `agent read`, `bot chats`) is the main interface between the Channel and Orca. If Orca changes those commands or their JSON output, `plugins/qq/src/orca-bot.ts` must follow.
- A Stop from QQ is the one exception: the command line has no Stop, so `plugins/qq/src/orca-runtime.ts` sends `agentSession.cancel` over Orca's local runtime socket, as the chat's Stop button and Orca's connectors do. That interface is Orca's own and undocumented. When an Orca update changes it, only the Stop fails, and the Sender is told to stop the turn in Orca.
- The turns still to follow up and the times the Bot last replied with `qq_reply` are kept in the state directory, so that after a restart the Channel waits for those turns again without answering one twice.
- Orca hides a chat message that starts with `<channel source=`, as Claude Code's own Channel notification, so each message starts with a line saying where it came from and keeps the `<channel>` tag in an HTML comment, which Orca does not draw, before the text.
- Tool names carry a `qq_` prefix, because an Orca Bot has tools from other sources too.
- The Bot answers with the final message of its turn, as Orca's own connectors post a Bot's prose, so the answer shows in the Home Chat too. The Channel waits on each turn and sends that message to QQ unless it ends with `NO_REPLY` or the Bot already sent the chat something with `qq_reply`. Like Orca's connectors, it takes only what the Bot wrote after its last tool call, and asks once when the turn wrote nothing. Each message's comment and each `qq_reply` result remind the Bot of this, because a Bot keeps the tool instructions it read when its chat began even after they change.
- A message's images and files are downloaded before it is passed on, as Orca's connectors hand a Bot a message's images, because `orca agent send` takes text only. Messages are passed on in the order they arrived, so a slow download holds back the ones behind it.
- There is no permission prompt relay in Orca Bot mode; Orca's own settings govern the Bot's permissions.
- Because QQ delivers every message to every connection of a bot, one QQ bot cannot serve a Claude Code session and an Orca Bot at the same time.

On 2026-12-23 this was checked on macOS with Orca 1.4.313 and a Bot running on Antigravity (Gemini 4 Neon). Three messages sent back to back with `orca agent send` were answered in order, each in its own turn, and showed in the Home Chat as the owner's. The Bot called a tool served over local HTTP with Chinese text and emoji intact, and read an image by its file path.
