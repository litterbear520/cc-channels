#!/usr/bin/env bun
/**
 * QQ channel for an Orca Bot.
 *
 * Entry point: keeps the connection to QQ, passes each message into the Bot's
 * Home Chat with `orca agent send`, and serves the Channel's tools over HTTP
 * on this computer, for the Bot to add from its Connectors page by URL.
 *
 *   ORCA_BOT=<name> bun orca.ts        run (normally as a LaunchAgent or a systemd user service)
 *   ORCA_BOT=<name> bun orca.ts url    print the URL to add to the Bot
 */

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createChannel } from './src/channel.ts'
import { resolveStateDir } from './src/credentials.ts'
import { createOrcaBot } from './src/orca-bot.ts'
import { defaultRuntimeFile, stopChatTurn } from './src/orca-runtime.ts'
import { writeOwnerOnly } from './src/owner-only-file.ts'
import { createSdkGateway } from './src/sdk-gateway.ts'

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString()} qq channel: ${message}\n`)
}

const bot = process.env.ORCA_BOT
if (!bot) {
  log('set ORCA_BOT to the name of the Orca Bot to serve, as orca bot list shows it')
  process.exit(1)
}
const stateDir = resolveStateDir()
const port = Number(process.env.QQ_ORCA_PORT ?? 18799)
const orcaCli = process.env.ORCA_CLI ?? 'orca'
const runtimeFile = process.env.ORCA_RUNTIME_FILE ?? defaultRuntimeFile()

/** A path no other program on this computer can guess, kept so that the URL added to the Bot stays the same. */
function toolsPath(): string {
  const file = join(stateDir, 'orca-tools-path')
  if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  const path = `/${randomBytes(16).toString('hex')}/mcp`
  writeOwnerOnly(file, `${path}\n`)
  return path
}
const path = toolsPath()
const url = `http://127.0.0.1:${port}${path}`

if (process.argv[2] === 'url') {
  console.log(url)
  process.exit(0)
}

process.on('unhandledRejection', err => log(`unhandled rejection: ${err}`))
process.on('uncaughtException', err => log(`uncaught exception: ${err}`))

const target = createOrcaBot({
  bot,
  log,
  approveCommand: code => `bun access.ts pair ${code}`,
  stopTurn: sessionId => stopChatTurn(sessionId, { file: runtimeFile }),
  pendingFile: join(stateDir, 'orca-turns.json'),
  async orca(args) {
    const child = Bun.spawn([orcaCli, ...args], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { code, stdout, stderr }
  },
})
const channel = createChannel({
  gateway: createSdkGateway({ log, trace: process.env.QQ_CHANNEL_TRACE ? log : undefined }),
  stateDir,
  log,
  orca: target,
})
target.attach(channel)

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch: request => (new URL(request.url).pathname === path ? channel.handleHttp(request) : new Response('not found', { status: 404 })),
})
log(`serving the tools for ${bot}; add them once with: orca bot tools add $(ORCA_BOT=${bot} bun ${import.meta.path} url) --name qq --bot ${bot}`)

let shuttingDown = false
function shutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  log('shutting down')
  setTimeout(() => process.exit(0), 2000)
  server.stop()
  void channel.stop().finally(() => process.exit(0))
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

await channel.start()
// Once connected, so that an answer found at once can be sent.
target.resume()
