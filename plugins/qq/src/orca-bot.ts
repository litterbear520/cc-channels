import type { Channel, ChannelEvent, OrcaBotTarget } from './channel.ts'

/** Runs the `orca` command line with the given arguments. */
export type OrcaCommand = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

export interface OrcaBotOptions {
  /** The Bot's name, as `orca bot list` shows it. */
  bot: string
  orca: OrcaCommand
  /** The command that approves a Pairing code on this computer. */
  approveCommand: (code: string) => string
  log?: (line: string) => void
  now?: () => number
  /** Waits between attempts to pass a message on while Orca is not answering. Injected by tests. */
  retryDelaysMs?: number[]
  /** The longest one `orca agent wait` may take, in seconds; Orca allows up to 600. */
  waitSeconds?: number
  /** How many times to wait again for a turn that is still running. */
  waitRounds?: number
}

/** What the Bot ends its final message with when it chose to send nothing, as Orca tells Bots to. */
export const QUIET_MARKER = 'NO_REPLY'

/** The most entries `orca agent read` returns. */
const READ_LIMIT = 100

/**
 * What a turn that wrote no answer is asked once, in the words Orca's own
 * connectors use, with the message it is about named in the tag.
 */
const RETRY_PROMPT =
  'Your turn for the QQ message that retry_of names ended without a written answer. Write the answer now from ' +
  'what you already have, without calling any more tools; if you wrote it earlier in that turn, write it again. ' +
  `If nothing needs saying, answer exactly ${QUIET_MARKER}.`

/** What each message's tag tells the Bot, where its owner does not see it. */
const ANSWER_REMINDER = 'Answer by ending your turn with the answer; it is sent to QQ for you.'

/** The Bot's chat seen as `orca agent read --json` gives it, newest last. */
interface ReadEntry {
  kind?: string
  role?: string
  text?: string
}

/** Where the Channel's own text goes in, rather than a QQ message. */
const fromChannel = (meta: ChannelEvent['meta']) => meta.kind === 'status' || meta.retry_of !== undefined

/** Text that cannot end the attribute or the tag it goes in. */
const attribute = (value: string) => value.replace(/[<>"&\p{Cc}]/gu, '')

/** A name shown as written in the bold line it goes in: Markdown's marks are escaped, not dropped. */
const shownName = (value: string) => attribute(value).trim().replace(/[\\`*_[\]~|#]/g, '\\$&')

/**
 * The event as the Bot reads it, and as its owner sees it in the Orca chat: a
 * bold line saying where it came from, then the same <channel> tag Claude
 * Code shows a Claude Code session inside an HTML comment, then the text. Orca
 * hides a chat message that starts with `<channel source=` (it takes it for
 * Claude Code's own channel notification) and draws no HTML comment, so the
 * owner sees the line and the text and the Bot reads all three. The comment
 * comes before the text so that a code fence the text leaves open cannot show
 * it. A message's comment also reminds the Bot how to answer.
 */
export function formatEvent(event: ChannelEvent): string {
  const { meta } = event
  const attributes = Object.entries({ source: 'qq', ...meta })
    .map(([key, value]) => `${key}="${attribute(value)}"`)
    .join(' ')
  const name = meta.user ? shownName(meta.user) : ''
  const own = fromChannel(meta)
  const where = own ? 'QQ 通道' : meta.chat_type === 'group' ? `${name ? `${name} · ` : ''}QQ 群` : 'QQ 私聊'
  return `**${where}**\n\n<!-- <channel ${attributes}>${own ? '' : ` ${ANSWER_REMINDER}`} -->\n\n${event.content}`
}

/**
 * Where the given inbound message's own tag is: the first entry that carries
 * its ID, or -1. With `retry_of`, the tag of the ask about it.
 */
function messageEntry(entries: ReadEntry[], messageId: string, key = 'message_id'): number {
  const marker = ` ${key}="${attribute(messageId)}"`
  return entries.findIndex(entry => entry.role === 'user' && entry.text?.includes(marker))
}

/**
 * The Bot's final message in the turn that took the given inbound message:
 * the last thing it wrote after that message and before the next one, and
 * after its last tool call, as Orca's own connectors take it; text written
 * before a tool call is the Bot thinking aloud. The message's own tag is the
 * first entry that carries its ID; a later message can only repeat it.
 */
export function finalAnswer(entries: ReadEntry[], messageId: string, key = 'message_id'): string | undefined {
  const start = messageEntry(entries, messageId, key)
  if (start === -1) return undefined
  let answer: string | undefined
  for (const entry of entries.slice(start + 1)) {
    if (entry.role === 'user') break
    if (entry.kind === 'tool') answer = undefined
    else if (entry.role === 'assistant' && (entry.kind ?? 'message') === 'message' && entry.text?.trim()) answer = entry.text.trim()
  }
  return answer
}

class OrcaCommandError extends Error {}

/**
 * Connects the Channel to an Orca Bot through the `orca` command line: each
 * message goes into the Bot's Home Chat as the owner's own words, and a turn
 * that ends without the Bot sending anything to QQ has its final message sent
 * there for it. A turn that wrote no answer is asked for one once, as Orca's
 * own connectors do.
 */
export function createOrcaBot({
  bot,
  orca,
  approveCommand,
  log = () => {},
  now = Date.now,
  retryDelaysMs = [2000, 5000, 15000],
  waitSeconds = 600,
  waitRounds = 6,
}: OrcaBotOptions): OrcaBotTarget & { attach(channel: Channel): void } {
  let channel: Channel | undefined
  /** The Home Chat's session ID, looked up again when Orca no longer takes it. */
  let homeChat: string | undefined
  /**
   * When the turn of the message sent before the latest one was seen to end.
   * The Home Chat takes one turn at a time, in order, so a reply made before
   * that belongs to an earlier message.
   */
  let previousTurnEnded: Promise<number> = Promise.resolve(-Infinity)
  /**
   * Text goes into the Home Chat one at a time, so that the order Orca takes
   * it in is the order previousTurnEnded is chained in.
   */
  let line: Promise<unknown> = Promise.resolve()

  async function run(args: string[]): Promise<any> {
    const { code, stdout, stderr } = await orca([...args, '--json'])
    let parsed: any
    try {
      parsed = JSON.parse(stdout)
    } catch {
      throw new OrcaCommandError(`orca ${args[0]} ${args[1]} failed (exit ${code}): ${(stderr || stdout).trim().slice(0, 300)}`)
    }
    if (parsed?.ok === false) {
      throw new OrcaCommandError(`orca ${args[0]} ${args[1]}: ${parsed.error?.message ?? 'refused'}`)
    }
    return parsed?.result ?? parsed
  }

  async function findHomeChat(): Promise<string> {
    const result = await run(['bot', 'chats', '--bot', bot])
    const home = (result?.chats ?? []).find((chat: any) => chat.home && !chat.closed)
    if (!home?.id) throw new OrcaCommandError(`Orca lists no open Home Chat for the bot ${bot}; check its name with orca bot list`)
    homeChat = home.id
    return home.id
  }

  /** Sends the text into the Home Chat and returns the request ID to wait on. */
  async function send(text: string): Promise<{ requestId: string; sessionId: string }> {
    const sessionId = homeChat ?? (await findHomeChat())
    try {
      const result = await run(['agent', 'send', `orca_session_id:${sessionId}`, text])
      const requestId = result?.receipt?.requestId ?? result?.requestId
      if (result?.status !== 'accepted' || !requestId) throw new OrcaCommandError(`Orca did not take the message: ${JSON.stringify(result).slice(0, 300)}`)
      return { requestId, sessionId }
    } catch (error) {
      // The Home Chat may have been replaced; the next try looks it up again.
      homeChat = undefined
      throw error
    }
  }

  async function sendWithRetries(text: string): Promise<{ requestId: string; sessionId: string }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await send(text)
      } catch (error) {
        if (attempt >= retryDelaysMs.length) throw error
        log(`could not pass a message to Orca, trying again: ${error instanceof Error ? error.message : error}`)
        await Bun.sleep(retryDelaysMs[attempt]!)
      }
    }
  }

  async function waitForTurn(requestId: string): Promise<any> {
    for (let round = 0; round < waitRounds; round++) {
      const { stdout } = await orca(['agent', 'wait', requestId, '--timeout', String(waitSeconds), '--json'])
      const verdict = JSON.parse(stdout)?.result
      if (verdict?.status !== 'timed_out') return verdict
    }
    return { status: 'timed_out' }
  }

  /**
   * Passes the text into the Home Chat in line, and starts waiting for its turn.
   * Returns when Orca took it, with when it was first tried, the turn, and when
   * the turn before it ended.
   */
  async function enter(text: string) {
    const entered = line.then(async () => {
      const sentAt = now()
      const sent = await sendWithRetries(text)
      const earlierTurnEnded = previousTurnEnded
      const turn = waitForTurn(sent.requestId)
      previousTurnEnded = turn.then(now, now)
      return { ...sent, sentAt, turn, earlierTurnEnded }
    })
    line = entered.catch(() => {})
    return entered
  }

  /**
   * After the turn, sends the Bot's final message to QQ if it sent nothing
   * there itself. A turn that wrote nothing is asked once (`retried` false),
   * and the ask's own turn is followed the same way.
   */
  async function followUp(
    verdict: any,
    since: number,
    sessionId: string,
    chatId: string,
    messageId: string,
    retried: boolean,
  ) {
    if (!channel) return
    if (verdict?.status === 'refused' || verdict?.status === 'fenced') {
      log(`Orca took a QQ message but its turn ended as ${verdict.status}; the Sender was told`)
      await channel.sendText(chatId, '这条消息没能交给 Bot，请稍后再发一次。')
      return
    }
    if (verdict?.status !== 'done' && verdict?.status !== 'shared') {
      log(`a QQ message's turn ended as ${verdict?.status ?? 'unknown'}; nothing was sent for it`)
      return
    }
    if (channel.repliedSince(chatId, since)) return
    if (verdict.status === 'done' && verdict.outcome !== 'success') {
      await channel.sendText(chatId, `这条消息没有处理完（${verdict.outcome ?? '原因不明'}），请稍后再发一次。`)
      return
    }
    const read = await run(['agent', 'read', `orca_session_id:${sessionId}`, '--limit', String(READ_LIMIT)])
    const entries: ReadEntry[] = read?.entries ?? []
    const key = retried ? 'retry_of' : 'message_id'
    if (messageEntry(entries, messageId, key) === -1) {
      log(`a QQ message's turn ran past the ${READ_LIMIT} entries orca agent read returns, so its answer was not found; the Sender was told`)
      await channel.sendText(chatId, '这一轮做的事太多，回答没能转回 QQ，请到 Orca 里看。')
      return
    }
    const answer = finalAnswer(entries, messageId, key)
    if (answer === undefined) {
      if (retried) {
        log('the Bot wrote no answer to a QQ message, even when asked again; the Sender was told')
        await channel.sendText(chatId, 'Bot 这一轮没有写出回答，请到 Orca 里看。')
        return
      }
      log('the Bot ended a turn for a QQ message without a written answer; it was asked once more')
      let asked: Awaited<ReturnType<typeof enter>>
      try {
        asked = await enter(formatEvent({ content: RETRY_PROMPT, meta: { chat_id: chatId, retry_of: messageId } }))
      } catch (error) {
        log(`could not ask the Bot again for its answer; the Sender was told: ${error instanceof Error ? error.message : error}`)
        await channel.sendText(chatId, 'Bot 这一轮没有写出回答，请到 Orca 里看。')
        return
      }
      const askVerdict = await asked.turn
      const askSince = askVerdict?.status === 'shared' ? asked.sentAt : Math.max(asked.sentAt, await asked.earlierTurnEnded)
      await followUp(askVerdict, askSince, asked.sessionId, chatId, messageId, true)
      return
    }
    if (answer === QUIET_MARKER || answer.endsWith(QUIET_MARKER)) return
    await channel.sendText(chatId, answer)
    log('the Bot ended a turn without sending to QQ; its final message was sent for it')
  }

  return {
    attach(attached) {
      channel = attached
    },
    approveCommand,
    async deliver(event) {
      const { chat_id: chatId, message_id: messageId } = event.meta
      let entered: Awaited<ReturnType<typeof enter>>
      try {
        entered = await enter(formatEvent(event))
      } catch (error) {
        // A problem report has no chat to tell, and a message's Sender would otherwise hear nothing.
        if (!chatId || !channel) throw error
        log(`could not pass a message to the Bot: ${error instanceof Error ? error.message : error}`)
        await channel.sendText(chatId, '这条消息没能交给 Bot，请稍后再发一次。')
        return
      }
      const { sessionId, sentAt, turn, earlierTurnEnded } = entered
      // A problem report has no chat to answer in.
      if (!chatId || !messageId) return
      void (async () => {
        const verdict = await turn
        // A shared turn is the earlier message's own, so only the send time divides it.
        const since = verdict?.status === 'shared' ? sentAt : Math.max(sentAt, await earlierTurnEnded)
        await followUp(verdict, since, sessionId, chatId, messageId, false)
      })().catch(error =>
        log(`could not check whether the Bot answered in QQ: ${error instanceof Error ? error.message : error}`),
      )
    },
  }
}
