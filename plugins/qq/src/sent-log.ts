import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { groupIdOf } from './chat-id.ts'
import { createDatedLog, type DatedLog } from './dated-log.ts'

/** The file of send requests, one JSON object per line. */
export const sentLogFile = (stateDir: string) => join(stateDir, 'sent.jsonl')

/** How long a line stays in the sent log. */
export const SENT_LOG_DAYS = 7

/**
 * One line of the sent log: one request to send a message, and QQ's answer
 * to it. It holds no text and no Sender or Group ID, so that it can be shown
 * to QQ's support as it is.
 */
export interface SentEntry {
  /** When the request was made (ISO 8601, UTC). */
  ts: string
  /** Shared by every try of one call to reply, or of one message the Channel wrote itself. */
  delivery: string
  /** Which message of the delivery this try was for, from 1: a long answer and its files are several. */
  part: number
  /** Which try at that message, from 1. A Markdown message refused by QQ is tried again as text. */
  try: number
  chat_type: 'direct' | 'group'
  /** The first 12 hex digits of the chat ID's SHA-256, which tell chats apart without naming them. */
  chat_hash: string
  format: 'markdown' | 'text' | 'media'
  mode: 'passive' | 'proactive'
  /** The inbound message a Passive reply answered. */
  answering?: string
  /** The `msg_seq` of a Passive reply. */
  sequence?: number
  /** Whether the group message a Passive reply answered mentioned the bot. */
  answering_mentioned?: boolean
  /** Whether the message quoted another. */
  quoting: boolean
  /** `sent`: QQ confirmed it. `refused`: QQ certainly did not take it. `unconfirmed`: QQ took it without confirming it. `unknown`: no answer to tell. */
  outcome: 'sent' | 'refused' | 'unconfirmed' | 'unknown'
  /** 0 when no answer arrived. */
  http_status?: number
  biz_code?: number
  message_id?: string
  ref_idx?: string
  /** QQ's `x-tps-trace-id`. */
  trace_id?: string
  audit_id?: string
}

/**
 * A record of every send request and how QQ answered it. QQ has no receipt
 * that a message was shown in a group, so when a Sender reports one missing,
 * this is what can be compared with the messages that arrived, and handed to
 * QQ's support.
 */
export type SentLog = DatedLog<SentEntry>

export function createSentLog({ stateDir, now }: { stateDir: string; now: () => number }): SentLog {
  return createDatedLog({ path: sentLogFile(stateDir), keepMs: SENT_LOG_DAYS * 24 * 60 * 60 * 1000, now })
}

/** How the sent log names a chat. */
export function chatFields(chatId: string): Pick<SentEntry, 'chat_type' | 'chat_hash'> {
  return {
    chat_type: groupIdOf(chatId) === undefined ? 'direct' : 'group',
    chat_hash: createHash('sha256').update(chatId).digest('hex').slice(0, 12),
  }
}
