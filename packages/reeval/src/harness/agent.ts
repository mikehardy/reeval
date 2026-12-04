import { posix } from 'node:path'
import type { HarnessV1 } from '@ai-sdk/harness'
import {
  type AdapterInput,
  type AgentLog,
  type AgentRoute,
  type AgentSession,
  agent,
  catalogAdapter,
  errorText,
  type HarnessSpec,
  type PlacedPlugin,
} from '@reeval/agents'
import { HARNESS_OPTIONS, type SharedOption } from '@reeval/agents/options'
import { runnerOf } from '../environment/runner.ts'
import { brokerToken } from '../environment/token.ts'
import { SANDBOX_ACCESS_TOKEN, type SandboxAdc, type VertexSettings } from '../gateway/vertex.ts'
import { modelLimits } from '../prices.ts'
import { capabilitiesOf, runsAgent, sandboxKind, suggestedSandbox } from '../sandbox/kinds.ts'
import { hasNetworkSession, InfraError, type Sandbox } from '../sandbox/types.ts'
import { startEnv } from '../startup.ts'
import type { RealAgent, SandboxDescriptor } from '../types.ts'
import { type Agent, agentAuth, agentFor, authHint, writePluginFiles } from './agents.ts'
import { workspacePrefix } from './trajectory.ts'
import type { Harness } from './types.ts'

/** The route's service account, written beside the workspace; returns where it is. */
async function writeAdc(sandbox: Sandbox, adc: SandboxAdc, log: AgentLog): Promise<string> {
  await sandbox.writeFile(`../${adc.file}`, adc.content)
  const credentialsFile = `${sandbox.workdir.replace(/[\\/][^\\/]*$/, '')}/${adc.file}`
  log.log('env', `Vertex AI service account → ${credentialsFile}`)
  return credentialsFile
}

/**
 * Why `agent` can't run in `sandbox`: its kind has no harness session, can't keep the agent's
 * credential out of it, or runs a platform the agent's bootstrap has no build for.
 */
export function agentSandboxProblem(agent: Agent, sandbox: SandboxDescriptor): string | undefined {
  const fits = runsAgent(agent.platforms)
  const can = capabilitiesOf(sandbox)
  if (fits(can)) return undefined
  // Only a sandbox with a harness session runs the bootstrap, so only its platform matters.
  const lacks = [
    ...(can.harnessSession ? [] : ['has no harness session']),
    ...(can.harnessSession || can.brokers ? [] : [`can't keep ${agent.credential} out of it`]),
    ...(!can.harnessSession || agent.platforms.includes(can.platform)
      ? []
      : [`runs ${can.platform}, not ${agent.platforms.join(' or ')}`]),
  ]
  const brokered = suggestedSandbox((c) => fits(c) && c.brokers)
  const unbrokered = suggestedSandbox((c) => fits(c) && !c.brokers)
  const fix =
    brokered && unbrokered
      ? `${brokered} (or ${unbrokered} without key brokering)`
      : brokered || unbrokered
  return `The ${agent.name} harness can't run in the ${sandboxKind(sandbox).provider(sandbox)} sandbox, which ${lacks.join(' and ')}: ${fix ? `set sandbox: ${fix} for this eval, or ` : ''}use fakeAgent() with fakeSandbox()`
}

/** The core's spec of an agent descriptor: which harness, on which model, with which options. */
export function harnessSpec(descriptor: RealAgent): HarnessSpec {
  const { harness: kind, model, effort } = descriptor
  const options = Object.fromEntries(
    HARNESS_OPTIONS.flatMap((key) => {
      const value = (descriptor as Partial<Record<SharedOption, unknown>>)[key]
      return value === undefined ? [] : [[key, value]]
    }),
  )
  if (kind === 'cursor') {
    return {
      kind,
      model,
      ...(effort ? { effort } : {}),
      ...(descriptor.params ? { params: descriptor.params } : {}),
      ...options,
    }
  }
  return { kind, model, ...(effort ? { effort } : {}), ...options } as HarnessSpec
}

/**
 * Where the descriptor's gateway sends its model calls. On Vertex, the trial's `vertex()`
 * settings, the service account written beside the workspace, and the placeholder the gateway
 * swaps for the minted token.
 */
export function harnessRoute(
  descriptor: RealAgent,
  vertex?: VertexSettings,
  credentialsFile?: string,
): AgentRoute {
  const { gateway } = descriptor
  if (gateway === 'vertex' && vertex) {
    return {
      kind: 'vertex',
      ...vertex,
      ...(credentialsFile ? { credentialsFile } : {}),
      accessToken: SANDBOX_ACCESS_TOKEN,
    }
  }
  if (gateway === 'vercel' || gateway === 'openrouter') return { kind: gateway }
  return { kind: 'direct' }
}

/** The fetch the adapter's own calls from the host take: Cursor's through a filled key's filler. */
async function adapterFetch(descriptor: RealAgent): Promise<{ fetch?: typeof fetch }> {
  if (descriptor.harness !== 'cursor') return {}
  return (await import('./cursor-catalog.ts')).cursorFetch()
}

/** The descriptor's adapter as a trial builds it, for a check that reads its configuration. */
export async function harnessAdapter(
  descriptor: RealAgent,
  input: AdapterInput & {
    plugins?: readonly PlacedPlugin[]
    vertex?: VertexSettings
    credentialsFile?: string
  },
): Promise<HarnessV1> {
  const { plugins = [], vertex, credentialsFile, ...adapter } = input
  return catalogAdapter({
    ...adapter,
    harness: harnessSpec(descriptor),
    route: harnessRoute(descriptor, vertex, credentialsFile),
    plugins,
    env: startEnv(),
    describeModel: modelLimits,
    ...(await adapterFetch(descriptor)),
    requireBrokering: true,
  })
}

/** A real agent through `@reeval/agents`, in a sandbox that gives it a harness session. */
export function createAgentHarness(
  descriptor: RealAgent,
  sandboxDescriptor: SandboxDescriptor,
  vertex?: VertexSettings,
): Harness {
  const catalog = agentFor(descriptor, vertex)
  const problem = agentSandboxProblem(catalog, sandboxDescriptor)
  if (problem) throw new InfraError(problem)
  const brokers = capabilitiesOf(sandboxDescriptor).brokers
  return {
    async start(sandbox, signal, { skills, mcp, plugins }, log) {
      const auth = agentAuth(catalog)
      const adc = catalog.adc ? await writeAdc(sandbox, catalog.adc, log) : undefined
      for (const path of await writePluginFiles(sandbox, catalog, plugins)) {
        log.log('env', `plugin settings → ${path}`)
      }
      if (!hasNetworkSession(sandbox)) {
        throw new InfraError(`The ${catalog.name} harness got a sandbox with no harness session`)
      }
      let stopToken = () => {}
      if (catalog.token) {
        if (!brokers) {
          throw new InfraError(
            `${catalog.name} on Vertex AI requires credential brokering, which the ${sandboxKind(sandboxDescriptor).provider(sandboxDescriptor)} sandbox doesn't support: use docker() or tart().`,
          )
        }
        try {
          stopToken = await brokerToken(catalog.token, sandbox.network, {
            onRefresh: (t) =>
              log.log(
                'broker',
                `access token refreshed, valid until ${new Date(t.expiresAt).toISOString()}`,
              ),
            onError: (error) =>
              log.log('broker', `access token refresh failed, retrying: ${errorText(error)}`),
          })
        } catch (error) {
          throw new InfraError(
            `Couldn't mint an access token from ${catalog.credential} for ${catalog.name}: ${errorText(error)}. Run gcloud auth application-default login, or set GOOGLE_APPLICATION_CREDENTIALS.`,
          )
        }
        log.log('broker', `gateway adds an access token from ${catalog.credential}`)
      }
      const { runner, session } = runnerOf(sandbox)
      const workDir =
        posix.relative(
          sandbox.network.defaultWorkingDirectory.replaceAll('\\', '/'),
          sandbox.workdir.replaceAll('\\', '/'),
        ) || '.'
      let started: AgentSession
      try {
        started = await agent({
          harness: harnessSpec(descriptor),
          route: harnessRoute(descriptor, vertex, adc),
          runner,
          session,
          credentials: auth,
          // A sandbox whose image wasn't baked with this build of the CLI installs it here.
          install: 'auto',
          workDir,
          skills,
          mcp,
          plugins,
          env: startEnv(),
          describeModel: modelLimits,
          ...(await adapterFetch(descriptor)),
          requireBrokering: brokers,
          traffic: {
            statuses: () => sandbox.brokeredStatuses?.() ?? [],
            ...(sandbox.modelCalls && {
              modelStatuses: () => sandbox.modelCalls?.().map((c) => c.status) ?? [],
            }),
            servedModels: () => sandbox.servedRequests?.() ?? [],
          },
          authHint: (message, refused) => authHint(catalog, message, refused),
          workspace: workspacePrefix(sandbox.workdir),
          raw: Boolean(process.env.REEVAL_RAW_TRAJECTORY),
          log,
          signal,
          onEvent: (event) => {
            if (event.type === 'warning') log.log('harness', event.message)
          },
        }).start()
      } catch (error) {
        stopToken()
        throw error
      }
      return {
        send: (prompt, turnSignal) => started.send(prompt, { signal: turnSignal }).result,
        stopped: (note) => started.stopped(note),
        salvage: () => started.salvage(),
        close: () => started.close().finally(stopToken),
      }
    },
  }
}
