// A sandbox kind that runs each trial on a machine of its own (a VM) reached over a transport,
// started through the shared sequence (start.ts). A provider like that writes a MachineProvider;
// kindOf() derives the rest of its kinds entry; createProviders() names its prepare provider.
import type { EgressCapabilities } from '@reeval/sandbox-docker'
import type { ListenerSource } from '../trial/serve.ts'
import type {
  BoatSandboxDescriptor,
  CloudSandboxDescriptor,
  DaytonaSandboxDescriptor,
  MelliferaSandboxDescriptor,
  TartSandboxDescriptor,
  VercelSandboxDescriptor,
} from '../types.ts'
import type { SandboxOptions } from './index.ts'
import type { HostPath, SandboxHooks, SandboxKind, SandboxPrivileges } from './kinds.ts'
import type { OpenPool } from './machine-service.ts'
import type { Sandbox } from './types.ts'

/** The descriptors of the kinds a {@link MachineProvider} makes. */
export type MachineDescriptor =
  | TartSandboxDescriptor
  | BoatSandboxDescriptor
  | DaytonaSandboxDescriptor
  | MelliferaSandboxDescriptor
  | VercelSandboxDescriptor
  | CloudSandboxDescriptor

export interface MachineProvider<D extends MachineDescriptor> extends SandboxHooks<D> {
  kind: D['kind']
  /** The helpers that make it, as messages name them. */
  helpers: readonly string[]
  /** Left out of the helpers messages and the docs list: no public helper makes it as a sandbox. */
  internal?: true
  /** The OS its machines run, which picks the harness builds their bootstraps install. */
  os: 'linux' | 'darwin'
  /** When a descriptor's platform differs, as Mellifera's kinds do. */
  platform?(sandbox: D): NodeJS.Platform
  capabilities: {
    /** The egress policies it can enforce, and whether the gateway records the hosts contacted. */
    egress: EgressCapabilities
    /** Has a Linux `/proc` for the agent's processes, and bash. */
    processTable: boolean
    /** How `c.serve` lists what listens in the machine. */
    listeners: ListenerSource
  }
  /** What `sandbox` can do instead, when its options change it; null for {@link capabilities}. */
  sandboxCapabilities?(sandbox: D): MachineProvider<D>['capabilities'] | null
  /** The cell id when `id` is unset. */
  id(sandbox: D): string
  /** The descriptor's host paths, which a declaration written as data makes absolute. */
  hostPaths: Readonly<Record<string, HostPath>>
  /** The most of its machines the host runs at once, and why. */
  hostLimit?: (sandbox: D) => { max: number; why: string }
  /** Boots one machine for a trial and starts it through `startSandbox`. */
  create(sandbox: D, options: SandboxOptions): Promise<Sandbox>
  /** What a container on the machine widens, for the plan's warnings; nothing when unset. */
  privileges?(sandbox: D): SandboxPrivileges
  /** Builds a plugin's `build` into the trial's image on the machine; never when unset. */
  pluginBuilds?: boolean
  /**
   * How many machines the run may have at once, when the provider says, and for a pooled one the
   * trials its pool runs at once, which is the run's default concurrency.
   */
  capacity?(sandbox: D): Promise<{ machines: number; trials?: number } | null>
  /** Removes the run's machines: for `sandboxes`, or wherever it can look without them. */
  cleanupRun(runId: string, sandboxes?: readonly D[]): Promise<void>
  /**
   * Pools its machines in the run's main process (machine-service.ts): the trials on sandboxes
   * with the same `key` share one pool, which `open` makes. The pools whose sandboxes have the
   * same `account` share its limits: the machines at once and the start rate. Without `account`,
   * each pool has limits of its own.
   */
  pool?: {
    key(sandbox: D, image?: unknown): string
    account?(sandbox: D): string
    open: OpenPool<D>
  }
}

/**
 * The kinds entry of a machine provider. Every machine is apart from the host, gets the harness a
 * session, keeps brokered values out behind the gateway and is checked in preflight; none starts
 * from an image preflight builds, and only one whose `pluginBuilds` says so runs a plugin's
 * `build`, on the machine.
 */
export function kindOf<D extends MachineDescriptor>(machine: MachineProvider<D>): SandboxKind<D> {
  const { capacity, sandboxCapabilities, platform } = machine
  const full = (own: MachineProvider<D>['capabilities'], os: NodeJS.Platform) => ({
    platform: os,
    ...own,
    brokers: true,
    harnessSession: true,
    isolated: true,
    images: false,
    preflight: true,
    pluginBuilds: machine.pluginBuilds ?? false,
  })
  const capabilities = full(machine.capabilities, machine.os)
  return {
    helpers: machine.helpers,
    ...(machine.internal && { internal: true as const }),
    capabilities,
    ...(sandboxCapabilities && {
      capabilitiesFor(sandbox: D) {
        const own = sandboxCapabilities.call(machine, sandbox)
        const os = platform?.call(machine, sandbox) ?? machine.os
        return own ? full(own, os) : full(machine.capabilities, os)
      },
    }),
    ...(!sandboxCapabilities &&
      platform && {
        capabilitiesFor(sandbox: D) {
          return full(machine.capabilities, platform.call(machine, sandbox))
        },
      }),
    provider: () => machine.kind,
    id: (s) => machine.id(s),
    hostPaths: machine.hostPaths,
    buildsAtStart: () => true,
    ...(machine.hostLimit && { hostLimit: machine.hostLimit }),
    privileges: (s) => machine.privileges?.(s) ?? { root: false, capabilities: [] },
    create: (s, o) => machine.create(s, o),
    ...(capacity && {
      async capacity(sandbox: D) {
        const free = await capacity.call(machine, sandbox)
        if (free === null) return null
        const machines = Math.max(1, free.machines)
        return {
          cpus: machines,
          memoryBytes: machines * 1e9,
          ...(free.trials && { trials: free.trials }),
        }
      },
    }),
    cleanupRun: (runId, sandboxes) => machine.cleanupRun(runId, sandboxes),
    ...(machine.cleanupScope && { cleanupScope: machine.cleanupScope }),
    ...(machine.credentials && { credentials: machine.credentials }),
    ...(machine.doctor && { doctor: machine.doctor }),
    ...(machine.planWarnings && { planWarnings: machine.planWarnings }),
    ...(machine.trialCap && { trialCap: machine.trialCap }),
    ...(machine.slotsPerMachine && { slotsPerMachine: machine.slotsPerMachine }),
    ...(machine.slotNetworks && { slotNetworks: machine.slotNetworks }),
    ...(machine.preparesImage && { preparesImage: machine.preparesImage }),
  }
}
