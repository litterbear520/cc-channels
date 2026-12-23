import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Where Orca writes how to reach its running runtime: its socket and the
 * token a local client sends with each request. Orca rewrites it at every
 * start, so it is read again for each request.
 */
export function defaultRuntimeFile(): string {
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'orca', 'orca-runtime.json')
    : join(homedir(), '.config', 'orca', 'orca-runtime.json')
}

/** The JSON text Orca hashes to check that a request's fields are the ones its client declared. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
}

/** Sends one request to Orca's runtime over its local socket and returns its result. */
async function call(file: string, method: string, params: unknown, timeoutMs: number): Promise<any> {
  const runtime = JSON.parse(readFileSync(file, 'utf8'))
  const socket = runtime?.transports?.find((transport: any) => transport?.kind === 'unix')?.endpoint
  if (typeof socket !== 'string' || typeof runtime.authToken !== 'string') {
    throw new Error(`${file} names no local socket for Orca's runtime`)
  }
  const id = randomUUID()
  const line = await new Promise<string>((resolve, reject) => {
    const connection = connect(socket)
    let received = ''
    const deadline = setTimeout(() => {
      connection.destroy()
      reject(new Error(`Orca's runtime did not answer within ${timeoutMs / 1000} seconds`))
    }, timeoutMs)
    connection.on('connect', () => connection.write(`${JSON.stringify({ id, authToken: runtime.authToken, method, params })}\n`))
    connection.on('data', chunk => {
      received += chunk
      const end = received.indexOf('\n')
      if (end === -1) return
      clearTimeout(deadline)
      connection.end()
      resolve(received.slice(0, end))
    })
    connection.on('error', error => {
      clearTimeout(deadline)
      reject(error)
    })
  })
  const answer = JSON.parse(line)
  if (answer?.ok !== true) throw new Error(`Orca refused ${method}: ${answer?.error?.message ?? 'no reason given'}`)
  return answer.result
}

/**
 * Stops the turn a chat is running, as the Stop button in its Orca chat does.
 * Resolves true when a turn was stopped, false when the chat was not running one.
 * Orca has no command line for this, so it goes through Orca's local runtime
 * socket, the way Orca's own connectors stop a turn.
 */
export async function stopChatTurn(sessionId: string, { file = defaultRuntimeFile(), timeoutMs = 10_000 } = {}): Promise<boolean> {
  const method = 'agentSession.cancel'
  const result = await call(
    file,
    method,
    {
      envelope: {
        sessionId,
        clientOperationId: `${Date.now()}-${randomUUID().replaceAll('-', '')}`,
        // A chat's Stop is not held to the runtime's current fence; Orca wants a number.
        expectedRuntimeFence: 1,
        payloadFingerprint: createHash('sha256').update(canonical({ method, sessionId, fields: {} })).digest('hex'),
      },
    },
    timeoutMs,
  )
  if (result?.ok !== true) throw new Error(`Orca did not stop the turn: ${JSON.stringify(result?.error ?? result).slice(0, 300)}`)
  return result.value?.cancelled === true
}
