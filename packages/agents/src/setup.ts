import { randomUUID } from 'node:crypto'
import { readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join, posix } from 'node:path'
import type { HarnessV1, HarnessV1Bootstrap } from '@ai-sdk/harness'
import { createHarnessSandboxTemplate } from '@ai-sdk/harness/agent'
import type { AgentKind, HarnessCatalogEntry } from './catalog/entry.ts'
import { HARNESSES } from './catalog/index.ts'
import { AgentError } from './errors.ts'
import type { Runner } from './runner.ts'
import { runnerSession } from './runner-session.ts'

/**
 * Whether a session installs its harness's CLI: `auto` when the runner doesn't have this build
 * of it yet, `always` again even when it does, `skip` never, refusing a runner that doesn't.
 */
export type InstallMode = 'auto' | 'skip' | 'always'

/** How a harness's CLI gets onto a machine: what installs it, and how to tell it's there. */
export type HarnessSetup = {
  /** How progress and errors name the harness. */
  readonly name: string
  /** The binary the install leaves under `~/.ai-sdk-harness`, or the package it installs. */
  readonly cli: string
  /** For an adapter that leaves no binary: a command that prints what it installed. */
  readonly probe?: string
  /** The adapter, with placeholder auth: only its install is read. */
  readonly adapter: () => Promise<HarnessV1>
  /** What the install writes and runs; undefined for an adapter with nothing to install. */
  readonly recipe: () => Promise<HarnessV1Bootstrap | undefined>
  /** The host variables it authenticates with, in the order it takes them. */
  readonly credentials: readonly string[]
  /** The platforms the install puts its CLI on. */
  readonly platforms: readonly NodeJS.Platform[]
}

type Install = Pick<HarnessSetup, 'cli' | 'probe' | 'adapter'>

const INSTALLS: Record<AgentKind, Install> = {
  cursor: {
    cli: '@cursor/sdk',
    probe: `node -p "'@cursor/sdk ' + require(process.env.HOME + '/.ai-sdk-harness/.harness-bootstrap/cursor-sdk/node_modules/@cursor/sdk/package.json').version"`,
    adapter: async () => (await import('@reeval/harness-cursor-sdk')).createCursorSdk(),
  },
  'claude-code': {
    cli: 'claude',
    adapter: async () => (await import('@ai-sdk/harness-claude-code')).createClaudeCode(),
  },
  antigravity: {
    cli: 'agy',
    adapter: async () => (await import('@reeval/harness-antigravity')).createAntigravity(),
  },
  opencode: {
    cli: 'opencode',
    adapter: async () =>
      (await import('@reeval/harness-opencode')).createOpenCode({
        auth: { GOOGLE_GENERATIVE_AI_API_KEY: 'unused' },
        model: 'google/unused',
      }),
  },
  goose: {
    cli: 'goose',
    adapter: async () => {
      const goose = await import('@reeval/harness-goose')
      return goose.createGoose({
        auth: { GOOGLE_API_KEY: 'unused' },
        provider: goose.GEMINI_PROVIDER,
        model: 'unused',
      })
    },
  },
  pi: {
    cli: 'pi',
    adapter: async () => {
      const pi = await import('@reeval/harness-pi')
      const provider = pi.piProvider('google')
      if ('refused' in provider) throw new Error(provider.refused)
      return pi.createPi({ auth: { GEMINI_API_KEY: 'unused' }, provider })
    },
  },
  codex: {
    cli: 'codex',
    adapter: async () =>
      (await import('@reeval/harness-codex')).createCodex({ auth: { OPENAI_API_KEY: 'unused' } }),
  },
  fx: {
    cli: 'fx',
    adapter: async () =>
      (await import('@reeval/harness-fx')).createFx({
        auth: { AI_GATEWAY_API_KEY: 'unused' },
        model: 'unused/unused',
      }),
  },
  'grok-build': {
    cli: 'grok',
    adapter: async () =>
      (await import('@reeval/harness-grok-build')).createGrokBuild({
        auth: { XAI_API_KEY: 'unused' },
        model: 'unused',
      }),
  },
}

/** How `kind`'s CLI is installed, which an image or a machine bakes ahead of a session. */
export function setupOf(kind: AgentKind): HarnessSetup {
  const entry: HarnessCatalogEntry = HARNESSES[kind]
  const install = INSTALLS[kind]
  return {
    name: entry.name,
    ...install,
    recipe: async () => (await install.adapter()).getBootstrap?.({}),
    credentials: [
      ...(entry.credential ? [entry.credential] : []),
      ...(entry.fallbackCredentials ?? []),
    ],
    platforms: entry.platforms,
  }
}

/** The pnpm a runner without one gets, for the installs that run it; sandbox-docker's images bake the same. */
export const PNPM_VERSION = '10.33.3'

/** The AI SDK's bootstrap state directory, under `home`. */
const stateDirectory = (home: string) => posix.join(home, '.ai-sdk-harness')

/** The identity the AI SDK gives `recipe`, which names the marker it writes once it ran. */
export async function recipeIdentity(recipe: HarnessV1Bootstrap): Promise<string> {
  const strings = [
    stateDirectory('$HOME'),
    recipe.harnessId,
    recipe.bootstrapDir,
    ...[...recipe.files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .flatMap((f) => [f.path, f.content]),
    JSON.stringify(recipe.commands),
    '1',
  ]
  const bytes = new TextEncoder().encode(strings.map((s) => `${s}\0`).join(''))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Where the AI SDK marks `recipe` installed, for a user whose home is `home`. */
export async function recipeMarker(recipe: HarnessV1Bootstrap, home: string): Promise<string> {
  const dir = posix.resolve(stateDirectory(home), recipe.bootstrapDir)
  return posix.join(dir, `.bootstrap-${await recipeIdentity(recipe)}.ok`)
}

/** Stale install lock age in seconds: broken if a previous installer crashed without releasing. */
const INSTALL_LOCK_STALE_SECS = 600
const INSTALL_LOCK_REAP_STALE_SECS = 60
const INSTALL_LOCK_POLL_MS = 100

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = []
  try {
    for await (const chunk of stream) chunks.push(chunk)
  } catch {
    return ''
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

/**
 * Serializes cold installs targeting the same `.ai-sdk-harness` directory across concurrent
 * trials and worker processes using an atomic POSIX `mkdir` lock directory.
 */
async function withInstallLock<T>(
  runner: Runner,
  home: string,
  identity: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const stateDir = stateDirectory(home)
  const lockDir = posix.join(stateDir, `.lock-${identity}`)
  const token = randomUUID()
  const acquireScript = `mkdir -p -- "$1" || exit 1
if mkdir -- "$2" 2>/dev/null; then
  printf '%s\\n' "$3" > "$2/owner" 2>/dev/null || true
  exit 0
fi
if [ ! -d "$2" ]; then
  if mkdir -- "$2" 2>/dev/null; then
    printf '%s\\n' "$3" > "$2/owner" 2>/dev/null || true
    exit 0
  fi
  mkdir -- "$2"
  exit 1
fi
old_owner=$(cat "$2/owner" 2>/dev/null || true)
dead=0
host_pid=$(cat "$2/host-pid" 2>/dev/null || true)
if [ -n "$old_owner" ] && [ -n "$host_pid" ]; then
  here=$(uname -n 2>/dev/null || true)
  lock_host=\${host_pid%:*}
  lock_pid=\${host_pid##*:}
  if [ -n "$here" ] && [ "$lock_host" = "$here" ] && [ -n "$lock_pid" ] && ! kill -0 "$lock_pid" 2>/dev/null; then
    dead=1
  fi
fi
stale=0
now=$(date +%s 2>/dev/null || echo 0)
mtime=$(stat -c %Y -- "$2" 2>/dev/null || stat -f %m -- "$2" 2>/dev/null || echo "$now")
if [ "$dead" = 0 ] && [ "$now" -gt 0 ] && [ $((now - mtime)) -gt ${INSTALL_LOCK_STALE_SECS} ]; then
  stale=1
fi
if [ "$dead" = 1 ] || [ "$stale" = 1 ]; then
  reap="$2.reap"
  if ! mkdir -- "$reap" 2>/dev/null; then
    rmtime=$(stat -c %Y -- "$reap" 2>/dev/null || stat -f %m -- "$reap" 2>/dev/null || echo "$now")
    if [ "$now" -gt 0 ] && [ $((now - rmtime)) -gt ${INSTALL_LOCK_REAP_STALE_SECS} ]; then
      rmdir -- "$reap" 2>/dev/null || true
    fi
    exit 75
  fi
  cur_owner=$(cat "$2/owner" 2>/dev/null || true)
  should_reap=0
  if [ "$dead" = 1 ] && [ -n "$old_owner" ] && [ "$cur_owner" = "$old_owner" ]; then
    should_reap=1
  elif [ "$stale" = 1 ] && [ "$cur_owner" = "$old_owner" ]; then
    cur_mtime=$(stat -c %Y -- "$2" 2>/dev/null || stat -f %m -- "$2" 2>/dev/null || echo "$now")
    if [ "$now" -gt 0 ] && [ $((now - cur_mtime)) -gt ${INSTALL_LOCK_STALE_SECS} ]; then
      should_reap=1
    fi
  fi
  if [ "$should_reap" = 1 ]; then
    junk="$2.dead.$$"
    if mv -- "$2" "$junk" 2>/dev/null; then
      rm -rf -- "$junk" 2>/dev/null || true
    fi
  fi
  rmdir -- "$reap" 2>/dev/null || true
  if mkdir -- "$2" 2>/dev/null; then
    printf '%s\\n' "$3" > "$2/owner" 2>/dev/null || true
    exit 0
  fi
fi
exit 75`
  for (;;) {
    signal?.throwIfAborted()
    const proc = runner.spawn(['sh', '-c', acquireScript, 'sh', stateDir, lockDir, token], {
      ...(signal ? { signal } : {}),
    })
    const [, stderr, exit] = await Promise.all([
      drain(proc.stdout),
      drain(proc.stderr),
      proc.exited,
    ])
    if (signal?.aborted) throw signal.reason
    if (exit.code === 0) break
    if (exit.code !== 75) {
      throw new AgentError(
        `Couldn't acquire install lock ${lockDir} (exit ${exit.code ?? 1})${stderr ? `: ${stderr}` : ''}`,
      )
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, INSTALL_LOCK_POLL_MS)
      const onAbort = () => {
        clearTimeout(timer)
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
  // When running on the host (including through a symlinked `.ai-sdk-harness`), capture the
  // canonical host path and record our hostname + PID so a crashed or torn-down runner still
  // releases or reaps the shared cache lock promptly.
  let hostLockDir: string | undefined
  try {
    const resolved = await realpath(lockDir)
    if ((await readFile(join(resolved, 'owner'), 'utf8')).trim() === token) {
      hostLockDir = resolved
      await writeFile(join(resolved, 'host-pid'), `${hostname()}:${process.pid}\n`).catch(() => {})
    }
  } catch {
    // Remote runner (container or VM) — lock lives outside this host's filesystem.
  }
  const releaseScript =
    'if [ "$(cat "$1/owner" 2>/dev/null || true)" = "$2" ]; then junk="$1.rel.$$"; if mv -- "$1" "$junk" 2>/dev/null; then rm -rf -- "$junk" 2>/dev/null || true; else rm -rf -- "$1" 2>/dev/null || true; fi; fi'
  try {
    return await fn()
  } finally {
    try {
      try {
        const rel = runner.spawn(['sh', '-c', releaseScript, 'sh', lockDir, token])
        await Promise.all([drain(rel.stdout), drain(rel.stderr), rel.exited])
      } catch {
        // Runner may already be closed (e.g. sandbox teardown during an interrupted install).
      }
      if (hostLockDir) {
        try {
          if ((await readFile(join(hostLockDir, 'owner'), 'utf8')).trim() === token) {
            await rm(hostLockDir, { recursive: true, force: true })
          }
        } catch {
          // Already removed via runner.
        }
      }
    } catch {
      // Never mask an error thrown by fn().
    }
  }
}

/**
 * Installs `adapter`'s CLI on `runner` as `mode` says, before its session starts; the session
 * would otherwise install it as it starts, untimed. False when there was nothing to install.
 */
export async function installHarness(o: {
  runner: Runner
  home: string
  adapter: HarnessV1
  name: string
  mode: InstallMode
  workDir: string
  signal?: AbortSignal
}): Promise<boolean> {
  const recipe = await o.adapter.getBootstrap?.({})
  if (!recipe) return false
  const identity = await recipeIdentity(recipe)
  const marker = posix.join(
    posix.resolve(stateDirectory(o.home), recipe.bootstrapDir),
    `.bootstrap-${identity}.ok`,
  )
  if (o.mode === 'skip') {
    if ((await o.runner.readFile(marker)) === null) {
      throw new AgentError(
        `The runner doesn't have this build of the ${o.name} CLI installed, and install is 'skip': install it there, or use install: 'auto'`,
      )
    }
    return false
  }
  if (o.mode === 'auto' && (await o.runner.readFile(marker)) !== null) {
    return true
  }
  return withInstallLock(o.runner, o.home, identity, o.signal, async () => {
    if (o.mode === 'auto' && (await o.runner.readFile(marker)) !== null) {
      return true
    }
    if (o.mode === 'always') {
      const removed = await o.runner.spawn(['rm', '-f', '--', marker]).exited
      if (removed.code !== 0) throw new AgentError(`Couldn't remove ${marker} to install again`)
    }
    const session = await runnerSession(o.runner, { id: 'install' })
    const installs = recipe.commands.some((c) => /\bpnpm\b/.test(c.command))
    if (installs && (await o.runner.readFile(marker)) === null) {
      const r = await session.run({
        command: `command -v pnpm > /dev/null 2>&1 || npm install --global --no-fund --no-audit pnpm@${PNPM_VERSION}`,
        ...(o.signal ? { abortSignal: o.signal } : {}),
      })
      if (r.exitCode !== 0) {
        throw new Error(
          `its install runs pnpm, which the runner doesn't have, and npm install --global pnpm@${PNPM_VERSION} exited ${r.exitCode}: ${(r.stderr || r.stdout).trim().slice(-500)}`,
        )
      }
    }
    const template = await createHarnessSandboxTemplate({
      harnesses: [o.adapter],
      sandboxConfig: { workDir: o.workDir },
    })
    await template?.prepare({ session, ...(o.signal ? { abortSignal: o.signal } : {}) })
    return true
  })
}
