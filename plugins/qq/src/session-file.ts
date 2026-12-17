import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { GatewaySession, GatewaySessionStore } from './gateway.ts'
import { writeOwnerOnly } from './owner-only-file.ts'

/** The file that keeps the gateway session across restarts. */
export const sessionFile = (stateDir: string) => join(stateDir, 'session.json')

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Whether a process with this ID is running. Signal 0 checks without sending anything. */
function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export interface SessionFile extends GatewaySessionStore {
  /**
   * Waits up to `timeoutMs` for the process named in the file to exit. When
   * Claude Code restarts a server, the old one takes up to two seconds to
   * shut down after the new one has started.
   */
  waitForKeeper(timeoutMs: number): Promise<void>
  /** False when another running Channel keeps the file, so that this one writes nothing that a restart reads. */
  keptHere(): boolean
}

/**
 * Keeps the gateway session in the state directory, so that a restarted
 * Channel resumes it and QQ delivers the messages that arrived in between.
 *
 * The file names the AppID it belongs to: a gateway session of another bot,
 * left behind when the credentials were changed, is not resumed.
 *
 * The file also names the process that keeps it. Every Claude Code session
 * with the plugin enabled starts a Channel, and resuming a gateway session
 * moves it to the new connection: QQ stops delivering to the Channel that was
 * using it, though its connection stays open. So while the process named in
 * the file is running, another Channel leaves the file alone and starts a
 * gateway session of its own; QQ delivers every message to each gateway
 * session of the bot, as it does for the Discord plugin's connections.
 */
export function createSessionFile({
  stateDir,
  appId,
  log,
  pid = process.pid,
  isRunning = processIsRunning,
}: {
  stateDir: string
  appId: string
  log: (line: string) => void
  /** The ID of this process, written into the file. */
  pid?: number
  isRunning?: (pid: number) => boolean
}): SessionFile {
  const path = sessionFile(stateDir)
  // The gateway saves after every event, so a lasting failure is logged once until a save works again.
  let saveFailing = false
  // Set when another running Channel keeps the file; this one then never writes or removes it.
  let keptByAnother = false

  function read(): { appId?: unknown; sessionId?: unknown; lastSeq?: unknown; pid?: unknown } | null {
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log(`could not read the saved gateway session, so a new one is started: ${errorText(error)}`)
      }
      return null
    }
  }

  /** The process of another Channel of this bot that keeps the file and is running, if there is one. */
  function runningKeeper(): number | undefined {
    let saved
    try {
      saved = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      return undefined
    }
    const keeper = saved?.appId === appId ? saved.pid : undefined
    return typeof keeper === 'number' && keeper !== pid && isRunning(keeper) ? keeper : undefined
  }

  function write(content: object): void {
    try {
      writeOwnerOnly(path, `${JSON.stringify({ appId, ...content, pid })}\n`)
      saveFailing = false
    } catch (error) {
      if (!saveFailing) {
        log(`could not save the gateway session, so a restart will start a new one: ${errorText(error)}`)
      }
      saveFailing = true
    }
  }

  return {
    async waitForKeeper(timeoutMs) {
      const until = Date.now() + timeoutMs
      while (runningKeeper() !== undefined && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100))
    },

    keptHere: () => !keptByAnother,

    load() {
      const keeper = runningKeeper()
      if (keeper !== undefined) {
        keptByAnother = true
        log(
          `the Channel of process ${keeper} is using the saved gateway session, so this one starts its own ` +
            'and a restart of this one will not catch up on missed messages',
        )
        return null
      }
      const saved = read()
      const resumable =
        saved?.appId === appId && typeof saved.sessionId === 'string' && saved.sessionId !== ''
          ? { sessionId: saved.sessionId, lastSeq: typeof saved.lastSeq === 'number' ? saved.lastSeq : null }
          : null
      // Claimed now rather than once QQ answers, so that a Channel starting at the same moment finds it kept.
      write(resumable ?? {})
      return resumable
    },

    save(session: GatewaySession) {
      if (!keptByAnother) write({ sessionId: session.sessionId, lastSeq: session.lastSeq })
    },

    clear() {
      if (keptByAnother) return
      try {
        rmSync(path, { force: true })
      } catch (error) {
        log(`could not remove the gateway session QQ no longer takes back: ${errorText(error)}`)
      }
    },
  }
}
