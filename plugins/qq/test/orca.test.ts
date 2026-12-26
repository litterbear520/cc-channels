import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { approvePairing, changeGroup } from '../src/access.ts'
import { createChannel } from '../src/channel.ts'
import { saveCredentials } from '../src/credentials.ts'
import { SendRefusedError, type InboundAttachment } from '../src/gateway.ts'
import { createOrcaBot, finalAnswer, formatEvent } from '../src/orca-bot.ts'
import { removeAfterTest, stopAfterTest } from './cleanup.ts'
import { FakeQQGateway } from './fake-gateway.ts'
import { credentials, groupMessageFrom, messageFrom, settle } from './start-channel.ts'

const HOME_CHAT = 'home-chat-1'

/** How one turn ends: its final message and outcome, what the Bot does while it runs, or how Orca ends it. */
type Turn = {
  outcome?: string
  answer?: string
  /** What the Bot writes before its tool calls. */
  before?: string
  status?: string
  tools?: number
  during?: () => Promise<void>
}

/**
 * A fake `orca` command line for one Bot. It records every call, answers
 * `agent send` with a new request ID, and runs one turn at a time in the order
 * the messages came, as Orca's Home Chat does: a message shows in the chat
 * when its turn starts, and the turn ends the way the test says.
 */
class FakeOrca {
  calls: string[][] = []
  /** The messages the Bot's chat took, in order. */
  sent: string[] = []
  homeChats = [HOME_CHAT]
  /** Set to make `agent send` refuse, as Orca does for a paused Bot or a replaced chat. */
  refuseSend: string | undefined
  refuseSendTimes = Infinity
  /** Set to make `agent wait` fail, as it does while Orca is not running. */
  failWait = false
  /** How a turn ends unless turns has an entry for its message. */
  turn: { outcome: string; answer?: string } = { outcome: 'success', answer: 'NO_REPLY' }
  /** Called while a turn runs, before it ends; the test uses it to play the Bot calling a tool. */
  duringTurn: (() => Promise<void>) | undefined
  /** How the turn of each message ends, by the order the messages were sent. */
  turns: Turn[] = []
  private entries: { kind: string; role: string; text: string }[] = []
  private turnsRun: Promise<unknown> = Promise.resolve()
  private verdicts = new Map<string, Promise<unknown>>()

  run = async (args: string[]) => {
    this.calls.push(args)
    const json = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
    const [group, command] = args
    if (group === 'bot' && command === 'chats') {
      return json({ chats: this.homeChats.map((id, index) => ({ id, home: true, closed: index < this.homeChats.length - 1 })) })
    }
    if (group === 'agent' && command === 'send') {
      if (this.refuseSend && this.refuseSendTimes-- > 0) {
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { message: this.refuseSend } }), stderr: '' }
      }
      const text = args[3]!
      this.sent.push(text)
      const requestId = `request-${this.sent.length}`
      const turn = this.turns[this.sent.length - 1]
      const verdict = this.turnsRun.then(async () => {
        if (turn?.status) return { status: turn.status }
        this.entries.push({ kind: 'message', role: 'user', text })
        if (turn?.before) this.entries.push({ kind: 'message', role: 'assistant', text: turn.before })
        for (let i = 0; i < (turn?.tools ?? 0); i++) this.entries.push({ kind: 'tool', role: 'assistant', text: '' })
        await (turn ? turn.during : this.duringTurn)?.()
        const { answer, outcome = 'success' } = turn ?? this.turn
        if (answer !== undefined) this.entries.push({ kind: 'message', role: 'assistant', text: answer })
        return { status: 'done', turn: 'own', outcome }
      })
      this.turnsRun = verdict
      this.verdicts.set(requestId, verdict)
      return json({ status: 'accepted', receipt: { requestId } })
    }
    if (group === 'agent' && command === 'wait') {
      if (this.failWait) return { code: 1, stdout: '', stderr: 'Orca is not running' }
      return json(await this.verdicts.get(args[2]!))
    }
    if (group === 'agent' && command === 'read') {
      const limit = Number(args[args.indexOf('--limit') + 1] ?? 20)
      return json({ entries: this.entries.slice(-limit), state: 'done' })
    }
    return { code: 1, stdout: '', stderr: `unexpected orca ${args.join(' ')}` }
  }
}

/** Starts a Channel that serves an Orca Bot, with one Sender already paired. */
async function startForOrca({
  paired = 'SENDER1' as string | undefined,
  configured = true,
  /** Set to start again on the state directory and the Orca of an earlier start, as after a restart. */
  after = undefined as { stateDir: string; orca: FakeOrca } | undefined,
  stopTurn = undefined as ((sessionId: string) => Promise<boolean>) | undefined,
} = {}) {
  const stateDir = after?.stateDir ?? mkdtempSync(join(tmpdir(), 'qq-channel-orca-test-'))
  if (!after) removeAfterTest(stateDir)
  if (configured) saveCredentials(stateDir, credentials)
  const gateway = new FakeQQGateway()
  const orca = after?.orca ?? new FakeOrca()
  const logged: string[] = []
  const clock = { now: Date.UTC(2026, 11, 23, 9, 0, 0) }
  const target = createOrcaBot({
    bot: 'Vanilla',
    orca: orca.run,
    approveCommand: code => `bun access.ts pair ${code}`,
    log: line => logged.push(line),
    now: () => clock.now,
    retryDelaysMs: [1, 1],
    pendingFile: join(stateDir, 'orca-turns.json'),
    ...(stopTurn ? { stopTurn } : {}),
  })
  const channel = createChannel({
    gateway,
    stateDir,
    log: line => logged.push(line),
    now: () => clock.now,
    newPairingCode: () => 'a1b2c3',
    approvalPollMs: 2,
    orca: target,
  })
  target.attach(channel)
  stopAfterTest(() => channel.stop())
  await channel.start()
  await settle()
  if (paired) {
    gateway.receive(messageFrom(paired))
    await settle()
    approvePairing(stateDir, 'a1b2c3', clock.now)
    await settle()
    gateway.sent.length = 0
    gateway.attempts.length = 0
    orca.sent.length = 0
  }

  let nextId = 1
  /** Sends one MCP request over HTTP, as Orca does for the Bot, and returns its result. */
  async function mcp(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const response = await channel.handleHttp(
      new Request('http://127.0.0.1/path/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      }),
    )
    const body = await response.json()
    if (body.error) throw new Error(body.error.message)
    return body.result
  }
  async function callTool(name: string, args: Record<string, unknown>) {
    const result = await mcp('tools/call', { name, arguments: args })
    return { text: result.content.map((part: { text: string }) => part.text).join('\n'), isError: result.isError === true }
  }
  return { channel, target, gateway, orca, stateDir, logged, clock, mcp, callTool }
}

test('a paired Sender\'s message goes into the Bot\'s Home Chat with its <channel> tag in a comment', async () => {
  const { gateway, orca } = await startForOrca()

  gateway.receive({ ...messageFrom('SENDER1', '记一笔：午饭 30'), messageId: 'm-1' })
  await settle()

  expect(orca.sent).toHaveLength(1)
  // Orca hides a chat message that starts with <channel source=, so the owner would not see it.
  expect(orca.sent[0]).not.toStartWith('<channel')
  expect(orca.sent[0]).toStartWith('**QQ 私聊**\n\n<!-- <channel source="qq" chat_id="SENDER1" message_id="m-1" sender_id="SENDER1"')
  expect(orca.sent[0]).toEndWith('"> Answer by ending your turn with the answer; it is sent to QQ for you. When you start a worker for this message, send its result later with qq_reply, reply_to set to this message_id. -->\n\n记一笔：午饭 30')
  const send = orca.calls.find(call => call[1] === 'send')!
  expect(send[2]).toBe(`orca_session_id:${HOME_CHAT}`)
})

test('a group message names its writer for the owner and carries chat_type, mentioned and user, as in a Claude Code session', () => {
  const text = formatEvent({
    content: 'hi',
    meta: { chat_id: 'group:G1', message_id: 'm-2', sender_id: 'S', chat_type: 'group', mentioned: 'false', user: 'Bear' },
  })
  expect(text).toBe(
    '**Bear · QQ 群**\n\n<!-- <channel source="qq" chat_id="group:G1" message_id="m-2" sender_id="S" chat_type="group" mentioned="false" user="Bear"> ' +
      'Answer by ending your turn with the answer; it is sent to QQ for you. When you start a worker for this message, send its result later with qq_reply, reply_to set to this message_id. -->\n\nhi',
  )
})

test('a group writer\'s name keeps its Markdown marks, escaped, and an empty one leaves only the group', () => {
  const line = (user: string) =>
    formatEvent({ content: 'hi', meta: { chat_id: 'group:G1', message_id: 'm', chat_type: 'group', user } }).split('\n')[0]
  expect(line('a_b')).toBe('**a\\_b · QQ 群**')
  expect(line('ab')).toBe('**ab · QQ 群**')
  expect(line('***')).toBe('**\\*\\*\\* · QQ 群**')
  expect(line('  ')).toBe('**QQ 群**')
})

test('a problem report says it comes from the QQ Channel', () => {
  expect(formatEvent({ content: 'not connected', meta: { kind: 'status' } })).toBe(
    '**QQ 通道**\n\n<!-- <channel source="qq" kind="status"> -->\n\nnot connected',
  )
})

test('the Bot sees the tools with a qq_ prefix, and qq_reply sends to QQ', async () => {
  const { gateway, orca, mcp, callTool } = await startForOrca()
  orca.turn = { outcome: 'success', answer: 'NO_REPLY' }
  gateway.receive(messageFrom('SENDER1', 'ping'))
  await settle()

  await mcp('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'antigravity-client', version: '1' } })
  const { tools } = await mcp('tools/list')
  expect(tools.map((tool: { name: string }) => tool.name)).toEqual(['qq_reply', 'qq_recall', 'qq_download_attachment'])

  const result = await callTool('qq_reply', { chat_id: 'SENDER1', text: 'pong' })
  expect(result.isError).toBe(false)
  expect(gateway.sent.map(sent => sent.text)).toEqual(['pong'])
})

test('the Bot is told to answer with its final message and keep qq_reply for files, quotes and other chats', async () => {
  const { mcp } = await startForOrca()

  const { instructions } = await mcp('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'antigravity-client', version: '1' },
  })

  expect(instructions).toContain('Answer a message by writing your answer as the final message of your turn')
  expect(instructions).toContain('only to send images or files, to quote a message, or to write to another chat')
  expect(instructions).not.toContain('Answer them with the qq_reply tool')
})

test('a turn that ends with a written answer and no reply has that answer sent to QQ', async () => {
  const { gateway, orca, logged } = await startForOrca()
  orca.turn = { outcome: 'success', answer: '今天是星期三。' }

  gateway.receive(messageFrom('SENDER1', '今天星期几？'))
  await settle()

  expect(gateway.sent.map(sent => sent.text)).toEqual(['今天是星期三。'])
  expect(logged.some(line => line.includes('final message was sent for it'))).toBe(true)
})

test('after qq_reply the Bot is told to end with the same text, so the answer shows in its Orca chat', async () => {
  const { gateway, orca, callTool } = await startForOrca()
  gateway.receive(messageFrom('SENDER1', 'ping'))
  await settle()

  const result = await callTool('qq_reply', { chat_id: 'SENDER1', text: 'pong' })

  expect(result.text).toStartWith('sent 1 message (id: ')
  expect(result.text).toContain('end your turn with the same text')
  expect(orca.sent).toHaveLength(1)
  expect(gateway.sent.map(sent => sent.text)).toEqual(['pong'])
})

test('a turn that wrote no answer is asked once more, and that answer is sent to QQ', async () => {
  const { gateway, orca, logged } = await startForOrca()
  orca.turns = [{ tools: 2 }, { answer: '补上的回答' }]

  gateway.receive({ ...messageFrom('SENDER1', '在吗'), messageId: 'm-1' })
  for (let waited = 0; gateway.sent.length < 1 && waited < 500; waited += 15) await settle()

  expect(orca.sent).toHaveLength(2)
  expect(orca.sent[1]).toStartWith('**QQ 通道**\n\n<!-- <channel source="qq" chat_id="SENDER1" retry_of="m-1"> -->\n\n')
  expect(orca.sent[1]).toContain('ended without a written answer')
  expect(orca.sent[1]).not.toContain('message_id=')
  expect(gateway.sent.map(sent => sent.text)).toEqual(['补上的回答'])
  expect(logged.some(line => line.includes('it was asked once more'))).toBe(true)
})

test('what the Bot wrote before its last tool call is not its answer, so it is asked once more', async () => {
  const { gateway, orca } = await startForOrca()
  orca.turns = [{ before: '我看看', tools: 1 }, { answer: 'NO_REPLY' }]

  gateway.receive({ ...messageFrom('SENDER1', '看图'), messageId: 'm-1' })
  for (let waited = 0; orca.sent.length < 2 && waited < 500; waited += 15) await settle()
  await settle()

  expect(orca.sent).toHaveLength(2)
  expect(gateway.sent).toHaveLength(0)
})

test('a turn that wrote no answer even when asked again tells the Sender to look in Orca', async () => {
  const { gateway, orca, logged } = await startForOrca()
  orca.turns = [{ tools: 1 }, {}]

  gateway.receive({ ...messageFrom('SENDER1', '在吗'), messageId: 'm-1' })
  for (let waited = 0; gateway.sent.length < 1 && waited < 500; waited += 15) await settle()

  expect(orca.sent).toHaveLength(2)
  expect(gateway.sent.map(sent => sent.text)).toEqual(['Bot 这一轮没有写出回答，请到 Orca 里看。'])
  expect(logged.some(line => line.includes('even when asked again'))).toBe(true)
})

test('a message\'s images and files are saved before the Bot reads it, and its tag says where', async () => {
  const { gateway, orca, stateDir } = await startForOrca()
  const image: InboundAttachment = { url: 'https://qq.example/download?fileid=1', contentType: 'image/jpeg', name: 'x.jpg' }
  gateway.downloadable.set(image.url, new TextEncoder().encode('jpeg bytes'))

  gateway.receive({ ...messageFrom('SENDER1', '这是什么'), attachments: [image] })
  await settle()

  expect(orca.sent).toHaveLength(1)
  const paths = /attachment_paths="([^"]*)"/.exec(orca.sent[0]!)?.[1]?.split('; ') ?? []
  expect(paths).toHaveLength(1)
  expect(dirname(paths[0]!)).toBe(join(stateDir, 'inbox'))
  expect(readFileSync(paths[0]!, 'utf8')).toBe('jpeg bytes')
  expect(orca.sent[0]).toContain('attachment_count="1"')
})

test('a voice message QQ heard is passed on without downloading its recording', async () => {
  const { gateway, orca } = await startForOrca()
  const voice: InboundAttachment = {
    url: 'https://qq.example/download?fileid=3',
    contentType: 'voice',
    transcript: '明天提醒我开会',
    wavUrl: 'https://qq.example/download?fileid=3.wav',
  }

  gateway.receive({ ...messageFrom('SENDER1', ''), attachments: [voice] })
  await settle()

  expect(gateway.downloads).toHaveLength(0)
  expect(orca.sent[0]).toContain('[voice: 明天提醒我开会]')
  expect(orca.sent[0]).not.toContain('attachment_paths')
})

test('a voice message QQ heard is not downloaded even beside an image', async () => {
  const { gateway, orca } = await startForOrca()
  const image: InboundAttachment = { url: 'https://qq.example/download?fileid=1', contentType: 'image/jpeg' }
  const voice: InboundAttachment = { url: 'https://qq.example/download?fileid=3', contentType: 'voice', transcript: 'hello' }
  for (const attachment of [image, voice]) gateway.downloadable.set(attachment.url, new Uint8Array([1]))

  gateway.receive({ ...messageFrom('SENDER1', ''), attachments: [image], quoted: { text: '', attachments: [voice] } })
  await settle()

  expect(gateway.downloads).toEqual([image.url])
  expect(/attachment_paths="([^"]*)"/.exec(orca.sent[0]!)?.[1]?.split('; ')).toHaveLength(1)
})

test('when the ask for a missing answer cannot reach the Bot, the Sender is told', async () => {
  const { gateway, orca, logged } = await startForOrca()
  orca.turns = [{ tools: 1, during: async () => void (orca.refuseSend = 'paused') }]

  gateway.receive(messageFrom('SENDER1', 'ping'))
  for (let waited = 0; gateway.sent.length < 1 && waited < 500; waited += 15) await settle()

  expect(gateway.sent.map(sent => sent.text)).toEqual(['Bot 这一轮没有写出回答，请到 Orca 里看。'])
  expect(logged.some(line => line.includes('could not ask the Bot again'))).toBe(true)
})

test('an attachment that cannot be saved leaves the Bot to download it itself', async () => {
  const { gateway, orca, logged } = await startForOrca()
  const image: InboundAttachment = { url: 'https://qq.example/download?fileid=gone', contentType: 'image/png' }

  gateway.receive({ ...messageFrom('SENDER1', ''), attachments: [image] })
  await settle()

  expect(orca.sent).toHaveLength(1)
  expect(orca.sent[0]).toContain('attachment_count="1"')
  expect(orca.sent[0]).not.toContain('attachment_paths')
  expect(logged.some(line => line.includes('could not save a message\'s attachments for the Bot'))).toBe(true)
})

test('a message waiting on its download still reaches the Bot before the one that came after it', async () => {
  const { gateway, orca } = await startForOrca()
  const image: InboundAttachment = { url: 'https://qq.example/download?fileid=1', contentType: 'image/jpeg' }
  gateway.downloadable.set(image.url, new TextEncoder().encode('jpeg bytes'))
  const download = gateway.download.bind(gateway)
  gateway.download = async (url, maxBytes) => {
    await Bun.sleep(30)
    return download(url, maxBytes)
  }

  gateway.receive({ ...messageFrom('SENDER1', ''), attachments: [image], messageId: 'm-1' })
  gateway.receive({ ...messageFrom('SENDER1', '这是什么'), messageId: 'm-2' })
  for (let waited = 0; orca.sent.length < 2 && waited < 500; waited += 15) await settle()

  expect(orca.sent).toHaveLength(2)
  expect(orca.sent[0]).toContain('message_id="m-1"')
  expect(orca.sent[1]).toContain('message_id="m-2"')
})

test('a turn that ends with NO_REPLY sends nothing', async () => {
  const { gateway, orca } = await startForOrca()
  orca.turn = { outcome: 'success', answer: 'NO_REPLY' }

  gateway.receive(messageFrom('SENDER1', 'ok'))
  await settle()

  expect(gateway.sent).toHaveLength(0)
})

test('a turn in which the Bot replied with the tool sends nothing more', async () => {
  const { gateway, orca, callTool } = await startForOrca()
  orca.turn = { outcome: 'success', answer: '已回复' }
  orca.duringTurn = async () => {
    await callTool('qq_reply', { chat_id: 'SENDER1', text: '收到' })
  }

  gateway.receive(messageFrom('SENDER1', 'hello'))
  await settle()

  expect(gateway.sent.map(sent => sent.text)).toEqual(['收到'])
})

test('of two messages queued in one chat, the second has its own answer sent although the first was answered with the tool', async () => {
  const { gateway, orca, clock, callTool } = await startForOrca()
  orca.turns = [
    {
      answer: 'NO_REPLY',
      during: async () => {
        await callTool('qq_reply', { chat_id: 'SENDER1', text: 'first' })
        clock.now += 1000
      },
    },
    { answer: 'second' },
  ]

  gateway.receive({ ...messageFrom('SENDER1', 'one'), messageId: 'm-1' })
  gateway.receive({ ...messageFrom('SENDER1', 'two'), messageId: 'm-2' })
  await settle()

  expect(orca.sent).toHaveLength(2)
  expect(gateway.sent.map(sent => sent.text)).toEqual(['first', 'second'])
})

test('of two messages queued in one chat and both answered with a final message, each answer is sent', async () => {
  const { gateway, orca, clock } = await startForOrca()
  orca.turns = [
    { answer: 'first', during: async () => void (clock.now += 1000) },
    // Still running when the first answer is sent, as a real second turn is.
    {
      answer: 'second',
      during: async () => {
        await Bun.sleep(30)
        clock.now += 1000
      },
    },
  ]

  gateway.receive({ ...messageFrom('SENDER1', 'one'), messageId: 'm-1' })
  gateway.receive({ ...messageFrom('SENDER1', 'two'), messageId: 'm-2' })
  // The second turn outlasts one settle, so wait for its answer to have had time to go out.
  for (let waited = 0; gateway.sent.length < 2 && waited < 500; waited += 15) await settle()

  expect(orca.sent).toHaveLength(2)
  expect(gateway.sent.map(sent => sent.text)).toEqual(['first', 'second'])
})

test('an answer past the entries orca agent read returns tells the Sender to look in Orca', async () => {
  const { gateway, orca, logged } = await startForOrca()
  orca.turns = [{ answer: 'answer', tools: 120 }]

  gateway.receive(messageFrom('SENDER1', 'do a lot'))
  await settle()

  expect(gateway.sent.map(sent => sent.text)).toEqual(['这一轮做的事太多，回答没能转回 QQ，请到 Orca 里看。'])
  expect(logged.some(line => line.includes('its answer was not found'))).toBe(true)
})

test('a reply QQ refused does not count, so the written answer is sent', async () => {
  const { gateway, orca, callTool } = await startForOrca()
  orca.turn = { outcome: 'success', answer: 'short answer' }
  orca.duringTurn = async () => {
    gateway.refuse = () => new SendRefusedError('refused')
    expect((await callTool('qq_reply', { chat_id: 'SENDER1', text: 'long answer' })).isError).toBe(true)
    gateway.refuse = () => undefined
  }

  gateway.receive(messageFrom('SENDER1', 'hello'))
  await settle()

  expect(gateway.sent.map(sent => sent.text)).toEqual(['short answer'])
})

test('a message Orca took but then refused before its turn tells the Sender it did not reach the Bot', async () => {
  const { gateway, orca } = await startForOrca()
  orca.turns = [{ status: 'refused' }]

  gateway.receive(messageFrom('SENDER1', 'hello'))
  await settle()

  expect(gateway.sent.map(sent => sent.text)).toEqual(['这条消息没能交给 Bot，请稍后再发一次。'])
})

test('without credentials the Bot is told how to store them for orca.ts, not with /qq:configure', async () => {
  const { orca } = await startForOrca({ configured: false })
  await settle()

  const report = orca.calls.find(call => call[1] === 'send')?.[3]
  expect(report).toContain('kind="status"')
  expect(report).toContain('bun configure.ts set <AppID> <AppSecret>')
  expect(report).toContain('restart the QQ Channel (orca.ts)')
  expect(report).not.toContain('/qq:configure')
})

test('a turn that fails tells the Sender to send the message again', async () => {
  const { gateway, orca } = await startForOrca()
  orca.turn = { outcome: 'error' }

  gateway.receive(messageFrom('SENDER1', 'hello'))
  await settle()

  expect(gateway.sent).toHaveLength(1)
  expect(gateway.sent[0]!.text).toContain('没有处理完')
})

test('when Orca keeps refusing the message, the Sender is told it did not reach the Bot', async () => {
  const { gateway, orca } = await startForOrca()
  orca.refuseSend = 'Vanilla is paused'

  gateway.receive(messageFrom('SENDER1', 'hello'))
  await Bun.sleep(50)

  expect(orca.sent).toHaveLength(0)
  expect(gateway.sent.map(sent => sent.text)).toEqual(['这条消息没能交给 Bot，请稍后再发一次。'])
})

test('a replaced Home Chat is looked up again and the message still arrives', async () => {
  const { gateway, orca } = await startForOrca()
  gateway.receive(messageFrom('SENDER1', 'first'))
  await settle()
  orca.homeChats = [HOME_CHAT, 'home-chat-2']
  orca.refuseSend = 'The chat was replaced'
  orca.refuseSendTimes = 1

  gateway.receive(messageFrom('SENDER1', 'second'))
  await Bun.sleep(50)

  const sends = orca.calls.filter(call => call[1] === 'send').map(call => call[2])
  expect(sends.at(-1)).toBe('orca_session_id:home-chat-2')
  expect(orca.sent.at(-1)).toContain('second')
})

test('an unknown Sender is told how to approve the Pairing on the computer running the Channel', async () => {
  const { gateway, orca } = await startForOrca({ paired: undefined })

  gateway.receive(messageFrom('STRANGER'))
  await settle()

  expect(orca.sent).toHaveLength(0)
  expect(gateway.sent[0]!.text).toContain('请在运行这个 QQ 通道的电脑上，到 cc-channels 的 plugins/qq 目录里执行')
  expect(gateway.sent[0]!.text).toContain('bun access.ts pair a1b2c3')
})

test('a message that reads like a permission answer reaches the Bot as a message', async () => {
  const { gateway, orca } = await startForOrca()

  gateway.receive(messageFrom('SENDER1', 'yes abcde'))
  await settle()

  expect(orca.sent).toHaveLength(1)
  expect(orca.sent[0]).toContain('yes abcde')
})

test('a registered group\'s message not addressed to the Bot reaches it with mentioned="false"', async () => {
  const { gateway, orca, stateDir } = await startForOrca()
  gateway.receive(groupMessageFrom('SENDER1', 'G1', 'register this group'))
  await settle()
  approvePairing(stateDir, 'a1b2c3', Date.UTC(2026, 11, 23, 9, 0, 0))
  changeGroup(stateDir, 'G1', { requireMention: false }, Date.UTC(2026, 11, 23, 9, 0, 0))
  await settle()

  gateway.receive(groupMessageFrom('SENDER1', 'G1', '晚饭 45', false))
  await settle()

  expect(orca.sent).toHaveLength(1)
  expect(orca.sent[0]).toContain('chat_id="group:G1"')
  expect(orca.sent[0]).toContain('chat_type="group" mentioned="false"')
})

/** A promise the test resolves when it chooses, to hold a turn open. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>(resolve => (open = resolve))
  return { open, opened }
}

async function waitFor(condition: () => boolean) {
  for (let waited = 0; !condition() && waited < 500; waited += 15) await settle()
}

test('停止 from QQ stops the Bot\'s running turn instead of reaching it, and the stopped turn sends nothing more', async () => {
  const stops: string[] = []
  const { gateway, orca, logged } = await startForOrca({ stopTurn: async sessionId => (stops.push(sessionId), true) })
  const held = gate()
  orca.turns = [{ outcome: 'cancelled', during: () => held.opened }]

  gateway.receive(messageFrom('SENDER1', '帮我查一大堆东西'))
  await settle()
  gateway.receive(messageFrom('SENDER1', ' 停止 '))
  await waitFor(() => gateway.sent.length > 0)
  held.open()
  await settle()
  await settle()

  expect(stops).toEqual([HOME_CHAT])
  expect(orca.sent).toHaveLength(1)
  expect(gateway.sent.map(sent => sent.text)).toEqual(['已叫停 Bot 正在做的这一轮。'])
  expect(logged.some(line => line.includes('was stopped from QQ'))).toBe(true)
})

test('/stop while the Bot runs nothing says so, and one Orca does not take says to stop it in Orca', async () => {
  let answer: boolean | Error = false
  const { gateway } = await startForOrca({
    stopTurn: async () => {
      if (answer instanceof Error) throw answer
      return answer
    },
  })

  gateway.receive(messageFrom('SENDER1', '/stop'))
  await waitFor(() => gateway.sent.length > 0)
  answer = new Error('no runtime')
  gateway.receive(messageFrom('SENDER1', '停'))
  await waitFor(() => gateway.sent.length > 1)

  expect(gateway.sent.map(sent => sent.text)).toEqual(['Bot 现在没有在做的事。', '没能叫停 Bot，请到 Orca 里点停止。'])
})

test('a message that only mentions stopping reaches the Bot as usual', async () => {
  const { gateway, orca } = await startForOrca({ stopTurn: async () => true })
  orca.turn = { outcome: 'success', answer: 'NO_REPLY' }

  gateway.receive(messageFrom('SENDER1', '停止提醒我开会'))
  await settle()

  expect(orca.sent).toHaveLength(1)
})

test('after a restart the Channel waits again for a turn that had not ended, and sends its answer once', async () => {
  const first = await startForOrca()
  const held = gate()
  first.orca.turns = [{ answer: '重启后的回答', during: () => held.opened }]
  first.gateway.receive({ ...messageFrom('SENDER1', '慢慢想'), messageId: 'm-1' })
  await settle()
  expect(JSON.parse(readFileSync(join(first.stateDir, 'orca-turns.json'), 'utf8'))).toHaveLength(1)

  await first.channel.stop()
  const second = await startForOrca({ paired: '', after: first })
  second.target.resume()
  held.open()
  await waitFor(() => second.gateway.sent.length > 0)
  await settle()

  expect(second.gateway.sent.map(sent => sent.text)).toEqual(['重启后的回答'])
  expect(second.logged.some(line => line.includes('waiting again for 1 turn'))).toBe(true)
  expect(JSON.parse(readFileSync(join(first.stateDir, 'orca-turns.json'), 'utf8'))).toEqual([])
})

test('after a restart a turn the Bot had answered with qq_reply before it still sends nothing more', async () => {
  const first = await startForOrca()
  const held = gate()
  first.orca.turns = [
    {
      answer: '已回复',
      during: async () => {
        await first.callTool('qq_reply', { chat_id: 'SENDER1', text: '收到' })
        await held.opened
      },
    },
  ]
  first.gateway.receive({ ...messageFrom('SENDER1', 'hello'), messageId: 'm-1' })
  await waitFor(() => first.gateway.sent.length > 0)

  await first.channel.stop()
  const second = await startForOrca({ paired: '', after: first })
  second.target.resume()
  held.open()
  await settle()
  await settle()

  expect(second.gateway.sent).toHaveLength(0)
})

test('a turn Orca cannot be asked about is kept, and followed up after the next start', async () => {
  const first = await startForOrca()
  first.orca.failWait = true
  first.orca.turn = { outcome: 'success', answer: '晚到的回答' }
  first.gateway.receive({ ...messageFrom('SENDER1', 'hi'), messageId: 'm-1' })
  await waitFor(() => first.logged.some(line => line.includes('to be followed up after the next start')))
  expect(JSON.parse(readFileSync(join(first.stateDir, 'orca-turns.json'), 'utf8'))).toHaveLength(1)
  expect(first.gateway.sent).toHaveLength(0)

  await first.channel.stop()
  first.orca.failWait = false
  const second = await startForOrca({ paired: '', after: first })
  second.target.resume()
  await waitFor(() => second.gateway.sent.length > 0)

  expect(second.gateway.sent.map(sent => sent.text)).toEqual(['晚到的回答'])
})

test('a restart while a second message waits behind one answered with qq_reply still sends the second its answer', async () => {
  const first = await startForOrca()
  const one = gate()
  const two = gate()
  first.orca.turns = [
    {
      answer: 'NO_REPLY',
      during: async () => {
        await one.opened
        await first.callTool('qq_reply', { chat_id: 'SENDER1', text: 'first' })
        first.clock.now += 1000
      },
    },
    { answer: 'second', during: () => two.opened },
  ]
  first.gateway.receive({ ...messageFrom('SENDER1', 'one'), messageId: 'one' })
  await settle()
  first.clock.now += 1000
  first.gateway.receive({ ...messageFrom('SENDER1', 'two'), messageId: 'two' })
  await settle()
  first.clock.now += 1000
  one.open()
  await settle()

  await first.channel.stop()
  const second = await startForOrca({ paired: '', after: first })
  second.clock.now = first.clock.now + 1000
  second.target.resume()
  two.open()
  await waitFor(() => second.gateway.sent.length > 0)

  expect(second.gateway.sent.map(sent => sent.text)).toEqual(['second'])
})

test('a message that arrives before the turns left from the last start are resumed does not write over them', async () => {
  const first = await startForOrca()
  const held = gate()
  first.orca.turns = [{ answer: 'old', during: () => held.opened }, { answer: 'new' }]
  first.gateway.receive({ ...messageFrom('SENDER1', 'old'), messageId: 'm-old' })
  await settle()
  await first.channel.stop()

  const second = await startForOrca({ paired: '', after: first })
  second.gateway.receive({ ...messageFrom('SENDER1', 'new'), messageId: 'm-new' })
  await settle()
  const saved = JSON.parse(readFileSync(join(first.stateDir, 'orca-turns.json'), 'utf8'))
  expect(saved.map((turn: { messageId: string }) => turn.messageId).sort()).toEqual(['m-new', 'm-old'])
  held.open()
})

test('a turn Orca ends before it answers the Stop still gets only the Stop\'s own words', async () => {
  const held = gate()
  const { gateway, orca } = await startForOrca({
    stopTurn: async () => {
      held.open()
      await settle()
      return true
    },
  })
  orca.turns = [{ outcome: 'cancelled', during: () => held.opened }]

  gateway.receive(messageFrom('SENDER1', 'hello'))
  await settle()
  gateway.receive(messageFrom('SENDER1', '停'))
  await waitFor(() => gateway.sent.length > 0)
  await settle()

  expect(gateway.sent.map(sent => sent.text)).toEqual(['已叫停 Bot 正在做的这一轮。'])
})

test('a Stop whose answer QQ refused is not taken again when QQ delivers it again', async () => {
  let stops = 0
  const { gateway } = await startForOrca({ stopTurn: async () => (stops++, true) })
  const stop = messageFrom('SENDER1', '停')
  gateway.refuse = () => new SendRefusedError('refused')
  gateway.receive(stop)
  await settle()
  gateway.refuse = () => undefined
  gateway.receive(stop)
  await settle()

  expect(stops).toBe(1)
})

test('an answer to the chat\'s last message goes without a quote, as Markdown', async () => {
  const { gateway, orca } = await startForOrca()
  orca.turn = { outcome: 'success', answer: '记好了' }

  gateway.receive({ ...messageFrom('SENDER1', '午饭 30'), quoteRef: 'REFIDX_1' })
  await waitFor(() => gateway.sent.length > 0)

  expect(gateway.sent.map(sent => sent.content)).toEqual([{ type: 'markdown', text: '记好了' }])
})

test('an answer quotes its message once another came after it, and the next answer quotes its own', async () => {
  const { gateway, orca } = await startForOrca()
  const held = gate()
  orca.turns = [
    { answer: '第一条的回答', during: () => held.opened },
    { answer: '第二条的回答' },
  ]

  gateway.receive({ ...messageFrom('SENDER1', '第一条'), quoteRef: 'REFIDX_A' })
  await settle()
  gateway.receive({ ...messageFrom('SENDER1', '第二条'), quoteRef: 'REFIDX_B' })
  await settle()
  held.open()
  await waitFor(() => gateway.sent.length >= 2)

  // The first answer was sent after the second message, so the second is no longer the chat's last either.
  expect(gateway.sent.map(sent => sent.content)).toEqual([
    { type: 'text', text: '第一条的回答', quoting: 'REFIDX_A' },
    { type: 'text', text: '第二条的回答', quoting: 'REFIDX_B' },
  ])
})

test('in a group QQ sends whole, an answer to the last message goes without a quote, @ or not', async () => {
  const { gateway, orca, stateDir } = await startForOrca()
  gateway.receive(groupMessageFrom('SENDER1', 'G1', 'register this group'))
  await settle()
  approvePairing(stateDir, 'a1b2c3', Date.UTC(2026, 11, 23, 9, 0, 0))
  await settle()
  gateway.sent.length = 0
  orca.turn = { outcome: 'success', answer: '记好了' }

  gateway.receive({ ...groupMessageFrom('SENDER1', 'G1', '晚饭 45', true, true), quoteRef: 'REFIDX_7' })
  await waitFor(() => gateway.sent.length > 0)

  expect(gateway.sent.map(sent => sent.content)).toEqual([{ type: 'markdown', text: '记好了' }])
})

test('qq_reply drops the quote of a message it sits directly under, and quotes it once something stands between', async () => {
  const { gateway, orca, callTool } = await startForOrca()
  const results: string[] = []
  orca.turn = { outcome: 'success', answer: 'NO_REPLY' }
  orca.duringTurn = async () => {
    for (const text of ['收到，已经派人去做了', '做完了']) {
      results.push((await callTool('qq_reply', { chat_id: 'SENDER1', text, reply_to: 'msg-q' })).text)
    }
  }

  gateway.receive({ ...messageFrom('SENDER1', '帮我查一下'), messageId: 'msg-q', quoteRef: 'REFIDX_Q' })
  await waitFor(() => gateway.sent.length >= 2)

  expect(gateway.sent.map(sent => sent.content)).toEqual([
    { type: 'markdown', text: '收到，已经派人去做了' },
    { type: 'text', text: '做完了', quoting: 'REFIDX_Q' },
  ])
  expect(results[0]).toContain('without the quote, because nothing came into the chat after that message')
  expect(results[1]).not.toContain('without the quote')
})

test('a result the Bot sends for an earlier message does not stand in for the answer to the message it is on', async () => {
  const { gateway, orca, callTool, clock } = await startForOrca()
  orca.turns = [
    { answer: '收到，已经派人去做了' },
    {
      answer: '第二个问题的回答',
      during: async () => {
        clock.now += 1000
        await callTool('qq_reply', { chat_id: 'SENDER1', text: '第一件做完了', reply_to: 'msg-a' })
      },
    },
  ]

  gateway.receive({ ...messageFrom('SENDER1', '帮我做件事'), messageId: 'msg-a', quoteRef: 'REFIDX_A' })
  await waitFor(() => gateway.sent.length === 1)
  clock.now += 10_000
  gateway.receive({ ...messageFrom('SENDER1', '第二个问题'), messageId: 'msg-b', quoteRef: 'REFIDX_B' })
  await waitFor(() => gateway.sent.length >= 3)

  expect(gateway.sent.map(sent => sent.text)).toEqual(['收到，已经派人去做了', '第一件做完了', '第二个问题的回答'])
})

test('in a group QQ sends only its mentions from, the answer quotes the message it answers', async () => {
  const { gateway, orca, stateDir } = await startForOrca()
  gateway.receive(groupMessageFrom('SENDER1', 'G1', 'register this group'))
  await settle()
  approvePairing(stateDir, 'a1b2c3', Date.UTC(2026, 11, 23, 9, 0, 0))
  await settle()
  gateway.sent.length = 0
  orca.turn = { outcome: 'success', answer: '记好了' }

  gateway.receive({ ...groupMessageFrom('SENDER1', 'G1', '晚饭 45'), quoteRef: 'REFIDX_7' })
  await waitFor(() => gateway.sent.length > 0)

  expect(gateway.sent.map(sent => sent.text)).toEqual(['记好了'])
  expect(gateway.sent[0]!.content).toEqual({ type: 'text', text: '记好了', quoting: 'REFIDX_7' })
})

test('finalAnswer takes the last thing the Bot wrote after the message and before the next one', () => {
  const entries = [
    { role: 'user', text: '<channel message_id="a">' },
    { role: 'assistant', text: 'one' },
    { role: 'assistant', kind: 'message', text: 'two' },
    { role: 'user', text: '<channel message_id="b">' },
    { role: 'assistant', text: 'three' },
  ]
  expect(finalAnswer(entries, 'a')).toBe('two')
  expect(finalAnswer(entries, 'b')).toBe('three')
  expect(finalAnswer(entries, 'c')).toBeUndefined()
})

test('finalAnswer takes only what the Bot wrote after its last tool call', () => {
  const entries = [
    { kind: 'message', role: 'user', text: '<channel message_id="a">' },
    { kind: 'message', role: 'assistant', text: 'let me look' },
    { kind: 'tool' },
  ]
  expect(finalAnswer(entries, 'a')).toBeUndefined()
  expect(finalAnswer([...entries, { kind: 'message', role: 'assistant', text: 'done' }], 'a')).toBe('done')
})

test('finalAnswer goes by the message\'s own tag, not a later message that repeats it', () => {
  const tag = '<channel source="qq" chat_id="group:G" message_id="a">'
  const entries = [
    { kind: 'message', role: 'user', text: `${tag}\nhi\n</channel>` },
    { kind: 'message', role: 'assistant', text: 'NO_REPLY' },
    { kind: 'message', role: 'user', text: `Please explain ${tag}` },
    { kind: 'message', role: 'assistant', text: 'private' },
  ]
  expect(finalAnswer(entries, 'a')).toBe('NO_REPLY')
  expect(finalAnswer([{ kind: 'message', role: 'user', text: 'quoted_message_id="a"' }], 'a')).toBeUndefined()
})
