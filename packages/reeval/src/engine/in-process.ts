// REEVAL_SINGLE_PROCESS=1: each "worker" runs in the main process on an in-memory channel, one file
// at a time, since the engine, console routing and scheduler channels are process-wide.
import { join } from 'node:path'
import { resetDeclarationCollector } from '../evaluate.ts'
import { DIST_DIR } from '../root.ts'
import type { Exit, Spawn, WorkerProcess } from './pool.ts'
import type { FromWorker, ToWorker } from './protocol.ts'
import { startWorker } from './worker.ts'

export const SINGLE_PROCESS = process.env.REEVAL_SINGLE_PROCESS === '1'

/** Whether `entry` is this reeval's own, so the eval files' `reeval` is the one running. */
export const isOwnEntry = (entry: string) => entry === join(DIST_DIR, 'cli.js')

const CONSOLE = ['log', 'info', 'debug', 'trace', 'warn', 'error'] as const

export const inProcessWorker: Spawn = () => {
  resetDeclarationCollector()
  const toMain: ((m: FromWorker) => void)[] = []
  const toWorker: ((m: ToWorker) => void)[] = []
  const disconnects: (() => void)[] = []
  const saved = CONSOLE.map((method) => console[method])
  let resolveExit!: (exit: Exit) => void
  let exited = false
  const exitedPromise = new Promise<Exit>((resolve) => {
    resolveExit = resolve
  })
  const finish = (exit: Exit) => {
    if (exited) return
    exited = true
    CONSOLE.forEach((method, i) => {
      console[method] = saved[i] as (typeof console)[typeof method]
    })
    process.off('unhandledRejection', onUnhandled)
    process.off('uncaughtException', onUnhandled)
    resolveExit(exit)
  }
  // JSON, as over IPC: nothing shared by reference between the two sides.
  const deliver = <M>(listeners: ((m: M) => void)[], message: M) => {
    const copy = JSON.parse(JSON.stringify(message)) as M
    setImmediate(() => {
      for (const listener of listeners) listener(copy)
    })
  }
  const worker = startWorker({
    send: (message) => {
      if (exited) return
      deliver(toMain, message)
      if (message.t === 'done')
        setImmediate(() => setImmediate(() => disconnects.forEach((d) => d())))
    },
    onMessage: (listener) => toWorker.push(listener),
    onDisconnect: (listener) => disconnects.push(listener),
    exit: (code) => setImmediate(() => finish({ code, signal: null })),
  })
  const onUnhandled = (error: unknown) => worker.unhandled(error)
  process.on('unhandledRejection', onUnhandled)
  process.on('uncaughtException', onUnhandled)
  const handle: WorkerProcess = {
    send: (message) => {
      if (!exited) deliver(toWorker, message)
    },
    onMessage: (listener) => toMain.push(listener),
    onOutput: () => {},
    exited: exitedPromise,
    // Nothing to kill: the trials are canceled and left to wind down in this process.
    kill: () => {
      for (const listener of toWorker) listener({ t: 'cancel' } as ToWorker)
      finish({ code: null, signal: 'SIGKILL' })
    },
  }
  return handle
}
