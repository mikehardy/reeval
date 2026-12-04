// The machine providers reeval has: Tart's macOS VMs, and Boat's, Daytona's and cloud()'s Linux
// VMs. Each loads its own
// modules only when asked, so the kinds table stays cheap to import. kinds.ts builds its entries
// from these as it loads, so nothing this module imports may import kinds.ts in turn.
import { DOCKER_EGRESS, type EgressCapabilities } from '@reeval/sandbox-docker'
import { tartVmLimit } from '../contract/tart.ts'
import { hostEnv } from '../secrets-file.ts'
import type {
  BoatSandboxDescriptor,
  CloudSandboxDescriptor,
  DaytonaSandboxDescriptor,
  MelliferaSandboxDescriptor,
  TartSandboxDescriptor,
  VercelSandboxDescriptor,
} from '../types.ts'
import { idPart, recipeId } from './id-part.ts'
import type { MachineProvider } from './machine.ts'
import { looksLikeKeyEnvelope } from './mellifera-sdk/key-envelope.ts'
import type { TartTarget } from './tart-cli.ts'
import { tartTagWarning } from './tart-ref.ts'

/**
 * A Tart VM keeps Tart's network, so nothing it sends around the gateway's proxy is refused or
 * recorded; what goes through the proxy is. Its one policy holds for the whole trial.
 */
const TART_EGRESS: EgressCapabilities = { enforce: 'none', record: true, switches: false }

export const TART_MACHINE: MachineProvider<TartSandboxDescriptor> = {
  kind: 'tart',
  helpers: ['tart'],
  os: 'darwin',
  capabilities: { egress: TART_EGRESS, processTable: false, listeners: 'lsof' },
  id: (s) => `tart:${idPart(s.image)}`,
  hostPaths: { 'ssh.key': 'file' },
  hostLimit: tartVmLimit,
  async create(sandbox, options) {
    const { createTartSandbox } = await import('./tart.ts')
    return createTartSandbox(sandbox, options)
  },
  async cleanupRun(runId, sandboxes) {
    const { removeRunVms } = await import('./tart.ts')
    const { LOCAL_TART } = await import('./tart-cli.ts')
    const { hostTarget } = await import('./tart-hosts.ts')
    const { parseTartHost } = await import('../contract/tart.ts')
    const away = new Map<string, TartTarget>()
    for (const host of (sandboxes ?? []).flatMap((s) => s.hosts ?? [])) {
      const parsed = parseTartHost(host)
      if (typeof parsed !== 'string') away.set(parsed.label, hostTarget(parsed))
    }
    const here = !sandboxes || sandboxes.some((s) => !s.hosts)
    await removeRunVms(runId, [...(here ? [LOCAL_TART] : []), ...away.values()])
  },
  // This machine is cleaned up without a descriptor; other Macs only once the plan names them.
  cleanupScope: (s) => (s.hosts ? { key: JSON.stringify(s.hosts), atStart: false } : null),
  planWarnings(s) {
    const tag = tartTagWarning(s.image)
    return tag ? [tag] : []
  },
  trialCap: (s) =>
    s.hosts
      ? async ({ harness, root, runId }) => {
          const { preparedFor } = await import('./preflight.ts')
          const { createProviders, preparedHosts } = await import('./providers.ts')
          const provider = createProviders().tart
          if (!provider) return null
          try {
            const prepared = preparedFor(root, runId, provider, s, harness)
            const hosts = prepared ? preparedHosts(prepared) : null
            return hosts ? hosts.reduce((sum, h) => sum + h.vms, 0) : null
          } catch {
            // A sandbox that failed to prepare fails in the trial, which reads it again.
            return null
          }
        }
      : null,
}

/** Each trial is a container in the VM's Docker, as `docker()` runs one: the gateway can be its only way out. */
const IN_CONTAINER = { egress: DOCKER_EGRESS, processTable: true, listeners: 'proc' as const }

export const BOAT_MACHINE: MachineProvider<BoatSandboxDescriptor> = {
  kind: 'boat',
  helpers: ['boat'],
  internal: true,
  os: 'linux',
  capabilities: IN_CONTAINER,
  id: (s) => recipeId(`boat${s.type ? `:${s.type}` : ''}`, s),
  hostPaths: { dockerfile: 'file' },
  async create(sandbox, options) {
    const { createBoatSandbox } = await import('./boat.ts')
    return createBoatSandbox(sandbox, options)
  },
  async capacity(sandbox) {
    const { boatCapacity } = await import('./boat.ts')
    return boatCapacity(sandbox)
  },
  pool: {
    key: (s, image) =>
      JSON.stringify([
        s.apiKey.from,
        s.prefix,
        s.type ?? 'small',
        s.reuse ?? false,
        s.trialsPerMachine ?? 1,
        s.maxConcurrent ?? null,
        typeof image === 'string' ? image : null,
      ]),
    account: (s) => s.apiKey.from,
    async open(sandbox, o) {
      const { openBoatPool } = await import('./boat.ts')
      return openBoatPool(sandbox, o)
    },
  },
  async cleanupRun(runId, sandboxes) {
    // Without the run's descriptors there's no key or prefix to look under; each sandbox's TTL
    // is the backstop.
    if (!sandboxes?.length) return
    const { removeRunSandboxes } = await import('./boat.ts')
    await removeRunSandboxes(runId, sandboxes)
  },
  // A run's VMs are found only under a descriptor's account and prefix.
  cleanupScope: (s) => ({ key: JSON.stringify(s), atStart: true }),
  credentials: (s) => [{ names: [s.apiKey.from], line: `${s.apiKey.from} (for boat())` }],
  slotsPerMachine: (s) => s.trialsPerMachine ?? 1,
  slotNetworks: () => true,
  async doctor(sandboxes, ctx) {
    const { boatDoctor } = await import('./boat.ts')
    return boatDoctor(sandboxes, ctx)
  },
}

/**
 * Enforces nothing: the sandbox keeps Daytona's network (whose own policies only some
 * tiers can set), so only `allow-all` plans on it. The gateway brokers and records.
 */
const DAYTONA_EGRESS: EgressCapabilities = { enforce: 'none', record: true, switches: false }

const MELLIFERA_EGRESS: EgressCapabilities = { enforce: 'none', record: true, switches: false }

export const MELLIFERA_MACHINE: MachineProvider<MelliferaSandboxDescriptor> = {
  kind: 'mellifera',
  helpers: ['mellifera'],
  internal: true,
  os: 'linux',
  platform: (s) => (s.size === 'macos-self-hosted' ? 'darwin' : 'linux'),
  capabilities: { egress: MELLIFERA_EGRESS, processTable: true, listeners: 'proc' },
  sandboxCapabilities: (s) =>
    s.size === 'macos-self-hosted'
      ? { egress: MELLIFERA_EGRESS, processTable: false, listeners: 'lsof' }
      : { egress: MELLIFERA_EGRESS, processTable: true, listeners: 'proc' },
  id: () => 'mellifera',
  hostPaths: { knownHosts: 'file', requesterKey: 'file' },
  async create(sandbox, options) {
    const { createMelliferaSandbox } = await import('./mellifera.ts')
    return createMelliferaSandbox(sandbox, options)
  },
  pool: {
    key: (s) =>
      JSON.stringify([
        s.apiKey.from,
        s.baseUrl.from,
        s.size,
        s.requires ?? null,
        s.knownHosts.path,
        s.requesterKey.path,
        Boolean((s as { reuse?: boolean }).reuse),
        s.trialsPerMachine ?? 1,
        s.maxConcurrent ?? null,
      ]),
    account: (s) => s.apiKey.from,
    async open(sandbox, o) {
      const { openMelliferaPool } = await import('./mellifera.ts')
      return openMelliferaPool(sandbox, o)
    },
  },
  async cleanupRun(runId, sandboxes) {
    if (!sandboxes?.length) return
    const { removeRunGrants } = await import('./mellifera.ts')
    await removeRunGrants(runId, sandboxes)
  },
  cleanupScope: (s) => ({ key: JSON.stringify(s), atStart: true }),
  credentials: (s) => {
    const rows = [{ names: [s.apiKey.from], line: `${s.apiKey.from} (for mellifera())` }]
    // An mlf1 envelope carries the core origin; a raw bearer still needs baseUrl.
    // hostEnv() sees held secrets; process.env alone would see only the placeholder.
    const key = hostEnv()[s.apiKey.from]
    if (!key || !looksLikeKeyEnvelope(key)) {
      rows.push({ names: [s.baseUrl.from], line: `${s.baseUrl.from} (for mellifera())` })
    }
    return rows
  },
  slotsPerMachine: (s) => s.trialsPerMachine ?? 1,
  async doctor(sandboxes, ctx) {
    const { melliferaDoctor } = await import('./mellifera.ts')
    return melliferaDoctor(sandboxes, ctx)
  },
}

export const DAYTONA_MACHINE: MachineProvider<DaytonaSandboxDescriptor> = {
  kind: 'daytona',
  helpers: ['daytona'],
  internal: true,
  os: 'linux',
  capabilities: { egress: DAYTONA_EGRESS, processTable: true, listeners: 'proc' },
  id: (s) => {
    const base = recipeId('daytona', s)
    return s.size ? `${base}:${s.size}` : base
  },
  hostPaths: { dockerfile: 'file' },
  async create(sandbox, options) {
    const { createDaytonaSandbox } = await import('./daytona.ts')
    return createDaytonaSandbox(sandbox, options)
  },
  async capacity(sandbox) {
    const { daytonaCapacity } = await import('./daytona.ts')
    return daytonaCapacity(sandbox)
  },
  pool: {
    key: (s, image) =>
      JSON.stringify([
        s.apiKey.from,
        s.prefix,
        s.size ?? 'medium',
        s.reuse ?? false,
        s.trialsPerMachine ?? 1,
        s.maxConcurrent ?? null,
        (image as { name?: string } | undefined)?.name ?? null,
      ]),
    async open(sandbox, o) {
      const { openDaytonaPool } = await import('./daytona.ts')
      return openDaytonaPool(sandbox, o)
    },
  },
  async cleanupRun(runId, sandboxes) {
    // Without the run's descriptors there's no key or prefix to look under; each sandbox's TTL
    // is the backstop.
    if (!sandboxes?.length) return
    const { removeRunSandboxes } = await import('./daytona.ts')
    await removeRunSandboxes(runId, sandboxes)
  },
  cleanupScope: (s) => ({ key: JSON.stringify(s), atStart: true }),
  credentials: (s) => [{ names: [s.apiKey.from], line: `${s.apiKey.from} (for daytona())` }],
  slotsPerMachine: (s) => s.trialsPerMachine ?? 1,
  async doctor(sandboxes, ctx) {
    const { daytonaDoctor } = await import('./daytona.ts')
    return daytonaDoctor(sandboxes, ctx)
  },
}

export const CLOUD_MACHINE: MachineProvider<CloudSandboxDescriptor> = {
  kind: 'cloud',
  helpers: ['cloud'],
  internal: true,
  os: 'linux',
  capabilities: IN_CONTAINER,
  id: (s) => recipeId(s.size ? `cloud:${s.size}` : 'cloud', s),
  hostPaths: { dockerfile: 'file' },
  async create(sandbox, options) {
    const { createCloudSandbox } = await import('./cloud.ts')
    return createCloudSandbox(sandbox, options)
  },
  async capacity(sandbox) {
    const { cloudCapacity } = await import('./cloud.ts')
    return cloudCapacity(sandbox)
  },
  pool: {
    key: (s) =>
      JSON.stringify([
        s.size ?? 'small',
        s.reuse ?? false,
        s.trialsPerMachine ?? 1,
        s.maxConcurrent ?? null,
        s.image ?? null,
        s.from ?? null,
        s.dockerfile ?? null,
        s.install ?? null,
      ]),
    // Every cloud VM of the run is on one service.
    account: () => '',
    async open(sandbox, o) {
      const { openCloudPool } = await import('./cloud.ts')
      return openCloudPool(sandbox, o)
    },
  },
  // The run's VMs are under one name prefix on one service, so no descriptor is needed.
  async cleanupRun(runId) {
    const { removeRunVms } = await import('./cloud.ts')
    await removeRunVms(runId)
  },
  credentials: () => [
    { names: ['REEVAL_VM_URL'], line: 'REEVAL_VM_URL (for cloud())', cloudSets: true },
    { names: ['REEVAL_VM_TOKEN'], line: 'REEVAL_VM_TOKEN (for cloud())', cloudSets: true },
  ],
  slotsPerMachine: (s) => s.trialsPerMachine ?? 1,
  slotNetworks: () => true,
  preparesImage: () => true,
  privileges: (s) => ({ root: !!s.root, capabilities: s.capabilities ?? [] }),
  pluginBuilds: true,
  async doctor(sandboxes, ctx) {
    const { cloudDoctor } = await import('./cloud.ts')
    return cloudDoctor(sandboxes, ctx)
  },
}

export const VERCEL_MACHINE: MachineProvider<VercelSandboxDescriptor> = {
  kind: 'vercel',
  helpers: ['vercel'],
  internal: true,
  os: 'linux',
  capabilities: IN_CONTAINER,
  id: (s) => {
    const base = recipeId('vercel', s)
    return s.vcpus ? `${base}:${s.vcpus}vcpu` : base
  },
  hostPaths: { dockerfile: 'file' },
  async create(sandbox, options) {
    const { createVercelSandbox } = await import('./vercel.ts')
    return createVercelSandbox(sandbox, options)
  },
  async capacity(sandbox) {
    const { vercelCapacity } = await import('./vercel.ts')
    return vercelCapacity(sandbox)
  },
  pool: {
    key: (s, image) =>
      JSON.stringify([
        s.token?.from ?? 'VERCEL_TOKEN',
        s.teamId ?? null,
        s.projectId ?? null,
        s.prefix,
        s.vcpus ?? null,
        s.region ?? null,
        s.failoverRegions ?? null,
        s.reuse ?? false,
        s.trialsPerMachine ?? 1,
        s.maxConcurrent ?? null,
        (image as { snapshotId?: string; imageRef?: string } | undefined)?.snapshotId ??
          (image as { imageRef?: string } | undefined)?.imageRef ??
          s.image ??
          null,
        s.from ?? null,
        s.dockerfile ?? null,
        s.install ?? null,
      ]),
    account: (s) => `${s.token?.from ?? 'VERCEL_TOKEN'}:${s.teamId ?? ''}`,
    async open(sandbox, o) {
      const { openVercelPool } = await import('./vercel.ts')
      return openVercelPool(sandbox, o)
    },
  },
  async cleanupRun(runId, sandboxes) {
    if (!sandboxes?.length) return
    const { removeRunSandboxes } = await import('./vercel.ts')
    await removeRunSandboxes(runId, sandboxes)
  },
  cleanupScope: (s) => ({ key: JSON.stringify(s), atStart: true }),
  credentials: (s) =>
    s.token
      ? [
          { names: [s.token.from], line: `${s.token.from} (for vercel())` },
          ...(s.teamId
            ? []
            : [{ names: ['VERCEL_TEAM_ID'], line: 'VERCEL_TEAM_ID (for vercel())' }]),
        ]
      : [],
  slotsPerMachine: (s) => s.trialsPerMachine ?? 1,
  slotNetworks: () => true,
  preparesImage: (s) => (s.trialsPerMachine ?? 1) > 1,
  async doctor(sandboxes, ctx) {
    const { vercelDoctor } = await import('./vercel.ts')
    return vercelDoctor(sandboxes, ctx)
  },
}

/** Every machine provider. */
export const MACHINE_PROVIDERS = [
  TART_MACHINE,
  BOAT_MACHINE,
  MELLIFERA_MACHINE,
  DAYTONA_MACHINE,
  VERCEL_MACHINE,
  CLOUD_MACHINE,
] as const
