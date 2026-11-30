import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvePairing, changeGroup } from '../src/access.ts'
import { saveCredentials } from '../src/credentials.ts'
import { SendRefusedError, SendUnconfirmedError } from '../src/gateway.ts'
import { sentLogFile, type SentEntry } from '../src/sent-log.ts'
import { removeAfterTest } from './cleanup.ts'
import { credentials, groupMessageFrom, messageFrom, settle, startChannel, startWithPairedSender } from './start-channel.ts'

/*
 * The sent log: one line per request to send a message, with QQ's answer, so
 * that a message a Sender reports missing can be looked up and taken to QQ's
 * support.
 */

const DAY_MS = 24 * 60 * 60 * 1000
const modeOf = (path: string) => statSync(path).mode & 0o777
const sentLines = (stateDir: string): SentEntry[] =>
  existsSync(sentLogFile(stateDir))
    ? readFileSync(sentLogFile(stateDir), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    : []

/** Starts a Channel with SENDER1 paired, GROUP1 registered, and the sent log empty. */
async function startWithGroup() {
  const started = await startWithPairedSender('SENDER1')
  started.gateway.receive(groupMessageFrom('SENDER1', 'GROUP1'))
  await settle()
  const code = /pair ([0-9a-f]{6})/.exec(started.gateway.sent[0]!.text!)![1]!
  approvePairing(started.stateDir, code, started.clock.now)
  await settle()
  started.gateway.sent.length = 0
  started.gateway.attempts.length = 0
  writeFileSync(sentLogFile(started.stateDir), '')
  return started
}

test('a reply in a group is logged with how it was sent and what QQ answered, and without its text or IDs', async () => {
  const { gateway, stateDir, clock, callTool } = await startWithGroup()
  changeGroup(stateDir, 'GROUP1', { requireMention: false }, clock.now)
  const inbound = groupMessageFrom('SENDER1', 'GROUP1', 'which nodes work?', false)
  gateway.receive(inbound)
  await settle()

  const result = await callTool('reply', { chat_id: 'group:GROUP1', text: 'The **usual** ones.' })

  expect(result.isError).toBe(false)
  const [line, ...rest] = sentLines(stateDir)
  expect(rest).toEqual([])
  expect(line).toEqual({
    ts: '2026-11-11T09:00:00.000Z',
    delivery: expect.stringMatching(/^[0-9a-f]{8}$/),
    part: 1,
    try: 1,
    chat_type: 'group',
    chat_hash: expect.stringMatching(/^[0-9a-f]{12}$/),
    format: 'markdown',
    mode: 'passive',
    answering: inbound.messageId,
    sequence: 1,
    answering_mentioned: false,
    quoting: false,
    outcome: 'sent',
    http_status: 200,
    message_id: 'sent-1',
    trace_id: 'trace-sent-1',
  })
  const file = readFileSync(sentLogFile(stateDir), 'utf8')
  expect(file).not.toContain('usual')
  expect(file).not.toContain('GROUP1')
  expect(file).not.toContain('SENDER1')
  expect(modeOf(sentLogFile(stateDir))).toBe(0o600)
})

test('every try at one answer shares a delivery, and each message of it has its own part', async () => {
  const { gateway, stateDir, callTool } = await startWithPairedSender('SENDER1')
  gateway.receive(messageFrom('SENDER1', 'go'))
  await settle()
  writeFileSync(sentLogFile(stateDir), '')
  gateway.refuse = attempt =>
    attempt.content.type === 'markdown' ? new SendRefusedError('QQ refused the Markdown', { httpStatus: 400, bizCode: 304003 }) : undefined

  const result = await callTool('reply', { chat_id: 'SENDER1', text: 'x'.repeat(2500) })

  expect(result.isError).toBe(false)
  const lines = sentLines(stateDir)
  expect(lines.map(line => [line.part, line.try, line.format, line.outcome, line.http_status, line.biz_code])).toEqual([
    [1, 1, 'markdown', 'refused', 400, 304003],
    [1, 2, 'text', 'sent', 200, undefined],
    [2, 1, 'markdown', 'refused', 400, 304003],
    [2, 2, 'text', 'sent', 200, undefined],
  ])
  expect(new Set(lines.map(line => line.delivery)).size).toBe(1)
  expect(lines.map(line => line.chat_type)).toEqual(['direct', 'direct', 'direct', 'direct'])
  // A Direct chat message has no mention to record.
  expect(lines.every(line => line.answering_mentioned === undefined)).toBe(true)
})

test('the sent log shows which message carried the quote reply_to asked for', async () => {
  const { gateway, stateDir, callTool } = await startWithPairedSender('SENDER1')
  const question = { ...messageFrom('SENDER1', 'which one?'), quoteRef: 'REFIDX_question' }
  gateway.receive(question)
  await settle()
  writeFileSync(sentLogFile(stateDir), '')

  await callTool('reply', { chat_id: 'SENDER1', reply_to: question.messageId, text: 'this one' })
  gateway.refuse = attempt => ('quoting' in attempt.content ? new SendRefusedError('the quote is out of date') : undefined)
  await callTool('reply', { chat_id: 'SENDER1', reply_to: question.messageId, text: 'that one' })
  await callTool('reply', { chat_id: 'SENDER1', text: 'no quote' })

  expect(sentLines(stateDir).map(line => [line.format, line.outcome, line.quoting])).toEqual([
    ['text', 'sent', true],
    ['text', 'refused', true],
    ['text', 'sent', false],
    ['markdown', 'sent', false],
  ])
})

test('two answers get different deliveries', async () => {
  const { stateDir, callTool } = await startWithPairedSender('SENDER1')
  writeFileSync(sentLogFile(stateDir), '')

  await callTool('reply', { chat_id: 'SENDER1', text: 'one' })
  await callTool('reply', { chat_id: 'SENDER1', text: 'two' })

  const lines = sentLines(stateDir)
  expect(lines).toHaveLength(2)
  expect(lines[0]!.delivery).not.toBe(lines[1]!.delivery)
})

test('a message QQ takes without confirming it is reported as unconfirmed, logged, and not tried again', async () => {
  const { gateway, stateDir, callTool } = await startWithGroup()
  gateway.receive(groupMessageFrom('SENDER1', 'GROUP1', 'send the config'))
  await settle()
  gateway.refuse = () =>
    new SendUnconfirmedError('QQ took the message but answered with status 202, code 304023', {
      httpStatus: 202,
      bizCode: 304023,
      traceId: 'trace-held',
      auditId: 'audit-1',
    })

  const result = await callTool('reply', { chat_id: 'group:GROUP1', text: 'one\n\n' + 'x'.repeat(2500) })

  expect(result.isError).toBe(true)
  expect(result.text).toContain('part 1 of 2 of the text reached QQ, but QQ did not confirm that it will be shown')
  expect(result.text).toContain('status 202, code 304023')
  expect(result.text).toContain('it was not sent again, so ask the person whether it came')
  expect(result.text).toContain('the 1 message after it were not tried')
  expect(result.text).not.toContain('sent 1 message')
  // Neither as plain text nor as a Proactive message.
  expect(gateway.attempts).toHaveLength(1)
  expect(sentLines(stateDir)).toMatchObject([
    { format: 'markdown', mode: 'passive', outcome: 'unconfirmed', http_status: 202, biz_code: 304023, trace_id: 'trace-held', audit_id: 'audit-1' },
  ])
})

test('when the sent log cannot be written, the message is sent all the same', async () => {
  const { gateway, stateDir, callTool, logged } = await startWithPairedSender('SENDER1')
  // A directory where the file should be makes every write fail.
  rmSync(sentLogFile(stateDir), { force: true })
  mkdirSync(sentLogFile(stateDir))

  const result = await callTool('reply', { chat_id: 'SENDER1', text: 'still here' })

  expect(result.isError).toBe(false)
  expect(gateway.sent.map(message => message.text)).toEqual(['still here'])
  expect(logged.join('\n')).toContain('could not write a send to the sent log')
})

test('lines older than seven days leave the sent log at startup and once a day after', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'qq-channel-test-'))
  removeAfterTest(stateDir)
  saveCredentials(stateDir, credentials)
  const startup = Date.UTC(2026, 10, 11, 9, 0, 0)
  const line = (delivery: string, ageMs: number) => JSON.stringify({ ts: new Date(startup - ageMs).toISOString(), delivery })
  writeFileSync(
    sentLogFile(stateDir),
    [line('eight days old', 8 * DAY_MS), line('six days old', 6 * DAY_MS), '{"ts": "cut sh', line('today', 0)].join('\n') + '\n',
    { mode: 0o644 },
  )

  const { clock } = await startChannel({ stateDir, receivedLogPruneMs: 5 })
  await settle()

  expect(sentLines(stateDir).map(entry => entry.delivery)).toEqual(['six days old', 'today'])
  expect(modeOf(sentLogFile(stateDir))).toBe(0o600)

  clock.now += 2 * DAY_MS
  await settle()

  expect(sentLines(stateDir).map(entry => entry.delivery)).toEqual(['today'])
})
