import { join } from 'node:path'
import { createDatedLog, type DatedLog } from './dated-log.ts'

/** The file of messages the Channel passed on, one JSON object per line. */
export const receivedLogFile = (stateDir: string) => join(stateDir, 'received.jsonl')

/** How long a line stays in the received log. */
export const RECEIVED_LOG_DAYS = 7

/**
 * One line of the received log. The names match the attributes of the
 * Channel event, so that a program reading the log can rebuild the event.
 */
export interface ReceivedEntry {
  message_id: string
  chat_id: string
  sender_id: string
  /** When the Sender wrote it, as QQ reports it (ISO 8601). */
  ts: string
  /** The text of the Channel event. */
  text: string
  /** The names of the attachments, as the Channel event lists them; those of a quoted message start with `quoted: `. */
  attachments: string[]
}

/**
 * A record, outside the Claude Code session, of every message the Channel
 * passed on. When the session is replaced before it handled a message, a
 * program on the same machine can still find the message here.
 */
export type ReceivedLog = DatedLog<ReceivedEntry>

export function createReceivedLog({ stateDir, now }: { stateDir: string; now: () => number }): ReceivedLog {
  return createDatedLog({ path: receivedLogFile(stateDir), keepMs: RECEIVED_LOG_DAYS * 24 * 60 * 60 * 1000, now })
}
