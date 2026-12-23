import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stopChatTurn } from '../src/orca-runtime.ts'
import { removeAfterTest } from './cleanup.ts'

/** A fake Orca runtime on a local socket: it records each request and answers with what the test gives. */
async function fakeRuntime(answer: (request: any) => unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-orca-runtime-test-'))
  removeAfterTest(dir)
  const socket = join(dir, 'runtime.sock')
  const requests: any[] = []
  const server = createServer(connection => {
    let received = ''
    connection.on('data', chunk => {
      received += chunk
      if (!received.includes('\n')) return
      const request = JSON.parse(received.trim())
      requests.push(request)
      connection.write(`${JSON.stringify({ id: request.id, ...(answer(request) as object) })}\n`)
    })
  })
  await new Promise<void>(resolve => server.listen(socket, resolve))
  const file = join(dir, 'orca-runtime.json')
  writeFileSync(file, JSON.stringify({ transports: [{ kind: 'websocket', endpoint: 'ws://x' }, { kind: 'unix', endpoint: socket }], authToken: 'token-1' }))
  return { file, requests, close: () => server.close() }
}

test('a Stop goes to Orca\'s runtime as the chat\'s Stop button sends it, and says whether a turn was stopped', async () => {
  const runtime = await fakeRuntime(() => ({ ok: true, result: { ok: true, value: { cancelled: true } } }))
  try {
    expect(await stopChatTurn('session-1', { file: runtime.file })).toBe(true)
  } finally {
    runtime.close()
  }

  const [request] = runtime.requests
  expect(request.method).toBe('agentSession.cancel')
  expect(request.authToken).toBe('token-1')
  const { envelope } = request.params
  expect(envelope.sessionId).toBe('session-1')
  expect(envelope.clientOperationId).toMatch(/^\d{13}-[0-9a-f]{32}$/)
  // Orca checks the declared fields against this digest of the method, the session and the fields.
  expect(envelope.payloadFingerprint).toBe(
    createHash('sha256').update('{"fields":{},"method":"agentSession.cancel","sessionId":"session-1"}').digest('hex'),
  )
})

test('a Stop when nothing runs resolves false, and one Orca refuses is an error', async () => {
  const idle = await fakeRuntime(() => ({ ok: true, result: { ok: true, value: { cancelled: false } } }))
  try {
    expect(await stopChatTurn('session-1', { file: idle.file })).toBe(false)
  } finally {
    idle.close()
  }
  const refusing = await fakeRuntime(() => ({ ok: false, error: { message: 'unauthorized' } }))
  try {
    await expect(stopChatTurn('session-1', { file: refusing.file })).rejects.toThrow('unauthorized')
  } finally {
    refusing.close()
  }
})

test('a Stop with no runtime file is an error', async () => {
  await expect(stopChatTurn('session-1', { file: join(tmpdir(), 'no-such-orca-runtime.json') })).rejects.toThrow()
})
