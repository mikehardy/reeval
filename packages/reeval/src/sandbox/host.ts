import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { local, type Runner, runnerSession } from '@reeval/agents'
import type { EgressCapabilities } from '@reeval/sandbox-docker'
import { shellQuote } from '@reeval/sandbox-docker/process'
import { withoutOtel } from '../otel-env.ts'
import { cacheDir } from '../root.ts'
import { hostListening } from '../trial/serve.ts'
import type {
  ExecResult,
  HostSandboxDescriptor,
  PlannedEgress,
  SandboxDescriptor,
} from '../types.ts'
import { InfraError, type NetworkSandbox } from './types.ts'

/**
 * Commands run on the host's own network with no container or egress gateway, so `host()` cannot
 * restrict, record, or switch egress policies and requires `egress: 'allow-all'`.
 */
export const HOST_EGRESS: EgressCapabilities = { enforce: 'none', record: false, switches: false }

/** Environment variable that opts a run into unisolated `host()` sandboxes. */
export const HOST_OPT_IN_ENV = 'REEVAL_ALLOW_HOST_SANDBOX'

/**
 * Shared host cache directory for `.ai-sdk-harness` CLI bootstraps so `install: 'auto'` does not
 * re-download or re-install agent CLIs on every `host()` trial.
 */
export const hostHarnessCacheDir = (): string => join(cacheDir(), 'host-harness-cache')

/**
 * Why a run that includes `host()` sandboxes cannot start without explicit opt-in, or undefined.
 */
export function hostOptInProblem(
  sandboxes: readonly SandboxDescriptor[],
  allowHost: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!sandboxes.some((s) => s.kind === 'host')) return undefined
  if (allowHost || env[HOST_OPT_IN_ENV] === '1') return undefined
  return `host() runs agents directly on this machine with your user's permissions and no isolation. Pass --allow-host or set ${HOST_OPT_IN_ENV}=1 to run.`
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function execVia(
  runner: Runner,
  command: string,
  opts: { cwd: string; env?: Record<string, string>; signal?: AbortSignal },
): Promise<ExecResult> {
  if (opts.signal?.aborted) throw opts.signal.reason
  const proc = runner.spawn(command, {
    cwd: opts.cwd,
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  const [stdout, stderr, exit] = await Promise.all([
    readStream(proc.stdout),
    readStream(proc.stderr),
    proc.exited,
  ])
  if (opts.signal?.aborted) throw opts.signal.reason
  return { exitCode: exit.code ?? 1, stdout, stderr }
}

/**
 * Runs a trial directly on the current machine with an isolated temporary `HOME` and workspace
 * (`work/`), sharing `<cacheDir>/host-harness-cache` via `<home>/.ai-sdk-harness`.
 */
export async function createHostSandbox(
  descriptor: HostSandboxDescriptor,
  options: {
    env?: Record<string, string>
    egress: PlannedEgress
    /** Overrides the shared `.ai-sdk-harness` cache directory (primarily for tests). */
    cacheDir?: string
  },
): Promise<NetworkSandbox> {
  if (
    options.egress.policy !== 'allow-all' ||
    (options.egress.setup && options.egress.setup.policy !== 'allow-all')
  ) {
    throw new InfraError("host() runs under egress: 'allow-all' only")
  }
  const parent = descriptor.dir ?? tmpdir()
  await mkdir(parent, { recursive: true })
  const base = await realpath(await mkdtemp(join(parent, 'reeval-host-')))
  const workdir = join(base, 'work')
  const stateDir = `${base}.state`
  let runner: Runner | undefined
  try {
    await mkdir(workdir)
    await mkdir(stateDir)
    const sharedCache = options.cacheDir ?? hostHarnessCacheDir()
    await mkdir(sharedCache, { recursive: true })
    await symlink(sharedCache, join(base, '.ai-sdk-harness'), 'dir')
    runner = local({
      cwd: base,
      home: base,
      env: withoutOtel(options.env ?? {}),
      inherit: false,
    })
    const network = await runnerSession(runner, {
      id: `host-${randomUUID()}`,
      description: `Commands start in ${base}.`,
    })
    const activeRunner = runner
    let destroyed: Promise<void> | undefined
    const resolvePath = (path: string) =>
      path.startsWith('~/') ? join(base, path.slice(2)) : join(workdir, path)

    return {
      workdir,
      stateDir,
      home: base,
      network,
      execOwn: (command, { signal } = {}) =>
        execVia(activeRunner, command, { cwd: workdir, ...(signal ? { signal } : {}) }),
      exec: (command, { cwd, env: extra, signal } = {}) =>
        execVia(activeRunner, cwd ? `cd ${shellQuote(cwd)} && ${command}` : command, {
          cwd: workdir,
          ...(extra ? { env: withoutOtel(extra) } : {}),
          ...(signal ? { signal } : {}),
        }),
      setEgress: async () => {},
      readFile: (path) => readFile(resolvePath(path), 'utf8').catch(() => null),
      getPortEndpoint: async ({ port, protocol = 'http' }) => ({
        url: `${protocol === 'ws' ? 'ws' : 'http'}://${(await hostListening(port)) === '::1' ? '[::1]' : '127.0.0.1'}:${port}`,
      }),
      async writeFile(path, content) {
        const target = resolvePath(path)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, content)
      },
      destroy: () => {
        destroyed ??= (async () => {
          await Promise.resolve(network.destroy()).catch(() => {})
          await activeRunner.close().catch(() => {})
          await rm(stateDir, { recursive: true, force: true }).catch(() => {})
          await rm(base, { recursive: true, force: true }).catch(() => {})
        })().finally(() => {
          destroyed = undefined
        })
        return destroyed
      },
    }
  } catch (error) {
    await runner?.close().catch(() => {})
    await rm(stateDir, { recursive: true, force: true }).catch(() => {})
    await rm(base, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
