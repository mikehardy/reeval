import { DeviceError, deviceGid, imageInfo, LABEL } from '@reeval/sandbox-docker'
import { pluginBuildsLabel } from './environment/plugins.ts'
import { UsageError } from './errors.ts'
import { sandboxId } from './options.ts'
import { capabilitiesOf } from './sandbox/kinds.ts'
import {
  type PrepareEvent,
  type PrepareUse,
  prepareAll,
  prepareTargets,
  RunStopError,
  writePrepared,
} from './sandbox/preflight.ts'
import { targetHarness } from './sandbox/prepare.ts'
import { PrepareError, type SandboxProvider } from './sandbox/provider.ts'
import { createProviders, trialImage } from './sandbox/providers.ts'
import { checkServiceEngines, type ServiceUse } from './sandbox/services-preflight.ts'

export type SandboxImage = {
  ref: string
  id: string
  repoDigests: string[]
  agentCli: string | null
}
/** The Docker images preflight prepared for the run. */
export type SandboxVersions = { images: SandboxImage[] }

/**
 * How the terminal names a sandbox to prepare: its cell id, `+ install`, `+ plugin builds`, and a
 * harness other than Cursor.
 */
export function prepareLabel({
  sandbox,
  harness,
  plugins,
}: Pick<PrepareUse, 'sandbox' | 'harness' | 'plugins'>) {
  if (!capabilitiesOf(sandbox).images) return sandboxId(sandbox)
  const install = sandbox.kind === 'docker' && sandbox.install?.length ? ' + install' : ''
  const baked = targetHarness(harness)
  return `${sandboxId(sandbox)}${install}${pluginBuildsLabel(plugins)}${baked === 'cursor' ? '' : ` · ${baked}`}`
}

/** A run that stopped in preflight on an infra failure: exit 3. */
export class PreflightInfraError extends Error {
  override name = 'PreflightInfraError'
}

/**
 * Before any eval starts: checks each sandbox provider, then prepares every distinct sandbox the
 * planned trials need (building Docker images), in parallel, and writes the results for the
 * run's workers. Planned trials whose services can't run safely stop the run (exit 2). A config-level sandbox that fails stops the run (exit 2 for a mistake in the
 * config, exit 3 otherwise); any other failure fails only the trials that need it.
 */
export async function preflight(
  uses: PrepareUse[],
  options: {
    root: string
    runId: string
    onEvent?: (e: PrepareEvent) => void
    signal?: AbortSignal
    providers?: Record<string, SandboxProvider>
    delays?: number[]
    /** `--registry`: where a missing image is pulled from before it's built. */
    registry?: string
    /** The planned trials that declare services. */
    services?: ServiceUse[]
  },
): Promise<SandboxVersions> {
  await checkServiceEngines(options.services ?? [], options.signal)
  const providers = options.providers ?? createProviders({ registry: options.registry ?? null })
  const targets = prepareTargets(uses, providers, prepareLabel)
  if (!targets.some((t) => capabilitiesOf(t.sandbox).preflight)) return { images: [] }
  let outcomes: Awaited<ReturnType<typeof prepareAll>>
  try {
    outcomes = await prepareAll(targets, {
      providers,
      root: options.root,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.delays ? { delays: options.delays } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      log: (line) => process.env.REEVAL_DEBUG && console.error(line),
    })
  } catch (error) {
    if (error instanceof PrepareError) {
      throw error.failure.usage
        ? new UsageError(error.message)
        : new PreflightInfraError(error.message)
    }
    if (error instanceof RunStopError) {
      throw error.outcome.failure.usage
        ? new UsageError(error.message)
        : new PreflightInfraError(error.message)
    }
    throw error
  }
  for (const o of outcomes) {
    const { sandbox } = o.target
    if (!o.ok || sandbox.kind !== 'docker' || !sandbox.devices?.length) continue
    const { ref } = trialImage(o.handle)
    for (const device of sandbox.devices) {
      await deviceGid(device, ref, { engine: sandbox.engine, root: !!sandbox.root }).catch(
        (error: unknown) => {
          throw error instanceof DeviceError ? new UsageError(error.message) : error
        },
      )
    }
  }
  writePrepared(options.root, options.runId, outcomes)
  const images: SandboxImage[] = []
  for (const o of outcomes) {
    if (!o.ok || o.target.sandbox.kind !== 'docker') continue
    const { ref, id, agentCli } = trialImage(o.handle)
    if (images.some((i) => i.id === id)) continue
    const info = await imageInfo(ref, o.target.sandbox.engine)
    images.push({
      ref,
      id,
      repoDigests: info?.repoDigests ?? [],
      agentCli: agentCli ?? info?.labels[LABEL.agentVersion] ?? null,
    })
  }
  return { images }
}
