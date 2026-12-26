import { randomUUID } from 'node:crypto'
import { groupIdOf } from './chat-id.ts'
import { SendError, SendRefusedError, SendUnconfirmedError, type OutboundContent, type QQGateway, type SendReceipt } from './gateway.ts'
import { chatFields, type SentEntry } from './sent-log.ts'

/**
 * QQ's documented limits on Passive replies in a Direct chat. The live check
 * reached neither for the bot's creator; they are kept as conservative
 * constants for Senders who may be held to them.
 */
export const PASSIVE_REPLY_WINDOW_MS = 60 * 60 * 1000
export const PASSIVE_REPLIES_PER_MESSAGE = 4
/**
 * QQ's documented limits in a Group chat since 2026-11-17, when the window grew
 * from 5 to 60 minutes. QQ allows 50 replies instead of 5 when the bot's
 * developer is an owner or administrator of the group, which the server cannot
 * tell, so it keeps the 5 that hold for every group.
 */
export const GROUP_PASSIVE_REPLY_WINDOW_MS = 60 * 60 * 1000
export const GROUP_PASSIVE_REPLIES_PER_MESSAGE = 5

const limitsOf = (chatId: string) =>
  groupIdOf(chatId) === undefined
    ? { windowMs: PASSIVE_REPLY_WINDOW_MS, replies: PASSIVE_REPLIES_PER_MESSAGE }
    : { windowMs: GROUP_PASSIVE_REPLY_WINDOW_MS, replies: GROUP_PASSIVE_REPLIES_PER_MESSAGE }

/** Chats whose latest message is remembered. Unknown Senders' are among them, so it is bounded. */
const REMEMBERED_CHATS = 1000

interface LatestInbound {
  messageId: string
  /** Set for a group message: whether it mentioned the bot. */
  mentionsBot?: boolean
  arrivedAt: number
  /** Passive replies tried against the message. QQ rejects a reused sequence number, so each try takes a new one. */
  attempts: number
  /**
   * Passive replies counted against QQ's limit: those QQ accepted, those still
   * on their way, and those whose outcome is unknown. A slot is taken before
   * sending, so that messages sent at the same time cannot all take the last one.
   */
  used: number
}

/** What the Channel knows of the end of one chat. */
interface ChatTail {
  /** The chat's last inbound message, unless something was sent to the chat after it. */
  lastInbound?: string
  /**
   * Whether QQ sent that message as one of all the group's messages, so that
   * none written before it went unseen. Without the group's "receive all
   * messages" setting, QQ sends only the messages that mention the bot.
   */
  wholeGroup: boolean
}

/**
 * The connection failed in a way that leaves open whether QQ took the message.
 * It is not sent again, in any form, so that the Sender never gets it twice.
 */
export class DeliveryUnknownError extends Error {
  override readonly name: string = 'DeliveryUnknownError'
}

/** QQ took the message but did not confirm that it will be shown. It is not sent again either. */
export class DeliveryUnconfirmedError extends DeliveryUnknownError {
  override readonly name = 'DeliveryUnconfirmedError'
}

/** Ties the messages of one call to reply together in the sent log. */
export interface DeliveryTag {
  delivery: string
  /** Which message of the call this is, from 1. */
  part: number
}

/** A tag for a delivery of its own. */
export const newDeliveryTag = (): DeliveryTag => ({ delivery: randomUUID().slice(0, 8), part: 1 })

export interface ReplyPolicy {
  /**
   * Records that a message arrived in a chat, before anything decides whether
   * it is answered, so that the Channel knows the chat's last message.
   * `wholeGroup` is set for a group message.
   */
  noteArrival(chatId: string, messageId: string, wholeGroup?: boolean): void
  /**
   * Whether the given inbound message is surely the last one in its chat:
   * nothing arrived in the chat or was sent there after it, and, in a group,
   * QQ sent it as one of all the group's messages, so none went unseen. An
   * answer to it then needs no quote, as nothing stands between them.
   */
  isLatestInChat(chatId: string, messageId: string): boolean
  /** Records that a message arrived in a chat. The next messages to that chat are Passive replies to this one. */
  noteInbound(chatId: string, messageId: string, mentionsBot?: boolean): void
  /**
   * Sends one message to a chat and resolves with its ID. `forms` holds the
   * same message in order of preference, such as Markdown and then plain text.
   *
   * While QQ's window and count allow, it is a Passive reply to the chat's
   * latest message; if QQ refuses every form, the last form is sent once as a
   * Proactive message. Otherwise each form is tried as a Proactive message.
   * Only a refusal ({@link SendRefusedError}) moves on to the next try.
   *
   * Rejects with every refusal named when nothing got through, and with
   * {@link DeliveryUnknownError}, without trying anything more, when QQ may
   * have taken a try: {@link DeliveryUnconfirmedError} when QQ answered that
   * it took it without confirming it. Nothing is queued or tried again later.
   *
   * Each try is passed to `onTry` as a line of the sent log, under `tag`.
   */
  deliver(chatId: string, forms: OutboundContent[], tag?: DeliveryTag): Promise<string>
}

const outcomeOf = (error: unknown): SentEntry['outcome'] =>
  error instanceof SendRefusedError ? 'refused' : error instanceof SendUnconfirmedError ? 'unconfirmed' : 'unknown'

/** The sent log's fields for QQ's answer. */
function answerFields(receipt: SendReceipt | undefined): Partial<SentEntry> {
  if (!receipt) return {}
  return {
    http_status: receipt.httpStatus,
    ...(receipt.bizCode !== undefined ? { biz_code: receipt.bizCode } : {}),
    ...(receipt.messageId ? { message_id: receipt.messageId } : {}),
    ...(receipt.refIdx ? { ref_idx: receipt.refIdx } : {}),
    ...(receipt.traceId ? { trace_id: receipt.traceId } : {}),
    ...(receipt.auditId ? { audit_id: receipt.auditId } : {}),
  }
}

export function createReplyPolicy({
  gateway,
  now,
  onTry = () => {},
}: {
  gateway: QQGateway
  now: () => number
  /** Receives one line of the sent log per try. It must not throw. */
  onTry?: (entry: SentEntry) => void
}): ReplyPolicy {
  const latest = new Map<string, LatestInbound>()
  const tails = new Map<string, ChatTail>()
  /**
   * Marks a chat as having had something sent after the inbound message that
   * was its last when the send began. One that arrived while QQ was answering
   * the send is left as the last: QQ had taken the send before it.
   */
  const noteOutbound = (chatId: string, lastWhenSent: string | undefined) => {
    const tail = tails.get(chatId)
    if (tail && tail.lastInbound === lastWhenSent) tail.lastInbound = undefined
  }

  return {
    noteArrival(chatId, messageId, wholeGroup) {
      // Deleted first so that the chat moves to the end, which is the newest.
      tails.delete(chatId)
      tails.set(chatId, { lastInbound: messageId, wholeGroup: wholeGroup === true })
      if (tails.size > REMEMBERED_CHATS) tails.delete(tails.keys().next().value!)
    },

    isLatestInChat(chatId, messageId) {
      const tail = tails.get(chatId)
      if (!tail || tail.lastInbound !== messageId) return false
      return groupIdOf(chatId) === undefined || tail.wholeGroup
    },

    noteInbound(chatId, messageId, mentionsBot) {
      // Deleted first so that the chat moves to the end, which is the newest.
      latest.delete(chatId)
      latest.set(chatId, { messageId, ...(mentionsBot !== undefined ? { mentionsBot } : {}), arrivedAt: now(), attempts: 0, used: 0 })
      if (latest.size > REMEMBERED_CHATS) latest.delete(latest.keys().next().value!)
    },

    async deliver(chatId, forms, { delivery, part } = newDeliveryTag()) {
      const refusals: string[] = []
      let tries = 0
      /** Resolves with the message ID, or with undefined when QQ refused it. */
      const attempt = async (content: OutboundContent, answering?: LatestInbound): Promise<string | undefined> => {
        const mode = answering ? 'Passive reply' : 'Proactive message'
        const target = answering && { messageId: answering.messageId, sequence: ++answering.attempts }
        const line: SentEntry = {
          ts: new Date(now()).toISOString(),
          delivery,
          part,
          try: ++tries,
          ...chatFields(chatId),
          format: content.type,
          mode: target ? 'passive' : 'proactive',
          ...(target ? { answering: target.messageId, sequence: target.sequence } : {}),
          ...(answering?.mentionsBot !== undefined ? { answering_mentioned: answering.mentionsBot } : {}),
          quoting: content.type === 'text' && content.quoting !== undefined,
          outcome: 'unknown',
        }
        const lastWhenSent = tails.get(chatId)?.lastInbound
        try {
          const receipt = await gateway.send(chatId, content, target)
          noteOutbound(chatId, lastWhenSent)
          onTry({ ...line, outcome: 'sent', ...answerFields(receipt) })
          return receipt.messageId
        } catch (error) {
          // A try that may have reached QQ may show in the chat, after the last inbound message.
          if (!(error instanceof SendRefusedError)) noteOutbound(chatId, lastWhenSent)
          onTry({ ...line, outcome: outcomeOf(error), ...answerFields(error instanceof SendError ? error.receipt : undefined) })
          const reason = `${mode} as ${content.type}: ${error instanceof Error ? error.message : String(error)}`
          if (!(error instanceof SendRefusedError)) {
            const before = refusals.length > 0 ? `, after ${refusals.join('; ')}` : ''
            if (error instanceof SendUnconfirmedError) {
              throw new DeliveryUnconfirmedError(`QQ took the message without confirming it will be shown (${reason}${before})`)
            }
            throw new DeliveryUnknownError(`QQ may or may not have taken the message (${reason}${before})`)
          }
          refusals.push(reason)
          return undefined
        }
      }

      const inbound = latest.get(chatId)
      const limits = limitsOf(chatId)
      const passive =
        inbound && now() - inbound.arrivedAt < limits.windowMs && inbound.used < limits.replies ? inbound : undefined
      if (passive) {
        // Taken before anything is awaited; given back only when QQ refused every form.
        passive.used++
        for (const form of forms) {
          const id = await attempt(form, passive)
          if (id !== undefined) return id
        }
        passive.used--
      }
      // After a refused Passive reply only the last form, the plainest, is tried as a Proactive message.
      for (const form of passive ? [forms.at(-1)!] : forms) {
        const id = await attempt(form)
        if (id !== undefined) return id
      }
      throw new Error(`QQ did not accept the message (${refusals.join('; ')})`)
    },
  }
}
