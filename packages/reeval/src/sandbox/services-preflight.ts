import { docker, dockerState, type Engine } from '@reeval/sandbox-docker'
import { UsageError } from '../errors.ts'
import type { SandboxDescriptor } from '../types.ts'
import { dockerProblem } from './providers.ts'

/** A planned trial's eval, as messages name it, and the services it declares. */
export type ServiceUse = { eval: string; services: readonly string[]; sandbox: SandboxDescriptor }

/** The first release on each Docker Engine line that keeps `--internal` networks' DNS inside (CVE-2024-29018). */
const FIXED: Record<number, string> = { 23: '23.0.11', 25: '25.0.5', 26: '26.0.0-rc3' }
const LATEST_FIX = 26

/** The oldest Docker Engine services run on, as messages name it. */
export const SERVICE_DOCKER_MINIMUM = '25.0.5 (or 23.0.11 on the 23.0 line)'

type Parsed = [major: number, minor: number, patch: number, pre: number]

// A pre-release (alpha, beta, rc) sorts before its release; other suffixes are distribution builds.
const parse = (version: string): Parsed | null => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.?(\d*))?/.exec(version.trim())
  if (!m) return null
  const pre = m[4] === undefined ? Number.POSITIVE_INFINITY : m[4] === 'rc' ? Number(m[5] || 0) : -1
  return [Number(m[1]), Number(m[2]), Number(m[3]), pre]
}

const atLeast = (a: Parsed, b: Parsed) => {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return (a[i] as number) > (b[i] as number)
  }
  return true
}

/**
 * Whether a Docker Engine version has the fix for CVE-2024-29018 (GHSA-mq39-4gv4-mvpx); null when
 * the version isn't one reeval can compare, such as a development build.
 */
export function engineHasDnsFix(version: string): boolean | null {
  const v = parse(version)
  if (!v) return null
  const floor = FIXED[Math.min(v[0], LATEST_FIX)]
  return floor ? atLeast(v, parse(floor) as Parsed) : false
}

/** The refusal for a fake-sandbox eval's services when Docker can't run them. */
export function servicesNeedDockerMessage(use: ServiceUse, problem: string): string {
  return `${use.eval} declares the service ${use.services[0]}, which runs in Docker even beside fakeSandbox(). ${problem}`
}

/** The refusal for an eval's services on a Docker Engine without the CVE-2024-29018 fix. */
export function servicesDockerTooOldMessage(use: ServiceUse, version: string): string {
  return `${use.eval} declares the service ${use.services[0]}, which needs Docker Engine ${SERVICE_DOCKER_MINIMUM} or later: older engines let a container on an internal network resolve outside names, so a service could leak data (CVE-2024-29018). This Docker Engine is ${version}. Upgrade Docker and try again.`
}

/** The engine a trial's services run on: the sandbox's own, or Docker beside a fake sandbox. */
const engineOf = (sandbox: SandboxDescriptor): Engine =>
  sandbox.kind === 'docker' ? (sandbox.engine ?? 'docker') : 'docker'

/**
 * The Docker Engine version that answers on `engine`, or null when it isn't Docker's engine
 * (Podman behind the docker CLI reports no `Engine` component) or doesn't answer.
 */
async function mobyVersion(engine: Engine, signal?: AbortSignal): Promise<string | null> {
  const r = await docker(['version', '--format', '{{json .Server}}'], {
    engine,
    ...(signal ? { signal } : {}),
  }).catch(() => null)
  if (r?.exitCode !== 0) return null
  try {
    const server = JSON.parse(r.stdout.toString('utf8')) as {
      Version?: string
      Components?: Array<{ Name?: string; Version?: string }>
    } | null
    const component = server?.Components?.find((c) => c.Name === 'Engine')
    return component ? (component.Version ?? server?.Version ?? null) : null
  } catch {
    return null
  }
}

/**
 * Refuses, with a {@link UsageError}, planned trials whose services can't run safely: beside a fake
 * sandbox with Docker not running, or on a Docker Engine without the CVE-2024-29018 fix. Podman
 * is a different engine and is not checked.
 */
export async function checkServiceEngines(
  uses: readonly ServiceUse[],
  signal?: AbortSignal,
): Promise<void> {
  const declaring = uses.filter((u) => u.services.length)
  const fake = declaring.find((u) => u.sandbox.kind === 'fake')
  if (fake) {
    const problem = dockerProblem(await dockerState('docker', signal))
    if (problem) throw new UsageError(servicesNeedDockerMessage(fake, problem))
  }
  const byEngine = new Map<Engine, ServiceUse>()
  for (const use of declaring) {
    const engine = engineOf(use.sandbox)
    if (engine !== 'podman' && !byEngine.has(engine)) byEngine.set(engine, use)
  }
  for (const [engine, use] of byEngine) {
    const version = await mobyVersion(engine, signal)
    if (version !== null && engineHasDnsFix(version) === false) {
      throw new UsageError(servicesDockerTooOldMessage(use, version))
    }
  }
}
