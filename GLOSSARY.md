# cc-channels

A Claude Code plugin marketplace that connects instant-messaging platforms to a running Claude Code session, one plugin per platform. The QQ plugin can also serve an Orca Bot.

## Language

**Platform**:
An instant-messaging service whose users talk to Claude Code through this project, such as QQ or 飞书.
_Avoid_: 渠道, channel, IM

**Channel**:
The program inside one plugin that passes a Platform's messages into a Claude Code session, or into an Orca Bot, and gives it the tools to answer. Each plugin has exactly one.
_Avoid_: 渠道, bridge, connector

**Orca Bot**:
A bot in the Orca app, with its own agent (such as Claude Code or Antigravity) and its own Home Chat. The QQ plugin's `orca.ts` runs the Channel for one Orca Bot instead of a Claude Code session: it sends each message into the Home Chat with the `orca` command and serves the tools over local HTTP.
_Avoid_: Orca agent, Orca session

**Home Chat**:
The one chat an Orca Bot keeps open for its owner. The Channel sends every QQ message there.
_Avoid_: main chat, default chat

**Sender**:
The person who wrote an inbound message, identified by the Platform's own user ID. Access is decided per Sender: a Group chat hears only allowlisted Senders unless the Claude Code user has opened that one group to all its members.
_Avoid_: user, author, member

**Pairing**:
The one-time exchange in which an unknown Sender receives a code from the bot and the Claude Code user approves that code in the terminal, adding the Sender to the allowlist. A Group chat is registered by the same exchange, started by a Sender who is already on the allowlist.
_Avoid_: binding, linking, verification

**Direct chat**:
A one-to-one conversation between a Sender and the bot on QQ.
_Avoid_: C2C, DM, 私聊, private chat

**Group chat**:
A QQ group conversation the bot has been added to, where several Senders read and write. The bot answers in one only after the Claude Code user has registered it by approving a Pairing code.
_Avoid_: 群聊 (in English text), room, guild

**Passive reply**:
A QQ message sent in answer to a specific inbound message, allowed only within a limited time and count after that message arrived.
_Avoid_: reply (unqualified), response

**Proactive message**:
A QQ message sent without reference to an inbound message. Direct chats and groups take them by default; a Direct chat's Sender or a group's owner can switch them off.
_Avoid_: active message, push

**Guild**:
QQ's community product (QQ 频道), a separate messaging scene from QQ direct and group chat.
_Avoid_: channel, 频道 (unqualified)

**Gateway session**:
QQ's session on the bot's WebSocket connection, which a reconnect, or a restart of the Channel, can resume so that QQ delivers the events missed in between. Not the Claude Code session.
_Avoid_: session (unqualified), connection

**Received log**:
The file in the state directory with one line for each message the Channel passed on to the Claude Code session or Orca Bot, kept for 7 days.
_Avoid_: inbox (that is the directory of downloaded attachments), history

**Sent log**:
The file in the state directory with one line for each request to send a message and what QQ answered to it, without the text or any Sender or Group ID, kept for 7 days. QQ answering that it took a message does not show that anyone saw it.
_Avoid_: outbox, history
