// Structural interfaces for `@vercel/sandbox` (an optional peer loaded only via dynamic import)
// plus the 1:1 `DockerSession`, root `ExecTransport`, and pooled Docker-in-sandbox `RemoteEngine`.
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { posix } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness'
import {
  BRIDGE_PORT,
  connectWsExec,
  type DockerSession,
  type EgressStatus,
  type ExecProcess,
  type ExecTransport,
  type Gateway,
  type NetworkPolicy,
  pathOperations,
  type RemoteEngine,
  SANDBOX_HOME,
  SANDBOX_ROOT,
  SANDBOX_STATE,
} from '@reeval/sandbox-docker'
import { shellQuote as q } from '@reeval/sandbox-docker/process'

export type VercelNetworkPolicy = 'allow-all' | 'deny-all'

export type VercelLogEntry = {
  stream: 'stdout' | 'stderr'
  data: string
}

export type VercelCommand = {
  cmdId: string
  cwd: string
  startedAt: number
  exitCode?: number
  wait(opts?: { signal?: AbortSignal }): Promise<VercelCommandFinished>
  logs(opts?: { signal?: AbortSignal }): AsyncGenerator<VercelLogEntry, void, void>
  kill(signal?: string, opts?: { signal?: AbortSignal }): Promise<void>
  output(stream?: 'stdout' | 'stderr' | 'both', opts?: { signal?: AbortSignal }): Promise<string>
  stdout(opts?: { signal?: AbortSignal }): Promise<string>
  stderr(opts?: { signal?: AbortSignal }): Promise<string>
}

export type VercelCommandFinished = VercelCommand & {
  exitCode: number
}

export type VercelRunCommandParams = {
  cmd: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  sudo?: boolean
  detached?: boolean
  signal?: AbortSignal
}

export type VercelSandboxUser = {
  readonly username: string
  runCommand(params: VercelRunCommandParams & { detached: true }): Promise<VercelCommand>
  runCommand(params: VercelRunCommandParams): Promise<VercelCommandFinished>
  writeFiles(
    files: Array<{ path: string; content: Buffer }>,
    opts?: { signal?: AbortSignal },
  ): Promise<void>
  readFileToBuffer(
    file: { path: string; cwd?: string },
    opts?: { signal?: AbortSignal },
  ): Promise<Buffer | null>
  mkDir(path: string, opts?: { signal?: AbortSignal }): Promise<void>
}

export type VercelSnapshotInfo = {
  snapshotId: string
  sourceSessionId?: string
  status: 'created' | 'deleted' | 'failed'
  sizeBytes: number
  createdAt: Date
  expiresAt?: Date
  regions?: string[]
  delete?(opts?: { signal?: AbortSignal }): Promise<void>
}

export type VercelSandboxInstance = {
  name: string
  status: string
  timeout?: number
  createdAt?: Date
  region?: string
  networkPolicy?: unknown
  routes?: ReadonlyArray<{ url: string; subdomain: string; port: number }>
  domain(port: number): string
  runCommand(params: VercelRunCommandParams & { detached: true }): Promise<VercelCommand>
  runCommand(params: VercelRunCommandParams): Promise<VercelCommandFinished>
  createUser(
    username: string,
    opts?: { sudo?: boolean; signal?: AbortSignal },
  ): Promise<VercelSandboxUser>
  asUser(username: string): VercelSandboxUser
  writeFiles(
    files: Array<{ path: string; content: Buffer }>,
    opts?: { signal?: AbortSignal },
  ): Promise<void>
  readFileToBuffer(
    file: { path: string; cwd?: string },
    opts?: { signal?: AbortSignal },
  ): Promise<Buffer | null>
  mkDir(path: string, opts?: { signal?: AbortSignal }): Promise<void>
  updateNetworkPolicy(
    policy: VercelNetworkPolicy,
    opts?: { signal?: AbortSignal },
  ): Promise<unknown>
  extendTimeout(duration: number, opts?: { signal?: AbortSignal }): Promise<void>
  snapshot(opts?: { expiration?: number; signal?: AbortSignal }): Promise<VercelSnapshotInfo>
  stop(opts?: { blocking?: boolean; signal?: AbortSignal }): Promise<unknown>
}

export type VercelCredentials = {
  token?: string
  teamId?: string
  projectId?: string
  fetch?: typeof fetch
}

export type VercelCreateParams = VercelCredentials & {
  name?: string
  tags?: Record<string, string>
  persistent?: boolean
  region?: string
  failoverRegions?: string[]
  timeout?: number
  ports?: number[]
  resources?: { vcpus?: number }
  networkPolicy?: VercelNetworkPolicy
  image?: string
  source?: { type: 'snapshot'; snapshotId: string }
  signal?: AbortSignal
}

export type VercelSdk = {
  Sandbox: {
    create(params?: VercelCreateParams): Promise<VercelSandboxInstance>
    get(
      params: VercelCredentials & { name: string; resume?: boolean; signal?: AbortSignal },
    ): Promise<VercelSandboxInstance>
    list(
      params?: VercelCredentials & {
        namePrefix?: string
        tags?: Record<string, string>
        limit?: number
        signal?: AbortSignal
      },
    ): Promise<{
      sandboxes: Array<{
        name: string
        status: string
        region?: string
        tags?: Record<string, string>
        createdAt?: number
        currentSessionId?: string
      }>
      pagination: { count: number; next: string | null }
    }>
  }
  Snapshot: {
    get(
      params: VercelCredentials & { snapshotId: string; signal?: AbortSignal },
    ): Promise<VercelSnapshotInfo>
    list(
      params?: VercelCredentials & {
        name?: string
        limit?: number
        signal?: AbortSignal
      },
    ): Promise<{
      snapshots: Array<{
        id: string
        sourceSessionId: string
        status: 'created' | 'deleted' | 'failed'
        sizeBytes: number
        createdAt: number
        expiresAt?: number
        region?: string
        regions?: string[]
      }>
      pagination: { count: number; next: string | null }
    }>
  }
}

const KILL_TIMEOUT_MS = 30_000
const DEFAULT_PATH =
  '/home/reeval/.local/bin:/vercel/.local/bin:/vercel/.global/pnpm/bin:/vercel/.global/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const INLINE_STDIN_MAX = 64 * 1024

/** Expands leading `~` or `~/` to the agent user's home directory, then resolves against `base`. */
export function resolveVercelPath(path: string, base: string, home = SANDBOX_HOME): string {
  if (path === '~') return home
  if (path.startsWith('~/')) return posix.join(home, path.slice(2))
  return posix.resolve(base, path)
}

/**
 * Root `ExecTransport` over `sandbox.runCommand({ sudo: true })`: installs the gateway CA and
 * spawns the WS egress forwarder with its secret passed strictly via `env`, never argv.
 */
export function vercelRootTransport(sandbox: VercelSandboxInstance): ExecTransport {
  return {
    orphans: true,
    spawn(command, options) {
      const emitter = new EventEmitter()
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const [cmd = '', ...args] = command
      let remoteCmd: VercelCommand | null = null
      let killed = false
      let closed = false
      const controller = new AbortController()

      const finish = (code: number | null) => {
        if (closed) return
        closed = true
        stdout.end()
        stderr.end()
        stdin.destroy()
        emitter.emit('close', code)
      }

      void (async () => {
        try {
          const started = await sandbox.runCommand({
            cmd,
            args,
            sudo: true,
            detached: true,
            ...(options?.env && { env: options.env }),
            signal: controller.signal,
          })
          remoteCmd = started
          if (killed) {
            await started.kill('SIGKILL').catch(() => {})
            finish(137)
            return
          }
          const logPump = (async () => {
            try {
              for await (const entry of started.logs({ signal: controller.signal })) {
                if (closed) break
                const buf = Buffer.from(entry.data, 'utf8')
                if (entry.stream === 'stdout') stdout.write(buf)
                else stderr.write(buf)
              }
            } catch {
              // Aborted or command stopped.
            }
          })()
          const finished = await started.wait({ signal: controller.signal })
          await logPump
          finish(finished.exitCode)
        } catch (error) {
          if (!killed && !closed) emitter.emit('error', error)
          finish(killed ? 137 : 1)
        }
      })()

      return {
        stdin,
        stdout,
        stderr,
        kill() {
          if (killed) return
          killed = true
          controller.abort()
          if (remoteCmd) void remoteCmd.kill('SIGKILL').catch(() => {})
          finish(137)
        },
        once(event: 'close' | 'error', listener: (...args: unknown[]) => void) {
          emitter.once(event, listener)
        },
        unref() {},
      } as unknown as ExecProcess
    },
    async run(command, options) {
      const [cmd = '', ...args] = command
      const input = options?.input
      const signal = options?.signal
      if (input !== undefined && input.length > 0) {
        const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input)
        if (buf.length <= INLINE_STDIN_MAX) {
          // Pass small/medium stdin (e.g. CA certificates) via root-only env and pipe through
          // base64 so nothing is ever written to a world-readable temp file or argv.
          const wrapped = 'd="$STDIN_B64"; unset STDIN_B64; printf "%s" "$d" | base64 -d | "$@"'
          const res = await sandbox.runCommand({
            cmd: 'sh',
            args: ['-c', wrapped, 'sh', cmd, ...args],
            env: { STDIN_B64: buf.toString('base64') },
            sudo: true,
            signal,
          })
          const [out, err] = await Promise.all([res.stdout(), res.stderr()])
          return {
            exitCode: res.exitCode,
            stdout: Buffer.from(out, 'utf8'),
            stderr: err,
          }
        }
        const rawTmp = `/tmp/reeval-in-${randomBytes(8).toString('hex')}`
        const safeTmp = `${SANDBOX_STATE}/in-${randomBytes(8).toString('hex')}`
        await sandbox.writeFiles([{ path: rawTmp, content: buf }], { signal })
        // Move into root-only stateDir and unlink without `exec` so the EXIT trap always runs.
        const wrapped = [
          `mkdir -p -m 700 ${q(SANDBOX_STATE)}`,
          `mv -f ${q(rawTmp)} ${q(safeTmp)}`,
          `chmod 600 ${q(safeTmp)}`,
          `trap 'rm -f ${q(rawTmp)} ${q(safeTmp)}' EXIT`,
          `"$@" < ${q(safeTmp)}`,
        ].join('; ')
        const res = await sandbox.runCommand({
          cmd: 'sh',
          args: ['-c', wrapped, 'sh', cmd, ...args],
          sudo: true,
          signal,
        })
        const [out, err] = await Promise.all([res.stdout(), res.stderr()])
        return {
          exitCode: res.exitCode,
          stdout: Buffer.from(out, 'utf8'),
          stderr: err,
        }
      }
      const res = await sandbox.runCommand({ cmd, args, sudo: true, signal })
      const [out, err] = await Promise.all([res.stdout(), res.stderr()])
      return {
        exitCode: res.exitCode,
        stdout: Buffer.from(out, 'utf8'),
        stderr: err,
      }
    },
  }
}

/**
 * Kills the process group recorded in `pgidFile` and sweeps `/proc/<pid>/environ` for any detached
 * descendant carrying `REEVAL_EXEC_ID=<marker>`. Runs as root so the unprivileged user cannot
 * hide from teardown.
 */
const REAPER_SCRIPT = [
  'pgid_file="$1"; marker="REEVAL_EXEC_ID=$2"',
  'if [ -f "$pgid_file" ]; then',
  '  pgid=$(cat "$pgid_file" 2>/dev/null || true)',
  '  rm -f "$pgid_file"',
  '  case "$pgid" in ""|*[!0-9]*) pgid="" ;; *) [ "$pgid" -gt 1 ] || pgid="" ;; esac',
  '  [ -n "$pgid" ] && kill -KILL -"$pgid" 2>/dev/null || true',
  'fi',
  'for f in /proc/[0-9]*/environ; do',
  '  pid=${f#/proc/}; pid=${pid%/environ}',
  '  [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ] && continue',
  '  if tr "\\0" "\\n" < "$f" 2>/dev/null | grep -Fqx "$marker"; then',
  '    kill -KILL "$pid" 2>/dev/null || true',
  '  fi',
  'done',
  'exit 0',
].join('\n')

/**
 * Drops from root to the unprivileged `reeval` user via `setpriv` (preserving `env` directly in
 * `execve`, never putting secret values on argv) before `cd`ing into `target_cwd`, inside a fresh
 * session (`setsid -w`) whose PGID is recorded inside the root-only `stateDir`.
 */
const USER_EXEC_SCRIPT = [
  'pgid_file="$1"; target_cwd="$2"; cmd="$3"',
  'echo $$ > "$pgid_file"',
  'uid=$(id -u reeval) || exit 126',
  'gid=$(id -g reeval) || exit 126',
  'exec setpriv --reuid="$uid" --regid="$gid" --init-groups -- /bin/sh -c \'cd "$1" 2>/dev/null || exit 126; exec /bin/bash -c "$2"\' sh "$target_cwd" "$cmd"',
].join('\n')

const PRIV_EXEC_SCRIPT = [
  'pgid_file="$1"; target_cwd="$2"; cmd="$3"',
  'echo $$ > "$pgid_file"',
  'cd "$target_cwd" 2>/dev/null || exit 126',
  'exec /bin/bash -c "$cmd"',
].join('\n')

export type VercelSessionOptions = {
  sandbox: VercelSandboxInstance
  id: string
  description: string
  defaultWorkingDirectory?: string
  home?: string
  stateDir?: string
  env(extra?: Record<string, string>): Record<string, string>
  gateway: Gateway | undefined
  egress: EgressStatus | undefined
  destroy(): Promise<void>
}

/**
 * 1:1 Vercel Sandbox `DockerSession`: runs commands as non-root `reeval` via `setsid` + `setpriv`
 * (keeping every secret off argv), reaps full process trees on abort, expands `~/` before SDK file
 * calls, and enforces phased egress via `updateNetworkPolicy` + the WS gateway.
 */
export function vercelSession(o: VercelSessionOptions): DockerSession {
  const { sandbox, gateway, description } = o
  const defaultCwd = o.defaultWorkingDirectory ?? SANDBOX_ROOT
  const home = o.home ?? SANDBOX_HOME
  const stateDir = o.stateDir ?? SANDBOX_STATE
  const user = sandbox.asUser('reeval')
  const tag = randomBytes(6).toString('hex')
  let execSeq = 0

  const at = (path?: string) => (path ? resolveVercelPath(path, defaultCwd, home) : defaultCwd)

  const userEnv = (extra?: Record<string, string>, marker?: string): Record<string, string> => {
    const base = o.env(extra)
    return {
      ...base,
      HOME: home,
      USER: 'reeval',
      LOGNAME: 'reeval',
      PATH: base.PATH ? `${base.PATH}:${DEFAULT_PATH}` : DEFAULT_PATH,
      ...(marker ? { REEVAL_EXEC_ID: marker } : {}),
    }
  }

  const reap = async (pgidFile: string, marker: string, remote?: VercelCommand | null) => {
    const signal = AbortSignal.timeout(KILL_TIMEOUT_MS)
    if (remote) await remote.kill('SIGKILL', { signal }).catch(() => {})
    await sandbox
      .runCommand({
        cmd: 'sh',
        args: ['-c', REAPER_SCRIPT, 'sh', pgidFile, marker],
        sudo: true,
        signal,
      })
      .catch(() => {})
  }

  const runTracked = async (opts: {
    command: string
    cwd: string
    env?: Record<string, string>
    privileged?: boolean
    abortSignal?: AbortSignal
  }): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    const seq = ++execSeq
    const marker = `reeval-${tag}-${seq}`
    const pgidFile = `${stateDir}/pgid-${tag}-${seq}`
    const script = opts.privileged ? PRIV_EXEC_SCRIPT : USER_EXEC_SCRIPT
    const env = opts.privileged
      ? { PATH: DEFAULT_PATH, REEVAL_EXEC_ID: marker }
      : userEnv(opts.env, marker)

    opts.abortSignal?.throwIfAborted()
    let remote: VercelCommand | null = null
    let killed: Promise<void> | undefined
    const onAbort = () => {
      killed = reap(pgidFile, marker, remote)
    }
    opts.abortSignal?.addEventListener('abort', onAbort, { once: true })
    try {
      remote = await sandbox.runCommand({
        cmd: 'setsid',
        args: ['-w', 'sh', '-c', script, 'sh', pgidFile, opts.cwd, opts.command],
        env,
        sudo: true,
        detached: true,
        signal: opts.abortSignal,
      })
      if (opts.abortSignal?.aborted) {
        await killed
        await reap(pgidFile, marker, remote)
        throw opts.abortSignal.reason
      }
      const finished = await remote.wait({ signal: opts.abortSignal })
      if (opts.abortSignal?.aborted) {
        await killed
        await reap(pgidFile, marker, remote)
        throw opts.abortSignal.reason
      }
      const [stdout, stderr] = await Promise.all([finished.stdout(), finished.stderr()])
      return { exitCode: finished.exitCode, stdout, stderr }
    } catch (error) {
      if (opts.abortSignal?.aborted) {
        await killed
        await reap(pgidFile, marker, remote)
        throw opts.abortSignal.reason
      }
      throw error
    } finally {
      opts.abortSignal?.removeEventListener('abort', onAbort)
      // Clean up the pgid file on normal exit (best-effort if already gone).
      if (!opts.abortSignal?.aborted) {
        void sandbox.runCommand({ cmd: 'rm', args: ['-f', pgidFile], sudo: true }).catch(() => {})
      }
    }
  }

  const spawnTracked = async (opts: {
    command: string
    cwd: string
    env?: Record<string, string>
    privileged?: boolean
    abortSignal?: AbortSignal
  }) => {
    const seq = ++execSeq
    const marker = `reeval-${tag}-${seq}`
    const pgidFile = `${stateDir}/pgid-${tag}-${seq}`
    const script = opts.privileged ? PRIV_EXEC_SCRIPT : USER_EXEC_SCRIPT
    const env = opts.privileged
      ? { PATH: DEFAULT_PATH, REEVAL_EXEC_ID: marker }
      : userEnv(opts.env, marker)

    const remote = await sandbox.runCommand({
      cmd: 'setsid',
      args: ['-w', 'sh', '-c', script, 'sh', pgidFile, opts.cwd, opts.command],
      env,
      sudo: true,
      detached: true,
      signal: opts.abortSignal,
    })

    const outStream = new PassThrough()
    const errStream = new PassThrough()
    const controller = new AbortController()
    const pump = (async () => {
      try {
        for await (const entry of remote.logs({ signal: controller.signal })) {
          const buf = Buffer.from(entry.data, 'utf8')
          if (entry.stream === 'stdout') outStream.write(buf)
          else errStream.write(buf)
        }
      } catch {
        // Killed or ended.
      } finally {
        outStream.end()
        errStream.end()
      }
    })()

    const kill = async () => {
      controller.abort()
      await reap(pgidFile, marker, remote)
    }

    const onAbort = () => {
      void kill()
    }
    opts.abortSignal?.addEventListener('abort', onAbort, { once: true })

    const exited = remote
      .wait({ signal: controller.signal })
      .then(async (r) => {
        await pump
        return { exitCode: r.exitCode }
      })
      .catch(async () => {
        await pump
        return { exitCode: 137 }
      })
      .finally(() => {
        opts.abortSignal?.removeEventListener('abort', onAbort)
        if (!controller.signal.aborted) {
          void sandbox.runCommand({ cmd: 'rm', args: ['-f', pgidFile], sudo: true }).catch(() => {})
        }
      })

    return {
      pid: undefined,
      stdout: Readable.toWeb(outStream) as ReadableStream<Uint8Array>,
      stderr: Readable.toWeb(errStream) as ReadableStream<Uint8Array>,
      wait: () => exited,
      kill,
    }
  }

  const readBinaryFile = async (r: { path: string; abortSignal?: AbortSignal }) => {
    const target = at(r.path)
    try {
      const buf = await user.readFileToBuffer({ path: target }, { signal: r.abortSignal })
      return buf === null ? null : new Uint8Array(buf)
    } catch (error) {
      if (r.abortSignal?.aborted) throw r.abortSignal.reason
      const e = error as {
        status?: unknown
        statusCode?: unknown
        response?: { status?: unknown }
        code?: unknown
        message?: unknown
      }
      const status = e?.status ?? e?.statusCode ?? e?.response?.status
      const msg = typeof e?.message === 'string' ? e.message.toLowerCase() : ''
      if (
        status === 404 ||
        e?.code === 'ENOENT' ||
        msg.includes('not found') ||
        msg.includes('no such file')
      ) {
        return null
      }
      throw error
    }
  }

  const writeBinaryFile = async (w: {
    path: string
    content: Uint8Array
    abortSignal?: AbortSignal
  }) => {
    const target = at(w.path)
    await user.writeFiles([{ path: target, content: Buffer.from(w.content) }], {
      signal: w.abortSignal,
    })
  }

  const paths = pathOperations(async (script, path, abortSignal) => {
    const target = at(path)
    const res = await sandbox.runCommand({
      cmd: 'sh',
      args: [
        '-c',
        'uid=$(id -u reeval) && gid=$(id -g reeval) && exec setpriv --reuid="$uid" --regid="$gid" --init-groups -- /bin/sh -c "$1" sh "$2"',
        'sh',
        script,
        target,
      ],
      env: { HOME: home, USER: 'reeval', PATH: DEFAULT_PATH },
      sudo: true,
      signal: abortSignal,
    })
    const [stdout, stderr] = await Promise.all([res.stdout(), res.stderr()])
    return { exitCode: res.exitCode, stdout, stderr }
  }, defaultCwd)

  const brokering: Partial<DockerSession> = gateway
    ? {
        async setNetworkPolicy(policy: NetworkPolicy) {
          gateway.setPolicy(policy)
        },
        async setEgress({ policy, direct, phase }) {
          await sandbox.updateNetworkPolicy(direct ? 'allow-all' : 'deny-all')
          await gateway.switchPolicy(policy, phase)
        },
        async addRequestTransformations(rules) {
          gateway.addTransformations(rules)
        },
        async setRequestTransformations(rules) {
          gateway.setTransformations(rules)
        },
        async setSubstitutions(subs) {
          gateway.setSubstitutions(subs)
        },
        traffic: () => gateway.traffic(),
      }
    : {}

  const run: HarnessV1NetworkSandboxSession['run'] = (r) =>
    runTracked({
      command: r.command,
      cwd: at(r.workingDirectory),
      env: r.env,
      abortSignal: r.abortSignal,
    })

  const session: DockerSession = {
    id: o.id,
    description,
    defaultWorkingDirectory: defaultCwd,
    ports: [BRIDGE_PORT],
    get egress(): EgressStatus | undefined {
      if (o.egress?.active && gateway?.stopped) return { active: false, reason: gateway.stopped }
      return o.egress
    },
    ...brokering,
    oomKills: async () => null,
    run,
    runPrivileged: (r) =>
      runTracked({
        command: r.command,
        cwd: stateDir,
        privileged: true,
        abortSignal: r.abortSignal,
      }),
    spawn: (async (s: Parameters<DockerSession['spawn']>[0]) => {
      if (s.stdin) throw new Error(`A process in ${description} has no writable stdin`)
      return spawnTracked({
        command: s.command,
        cwd: at(s.workingDirectory),
        env: s.env,
        abortSignal: s.abortSignal,
      })
    }) as unknown as DockerSession['spawn'],
    spawnPrivileged: async (s) =>
      spawnTracked({
        command: s.command,
        cwd: stateDir,
        privileged: true,
      }),
    readBinaryFile,
    async readFile(r) {
      const bytes = await readBinaryFile(r)
      return bytes === null
        ? null
        : (Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array>)
    },
    async readTextFile(r) {
      const bytes = await readBinaryFile(r)
      if (bytes === null) return null
      const content = Buffer.from(bytes).toString('utf8')
      if (r.startLine === undefined && r.endLine === undefined) return content
      return content
        .split('\n')
        .slice((r.startLine ?? 1) - 1, r.endLine)
        .join('\n')
    },
    ...paths,
    writeBinaryFile,
    writeTextFile: (w) => writeBinaryFile({ ...w, content: Buffer.from(w.content, 'utf8') }),
    async writeFile(w) {
      const chunks: Uint8Array[] = []
      for await (const chunk of w.content) chunks.push(chunk)
      await writeBinaryFile({ ...w, content: Buffer.concat(chunks) })
    },
    async getPortEndpoint({ port, protocol = 'ws' }) {
      const scheme = protocol === 'ws' ? 'ws' : 'http'
      if (gateway && !gateway.stopped) return { url: await gateway.portUrl(port, scheme) }
      throw new Error(
        `Can't reach port ${port} in ${description}: the egress gateway isn't running`,
      )
    },
    async getPortUrl(p) {
      return (await session.getPortEndpoint(p)).url
    },
    stop: o.destroy,
    destroy: o.destroy,
    restricted: () => {
      const { readFile, readTextFile, writeFile, writeTextFile, stat, listDirectory } = session
      const { deleteFile, spawn: spawnIn, run: runIn } = session
      return {
        description,
        readFile,
        readBinaryFile,
        readTextFile,
        writeFile,
        writeBinaryFile,
        writeTextFile,
        stat,
        listDirectory,
        deleteFile,
        spawn: spawnIn,
        run: runIn,
      }
    },
  }
  return session
}

/**
 * `RemoteEngine` driving a pooled Vercel Sandbox's `dockerd`: both one-shot `run` and streaming
 * `spawn` calls multiplex over the single authenticated exposed-port WebSocket exec bridge,
 * preserving raw binary stdin/stdout (for `readBinaryFile` and `docker build` contexts) without
 * touching `/tmp` or burning control-plane API quota.
 */
export function vercelRemoteEngine(
  _sandbox: VercelSandboxInstance,
  wsUrl: string,
  secret: string,
  description: string,
): RemoteEngine {
  return {
    description,
    transport: {
      run: (command, options) =>
        new Promise((resolve, reject) => {
          const signal = options?.signal
          if (signal?.aborted) {
            reject(signal.reason)
            return
          }
          const proc = connectWsExec({
            url: wsUrl,
            secret,
            argv: command,
          })
          const out: Buffer[] = []
          const err: Buffer[] = []
          let settled = false
          const onAbort = () => {
            proc.kill()
            if (!settled) {
              settled = true
              reject(signal?.reason)
            }
          }
          signal?.addEventListener('abort', onAbort, { once: true })
          proc.stdout.on('data', (chunk: Buffer) => out.push(Buffer.from(chunk)))
          proc.stderr.on('data', (chunk: Buffer) => err.push(Buffer.from(chunk)))
          proc.once('error', (error: unknown) => {
            signal?.removeEventListener('abort', onAbort)
            if (!settled) {
              settled = true
              reject(error)
            }
          })
          proc.once('close', (code: number | null) => {
            signal?.removeEventListener('abort', onAbort)
            if (!settled) {
              settled = true
              resolve({
                exitCode: code ?? 1,
                stdout: Buffer.concat(out),
                stderr: Buffer.concat(err).toString('utf8'),
              })
            }
          })
          proc.stdin.on('error', () => {})
          if (options?.input !== undefined && options.input.length > 0) {
            proc.stdin.end(
              typeof options.input === 'string'
                ? Buffer.from(options.input, 'utf8')
                : Buffer.from(options.input),
            )
          } else {
            proc.stdin.end()
          }
        }),
      spawn: (command, options) =>
        connectWsExec({
          url: wsUrl,
          secret,
          argv: command,
          ...(options?.env && { env: options.env }),
        }),
    },
  }
}
