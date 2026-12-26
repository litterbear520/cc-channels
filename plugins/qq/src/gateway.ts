import type { Credentials } from './credentials.ts'

/**
 * The only seam between the Channel and QQ. Everything that talks to the QQ
 * Bot API sits behind this interface, so tests run against a fake and the SDK
 * can be swapped without touching the Channel's logic.
 */
export interface QQGateway {
  /**
   * Connects to QQ and resolves once QQ has accepted the connection. From then
   * on the gateway keeps the connection alive by itself.
   *
   * Rejects with {@link CredentialsRejectedError} when QQ refuses the
   * credentials; the gateway does not try them again. Trouble reaching QQ does
   * not reject: the gateway keeps trying until it gets through.
   *
   * `events.onLost` is called if, after that, the connection ends for good: QQ
   * has shut the bot out, or has stopped accepting the credentials. Drops that
   * the gateway recovers from are not reported.
   *
   * `session` keeps the gateway session across restarts. The gateway resumes
   * the one `session.load` returns, so that QQ delivers what arrived while the
   * Channel was down, and starts a new one when there is none or QQ no longer
   * takes it back.
   */
  connect(credentials: Credentials, events: GatewayEvents, session: GatewaySessionStore): Promise<void>
  /**
   * Sends one message to a Direct chat or a Group chat, named by its chat ID:
   * as a Passive reply when `answering` names an inbound message of that chat,
   * otherwise as a Proactive message. Resolves with QQ's answer, which holds
   * the ID QQ gave the message.
   *
   * Rejects with {@link SendRefusedError} only when it is certain that QQ did
   * not take the message: QQ answered with an error, or the request never left.
   * Rejects with {@link SendUnconfirmedError} when QQ took the message but its
   * answer does not confirm that the message will be shown. Any other rejection
   * means the message may have arrived, for example when the connection broke
   * before QQ's answer came back.
   *
   * Every rejection that got as far as QQ's answer is a {@link SendError}
   * carrying what the answer said.
   */
  send(chatId: string, content: OutboundContent, answering?: PassiveReplyTarget): Promise<SendReceipt & { messageId: string }>
  /**
   * Shows the bot as typing in a Sender's Direct chat for a while, in answer
   * to one of their messages. It is not a message: QQ returns no ID for it, and
   * it does not use up a Passive reply's sequence number. QQ has no typing
   * status in a Group chat.
   */
  showTyping(senderId: string, messageId: string): Promise<void>
  /**
   * Uploads a file for one chat and resolves with QQ's reference to it, which
   * a `media` message to the same chat then sends. Rejects when QQ does not
   * take the file.
   */
  upload(chatId: string, file: OutboundFile): Promise<string>
  /**
   * Takes back a message the bot sent to a chat, so that it disappears for
   * everyone. QQ allows it only for a short while after the message was sent.
   * Rejects when QQ does not take the message back.
   */
  recall(chatId: string, messageId: string): Promise<void>
  /**
   * Fetches an inbound attachment's bytes. Rejects with
   * {@link AttachmentTooLargeError} as soon as more than `maxBytes` arrive,
   * without reading the rest, and rejects when QQ no longer serves the URL.
   */
  download(url: string, maxBytes: number): Promise<Uint8Array>
  /** Closes the connection. Safe to call when not connected. */
  close(): Promise<void>
}

export interface GatewayEvents {
  /** A message arrived in a Direct chat or a Group chat. QQ may deliver the same message more than once. */
  onMessage(message: InboundMessage): void
  /**
   * Someone pressed a button of a message the bot sent. The gateway has
   * already told QQ that the press was received.
   */
  onButton(press: ButtonPress): void
  onLost(error: Error): void
}

/**
 * What resuming a connection to QQ's gateway needs: the gateway session QQ
 * handed out, and the sequence number of the last event received in it.
 */
export interface GatewaySession {
  sessionId: string
  lastSeq: number | null
}

/** Where the gateway keeps its {@link GatewaySession}. The shape is the official SDK's session persistence port. */
export interface GatewaySessionStore {
  /** The saved gateway session, or null when there is none to resume. */
  load(): GatewaySession | null
  /** Called whenever the gateway session or its sequence number changes. */
  save(session: GatewaySession): void
  /** Called when QQ no longer takes the gateway session back. */
  clear(): void
}

/** One press of a button, in a Direct chat or a Group chat. */
export interface ButtonPress {
  /** QQ's ID for whoever pressed. The live test found it equal to their Sender ID in both kinds of chat. */
  senderId: string
  /** Set when the button was pressed in a Group chat. */
  groupId?: string
  /** The `data` the button was sent with. */
  data: string
}

/** A message a Sender wrote to the bot in a Direct chat, or wrote in a Group chat the bot is in. */
export interface InboundMessage {
  messageId: string
  /**
   * QQ's ID for the Sender, which also identifies their Direct chat. The live
   * check found a Sender has the same ID in a Group chat (`member_openid`) as
   * in their Direct chat (`user_openid`).
   */
  senderId: string
  /** The name the Sender shows in the group. QQ sends none in a Direct chat. */
  senderName?: string
  /** Set when the message was written in a Group chat. */
  group?: {
    /** QQ's `group_openid`. */
    id: string
    /** True when the message mentions the bot with an @. */
    mentionsBot: boolean
    /**
     * True when QQ sent it as one of all the group's messages, which it does
     * once the group's owner turns on "receive all messages"; false when QQ
     * sent it only because it mentions the bot.
     */
    wholeGroup: boolean
  }
  text: string
  /** When the Sender wrote it, as QQ reports it (ISO 8601). */
  timestamp: string
  /**
   * Set when the Sender wrote this as an answer to an earlier message, which
   * QQ sends along: its text, and its images and files (empty when it has none).
   */
  quoted?: { text: string; attachments: InboundAttachment[] }
  /** What an answer needs in order to quote this message, when QQ supplies it. */
  quoteRef?: QuoteRef
  /** Images and files sent with the message; empty when there are none. */
  attachments: InboundAttachment[]
}

/** A reference to an image or file a Sender sent. The bytes stay with QQ until downloaded. */
export interface InboundAttachment {
  /** Empty when QQ sent none, which has been seen only for an attachment of a quoted message. */
  url: string
  /** QQ's label: a MIME type such as `image/jpeg`, or `file`, `voice`. */
  contentType: string
  /** The Sender's file name. QQ replaces an image's name with one of its own. */
  name?: string
  /** Size in bytes, when QQ reports it. */
  size?: number
  /**
   * For a voice message: QQ's own speech recognition of it (`asr_refer_text`),
   * when QQ sends one. QQ calls it a reference result, so it can be wrong.
   */
  transcript?: string
  /**
   * For a voice message: the same recording converted by QQ to WAV
   * (`voice_wav_url`). `url` holds it in SILK, which few tools can open.
   */
  wavUrl?: string
}

/**
 * What one outbound message carries. QQ renders `markdown` and shows `text` as
 * written. Only `text` can quote: desktop QQ showed a Markdown message that
 * quoted another three times over, and a plain-text one once (2026-11-30).
 * The official SDK leaves the quote off Markdown too.
 */
export type OutboundContent =
  | { type: 'text'; text: string; quoting?: QuoteRef }
  | { type: 'markdown'; text: string; buttons?: Button[] }
  /** A file uploaded earlier with `upload`, named by the reference QQ returned for it. */
  | { type: 'media'; fileInfo: string }

/**
 * A button under a Markdown message. Pressing it sends nothing to the chat:
 * the press comes back through {@link GatewayEvents.onButton} with `data`.
 * Anyone who can see the message can press it.
 */
export interface Button {
  label: string
  /** What the button reads once it has been pressed. */
  pressedLabel: string
  data: string
  /** Shown highlighted. */
  primary?: boolean
}

/**
 * QQ's index for showing a message as quoted by another. It is not the message
 * ID: QQ hands it out with each inbound message, and a message sent with one
 * in `quoting` is displayed in the chat as an answer to that message.
 */
export type QuoteRef = string

/** A local file on its way to a Sender. */
export interface OutboundFile {
  data: Uint8Array
  /** The name the Sender sees for a file. QQ shows an image without one. */
  name: string
  /** `image` is displayed in the conversation; `file` arrives as a download. */
  kind: 'image' | 'file'
}

export interface PassiveReplyTarget {
  messageId: string
  /** QQ rejects a second Passive reply to the same message with the same number. Starts at 1. */
  sequence: number
}

/** QQ refused the AppID and AppSecret. Trying again with the same pair cannot succeed. */
export class CredentialsRejectedError extends Error {
  override readonly name = 'CredentialsRejectedError'
}

/**
 * What QQ's answer to one send request said, as far as an answer came. It
 * holds no text of the message and no Sender or Group ID.
 */
export interface SendReceipt {
  /** The HTTP status of QQ's answer; 0 when no answer arrived. */
  httpStatus: number
  /** QQ's `x-tps-trace-id`, which QQ's support asks for to look up a request. */
  traceId?: string
  /** The `code` or `err_code` QQ answered with, when it gave one. */
  bizCode?: number
  /** The ID QQ gave the message. */
  messageId?: string
  /** QQ's `ext_info.ref_idx` for the message: the index for quoting it. */
  refIdx?: string
  /** QQ's `audit_id`, which it hands out for a message held for review. */
  auditId?: string
}

/** A send that did not end in a confirmed message, with what QQ's answer said, if one came. */
export class SendError extends Error {
  override readonly name: string = 'SendError'
  constructor(
    message: string,
    readonly receipt?: SendReceipt,
  ) {
    super(message)
  }
}

/** QQ answered that it did not take a message, or the request never reached it. Sending another form is safe. */
export class SendRefusedError extends SendError {
  override readonly name = 'SendRefusedError'
}

/**
 * QQ took a message, but its answer does not confirm that the message will be
 * shown: it came without a message ID, with status 201 or 202, with a
 * non-zero code, or with an `audit_id`. Sending it again could show it twice.
 */
export class SendUnconfirmedError extends SendError {
  override readonly name = 'SendUnconfirmedError'
}

/** An attachment turned out larger than the most the caller would take. */
export class AttachmentTooLargeError extends Error {
  override readonly name = 'AttachmentTooLargeError'
}
