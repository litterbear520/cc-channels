import type { Credentials } from '../src/credentials.ts'
import {
  AttachmentTooLargeError,
  type ButtonPress,
  type GatewayEvents,
  type GatewaySession,
  type GatewaySessionStore,
  type SendRefusedError,
  type InboundMessage,
  type OutboundContent,
  type OutboundFile,
  type PassiveReplyTarget,
  type QQGateway,
  type SendReceipt,
} from '../src/gateway.ts'

/** One message the Channel asked QQ to send. */
export interface SendAttempt {
  /** The chat the message was for: a Sender's ID, or `group:` and a group's ID. */
  chatId: string
  content: OutboundContent
  /** The text of a text or Markdown message. */
  text?: string
  /** Set when the message went out as a Passive reply. */
  answering?: PassiveReplyTarget
}

export interface SentMessage extends SendAttempt {
  /** The message ID QQ returned. */
  id: string
}

/** In-memory QQ gateway. Tests drive the Channel through it instead of a real bot. */
export class FakeQQGateway implements QQGateway {
  /** The credentials of the live connection, or undefined when not connected. */
  connectedWith: Credentials | undefined
  connectAttempts = 0
  /** Set to make QQ refuse the next connection. */
  failNextConnectWith: Error | undefined
  /**
   * Set to make every message for which this returns an error fail with it.
   * A {@link SendRefusedError} is QQ refusing the message; any other error
   * leaves open whether QQ took it.
   */
  refuse: (attempt: SendAttempt) => Error | undefined = () => undefined
  /** Every message the Channel asked QQ to send, refused ones included, in order. */
  attempts: SendAttempt[] = []
  /** The messages QQ accepted, in order. */
  sent: SentMessage[] = []

  /** The files the Channel uploaded, in order. An upload's reference is `file-info-<n>`, counting from 1. */
  uploads: (OutboundFile & { chatId: string })[] = []
  /** Set to make QQ refuse every upload for which this returns an error. */
  refuseUpload: (file: OutboundFile) => Error | undefined = () => undefined
  /** The typing statuses the Channel showed, in order. */
  typing: { senderId: string; messageId: string }[] = []
  /** Set to make QQ refuse every typing status. */
  refuseTyping: Error | undefined
  /** The URLs the Channel fetched, in order. */
  downloads: string[] = []
  /** The attachments QQ serves, keyed by URL. */
  downloadable = new Map<string, Uint8Array>()

  /** The gateway session the last connect resumed, or undefined when it started a new one. */
  resumed: GatewaySession | undefined
  /** How many gateway sessions this fake started, by connecting without one to resume or after one was invalidated. */
  sessionsStarted = 0

  private events: GatewayEvents | undefined
  private sessionStore: GatewaySessionStore | undefined
  private session: GatewaySession | undefined

  async connect(credentials: Credentials, events: GatewayEvents, sessionStore: GatewaySessionStore): Promise<void> {
    this.connectAttempts++
    const failure = this.failNextConnectWith
    if (failure) {
      this.failNextConnectWith = undefined
      throw failure
    }
    this.connectedWith = credentials
    this.events = events
    this.sessionStore = sessionStore
    // As the SDK does: resume the saved gateway session when there is one, otherwise start one.
    const saved = sessionStore.load()
    this.resumed = saved ?? undefined
    if (saved) {
      this.session = { ...saved }
      sessionStore.save(this.session)
    } else {
      this.startSession()
    }
  }

  private startSession(): void {
    this.sessionsStarted++
    this.session = { sessionId: `gateway-session-${this.sessionsStarted}`, lastSeq: null }
    this.sessionStore?.save(this.session)
  }

  /** QQ answers that the gateway session cannot be resumed: the gateway clears it and starts a new one. */
  invalidateSession(): void {
    this.sessionStore?.clear()
    this.startSession()
  }

  /** Delivers a Direct chat or Group chat message, as QQ would. */
  receive(message: InboundMessage): void {
    // QQ numbers every event of a gateway session, and the SDK saves the number before handing the event on.
    if (this.session) {
      this.session.lastSeq = (this.session.lastSeq ?? 0) + 1
      this.sessionStore?.save(this.session)
    }
    this.events?.onMessage(message)
  }

  /** Delivers the press of a button, as QQ would. */
  press(press: ButtonPress): void {
    this.events?.onButton(press)
  }

  /** Ends the live connection for good, as when QQ bans the bot. */
  loseConnection(error: Error): void {
    this.connectedWith = undefined
    this.events?.onLost(error)
  }

  /** Set to change what QQ answers to a message it accepts. */
  answer: (attempt: SendAttempt, id: string) => SendReceipt & { messageId: string } = (_attempt, id) => ({
    httpStatus: 200,
    traceId: `trace-${id}`,
    messageId: id,
  })

  async send(chatId: string, content: OutboundContent, answering?: PassiveReplyTarget): Promise<SendReceipt & { messageId: string }> {
    const attempt: SendAttempt = {
      chatId,
      content,
      ...('text' in content ? { text: content.text } : {}),
      ...(answering ? { answering } : {}),
    }
    this.attempts.push(attempt)
    const failure = this.refuse(attempt)
    if (failure) throw failure
    const id = `sent-${this.sent.length + 1}`
    this.sent.push({ ...attempt, id })
    return this.answer(attempt, id)
  }

  async upload(chatId: string, file: OutboundFile): Promise<string> {
    const failure = this.refuseUpload(file)
    if (failure) throw failure
    this.uploads.push({ ...file, chatId })
    return `file-info-${this.uploads.length}`
  }

  /** The messages the Channel took back, in order. */
  recalled: { chatId: string; messageId: string }[] = []
  /** Set to make QQ refuse every recall. */
  refuseRecall: Error | undefined

  async recall(chatId: string, messageId: string): Promise<void> {
    if (this.refuseRecall) throw this.refuseRecall
    this.recalled.push({ chatId, messageId })
  }

  async showTyping(senderId: string, messageId: string): Promise<void> {
    if (this.refuseTyping) throw this.refuseTyping
    this.typing.push({ senderId, messageId })
  }

  async download(url: string, maxBytes: number): Promise<Uint8Array> {
    this.downloads.push(url)
    const bytes = this.downloadable.get(url)
    if (!bytes) throw new Error('QQ answered 404 for the attachment')
    if (bytes.byteLength > maxBytes) throw new AttachmentTooLargeError(`the attachment is over ${maxBytes} bytes`)
    return bytes
  }

  async close(): Promise<void> {
    this.connectedWith = undefined
  }
}
