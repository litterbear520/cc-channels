import { existsSync, readFileSync } from 'node:fs'
import type { Channel, ChannelEvent, OrcaBotTarget } from './channel.ts'
import { writeOwnerOnly } from './owner-only-file.ts'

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
  /** Stops the turn the given chat is running; true when one was stopped. Without it a Stop from QQ is refused. */
  stopTurn?: (sessionId: string) => Promise<boolean>
  /**
   * Where the turns still owed a follow-up are kept, so that after a restart
   * the Channel waits for them again. Without it they are kept in memory only.
   */
  pendingFile?: string
}

/** A message whose turn the Channel still has to follow up, as kept in the pending file. */
interface PendingTurn {
  requestId: string
  sessionId: string
  chatId: string
  messageId: string
  /** When the message was first tried. */
  sentAt: number
  /** From when a reply by the Bot counts as this message's, once the turn before it ended. */
  since?: number
  /** Whether this is the ask about a turn that wrote no answer. */
  retried: boolean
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
const ANSWER_REMINDER =
  'Answer by ending your turn with the answer; it is sent to QQ for you. When you start a worker for this message, ' +
  'send the acknowledgement now and the result later with qq_reply, reply_to set to this message_id.'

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

/** Orca could not be asked about a turn for now; the turn is kept for a later try. */
class OrcaUnreachableError extends Error {}

/** Turns kept longer than this are no longer waited for after a restart. */
const PENDING_KEEP_MS = 24 * 60 * 60 * 1000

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
  stopTurn,
  pendingFile,
}: OrcaBotOptions): OrcaBotTarget & { attach(channel: Channel): void; resume(): void } {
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
  /** When a Stop from QQ last stopped a turn: a turn it cut short needs no word of its own. */
  let stoppedAt = -Infinity

  const pending = new Map<string, PendingTurn>()
  function keep(turn: PendingTurn): void {
    pending.set(turn.requestId, turn)
    savePending()
  }
  function settle(requestId: string): void {
    if (pending.delete(requestId)) savePending()
  }
  function savePending(): void {
    if (!pendingFile) return
    try {
      writeOwnerOnly(pendingFile, JSON.stringify([...pending.values()]))
    } catch (error) {
      log(`could not save the turns still to follow up: ${error instanceof Error ? error.message : error}`)
    }
  }
  function loadPending(): PendingTurn[] {
    if (!pendingFile || !existsSync(pendingFile)) return []
    try {
      const turns = JSON.parse(readFileSync(pendingFile, 'utf8'))
      if (!Array.isArray(turns)) return []
      return turns.filter(turn => typeof turn?.requestId === 'string' && turn.sentAt > now() - PENDING_KEEP_MS)
    } catch (error) {
      log(`could not read the turns still to follow up; they are dropped: ${error instanceof Error ? error.message : error}`)
      return []
    }
  }
  // Read before any message arrives, so that a new one saved first does not write over them.
  const left = loadPending()
  for (const turn of left) pending.set(turn.requestId, turn)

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
    for (let round = 0, failures = 0; round < waitRounds; ) {
      let verdict: any
      try {
        const { stdout } = await orca(['agent', 'wait', requestId, '--timeout', String(waitSeconds), '--json'])
        verdict = JSON.parse(stdout)?.result
        if (!verdict) throw new Error(`no result in ${stdout.trim().slice(0, 200) || 'empty output'}`)
      } catch (error) {
        // Orca not running yet, or busy: tried again, then kept for the next start.
        if (failures >= retryDelaysMs.length) {
          throw new OrcaUnreachableError(`orca agent wait failed: ${error instanceof Error ? error.message : error}`)
        }
        await Bun.sleep(retryDelaysMs[failures++]!)
        continue
      }
      if (verdict.status !== 'timed_out') return verdict
      round++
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

  /** Waits for a kept turn to end, follows it up, and forgets it. */
  async function follow(turn: PendingTurn, ended: Promise<any>, earlierTurnEnded: Promise<number>) {
    // Saved as soon as the turn before ends, so that a restart before this one ends still divides them there.
    if (turn.since === undefined) {
      void earlierTurnEnded.then(end => {
        const current = pending.get(turn.requestId)
        if (current && current.since === undefined) keep({ ...current, since: Math.max(current.sentAt, end) })
      })
    }
    let kept = false
    try {
      const verdict = await ended
      const latest = pending.get(turn.requestId) ?? turn
      // A shared turn is the earlier message's own, so only the send time divides it.
      const since =
        verdict?.status === 'shared' ? turn.sentAt : (latest.since ?? Math.max(turn.sentAt, await earlierTurnEnded))
      await followUp(verdict, { ...turn, since })
    } catch (error) {
      if (!(error instanceof OrcaUnreachableError)) throw error
      kept = true
      log(`${error.message}; the turn is kept, to be followed up after the next start`)
    } finally {
      if (!kept) settle(turn.requestId)
    }
  }

  /**
   * After the turn, sends the Bot's final message to QQ if it sent nothing
   * there itself, quoting the message when it is no longer the chat's last. A turn that wrote nothing is
   * asked once, and the ask's own turn is followed the same way.
   */
  async function followUp(verdict: any, turn: PendingTurn & { since: number }) {
    const { since, sessionId, chatId, messageId, retried } = turn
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
    if (channel.repliedSince(chatId, since, messageId)) return
    if (verdict.status === 'done' && verdict.outcome !== 'success' && stoppedAt >= since) {
      log(`a QQ message's turn was stopped from QQ (${verdict.outcome ?? 'no outcome'}); nothing more was sent for it`)
      return
    }
    if (verdict.status === 'done' && verdict.outcome !== 'success') {
      await channel.sendText(chatId, `这条消息没有处理完（${verdict.outcome ?? '原因不明'}），请稍后再发一次。`)
      return
    }
    let read: any
    try {
      read = await run(['agent', 'read', `orca_session_id:${sessionId}`, '--limit', String(READ_LIMIT)])
    } catch (error) {
      throw new OrcaUnreachableError(`orca agent read failed: ${error instanceof Error ? error.message : error}`)
    }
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
      const ask: PendingTurn = { ...turn, requestId: asked.requestId, sessionId: asked.sessionId, sentAt: asked.sentAt, retried: true }
      delete ask.since
      // Kept before the message is forgotten, so that a restart follows the ask and does not ask again.
      keep(ask)
      settle(turn.requestId)
      await follow(ask, asked.turn, asked.earlierTurnEnded)
      return
    }
    if (answer === QUIET_MARKER || answer.endsWith(QUIET_MARKER)) return
    await channel.sendText(chatId, answer, channel.isLatestInChat(chatId, messageId) ? undefined : messageId)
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
      const { requestId, sessionId, sentAt, turn, earlierTurnEnded } = entered
      // A problem report has no chat to answer in.
      if (!chatId || !messageId) return
      const kept: PendingTurn = { requestId, sessionId, chatId, messageId, sentAt, retried: false }
      keep(kept)
      void follow(kept, turn, earlierTurnEnded).catch(error =>
        log(`could not check whether the Bot answered in QQ: ${error instanceof Error ? error.message : error}`),
      )
    },

    /**
     * Waits again for the turns that had not ended when the Channel last
     * stopped, in the order they were sent, and follows each up.
     */
    resume() {
      const turns = left.filter(turn => pending.has(turn.requestId))
      if (turns.length === 0) return
      log(`waiting again for ${turns.length} ${turns.length === 1 ? 'turn' : 'turns'} that had not ended at the last stop`)
      let earlier: Promise<number> = previousTurnEnded
      for (const turn of turns.sort((a, b) => a.sentAt - b.sentAt)) {
        const ended = waitForTurn(turn.requestId)
        const earlierTurnEnded = earlier
        earlier = ended.then(now, now)
        void follow(turn, ended, earlierTurnEnded).catch(error =>
          log(`could not check whether the Bot answered in QQ: ${error instanceof Error ? error.message : error}`),
        )
      }
      previousTurnEnded = earlier
    },

    async stop() {
      if (!stopTurn) throw new Error('this Channel was started without a way to stop a turn')
      // Marked before asking: Orca can end the turn before it answers the Stop.
      stoppedAt = now()
      return stopTurn(homeChat ?? (await findHomeChat()))
    },
  }
}
