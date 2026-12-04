// `@reeval/sandbox-docker`: a local Docker sandbox for AI SDK harnesses, with an egress gateway
// that brokers credentials and enforces a network policy.
export {
  causeLine,
  type FailureCause,
  failureCause,
  ImageBuildError,
  type ImageFailure,
  type ImageStage,
  isTransient,
  parseBuildOutput,
  RETRY_DELAYS,
  retryTransient,
} from './build-failure.ts'
export {
  type BuildOutput,
  bakedRecipe,
  bakeHarness,
  bakeKey,
  baseImageFor,
  baseImageKey,
  buildBaseImage,
  buildDockerfile,
  buildImage,
  buildInstallLayer,
  buildPluginLayer,
  contextHash,
  DOCKER_CONTEXT,
  dockerfileBases,
  dockerfileFinalBase,
  dockerfileKey,
  dockerfileTag,
  fromImageKey,
  HARNESS_SDK_VERSION,
  harnessImageFor,
  type InstallStep,
  imageKey,
  installLayerLines,
  installLayerTag,
  installScript,
  isLocalKey,
  type Layer,
  localKey,
  NODE_IMAGE,
  PLATFORM,
  PLUGIN_BUILDS_DIR,
  type PluginBuildSpec,
  PNPM_VERSION,
  pluginBuildDir,
  pluginBuildKey,
  pluginLayerTag,
  pruneImages,
  REEVAL_BASE_ARG,
  reevalImageKey,
  resolveFrom,
  sourceTreeHash,
  toolchainDockerfile,
  usesReevalBase,
} from './build-image.ts'
export { DeviceError, deviceGid, type SandboxDevice } from './devices.ts'
export {
  type DockerOptions,
  type DockerResult,
  type DockerState,
  docker,
  dockerAvailable,
  dockerCapacity,
  dockerOk,
  dockerState,
  type ImageInfo,
  imageInfo,
  imageTags,
  isRegistryDigest,
  removeContainerDetached,
} from './docker-cli.ts'
export { contextFiles, dockerignoreMatcher } from './dockerignore.ts'
export { requestFacts } from './egress/effort.ts'
export {
  FILL_AUTHORIZATION_HEADER,
  FILL_TARGET_HEADER,
  type Filler,
  fillerUrlProblem,
  fillHeaders,
} from './egress/fill.ts'
export {
  CA_PATH,
  type Gateway,
  type GatewayOptions,
  PROXY_PORT,
  startGateway,
} from './egress/gateway.ts'
export {
  DOCKER_EGRESS,
  defaultAllowedHosts,
  type EgressCapabilities,
  HARNESS_HOSTS,
  hostAllowed,
  type NetworkPolicy,
  PACKAGE_HOSTS,
} from './egress/policy.ts'
export type {
  BlockedHost,
  ContactedHost,
  EgressEvent,
  EgressRequestEvent,
  EgressTraffic,
  LocalResponse,
} from './egress/proxy.ts'
export {
  applyTransformations,
  type EndpointMatch,
  matches,
  onEndpoint,
  type RequestTransformation,
} from './egress/rules.ts'
export {
  placeholder,
  type StrayReason,
  type SubstituteIn,
  type Substitution,
} from './egress/substitution.ts'
export type { DerivedTokens } from './egress/tokens.ts'
export {
  argvTransport,
  controlOptions,
  controlPathFits,
  type ExecProcess,
  type ExecTransport,
  privateDir,
  SSH_OPTIONS,
  type SshTarget,
  sshArgv,
  sshTransport,
} from './egress/transport.ts'
export { MODEL_FIELD, usageReader } from './egress/usage.ts'
export {
  connectWsExec,
  connectWsMux,
  toWsUrl,
  WS_SECRET_ENV,
  WS_SECRET_HEADER,
  WS_TUNNEL_PORT,
  type WsMuxChannel,
  type WsReconnectOptions,
  type WsTunnelOptions,
  wsExecBridgeScript,
  wsForwarderScript,
} from './egress/ws-channel.ts'
export {
  dockerSeccompFile,
  ENGINES,
  type Engine,
  type EngineSpec,
  engineSpec,
  isRemoteEngine,
  type LocalEngine,
  normalizeImageId,
  type RemoteEngine,
} from './engine.ts'
export {
  adapterVersion,
  BAKED_HARNESSES,
  BASE_IMAGE,
  type BakedHarness,
  BRIDGE_PORT,
  DEFAULT_IMAGE,
  HARNESS_PACKAGES,
  type HarnessBootstrap,
  harnessLabel,
  imageFor,
  isBakedHarness,
  LABEL,
  SANDBOX_HOME,
  SANDBOX_ROOT,
  SANDBOX_STATE,
  SANDBOX_USER,
  type SlotLayout,
  slotLayout,
  WORKSPACE_DIR,
} from './image.ts'
export { MCP_TIMER } from './mcp-timer.ts'
export { ownerLabel, removeOrphans } from './orphans.ts'
export {
  enginePlatform,
  pullLayer,
  pushLayer,
  registryProblem,
  registryRef,
} from './registry.ts'
export {
  type ImageRef,
  parseImageRef,
  type RegistryCredential,
  type RegistryDigestOptions,
  registryDigest,
} from './registry-api.ts'
export {
  type EngineCommand,
  hostCommand,
  isSshFailure,
  remoteBuild,
  spawnEngine,
  sshEngine,
} from './remote-engine.ts'
export {
  createServiceNetwork,
  removeServices,
  SERVICE_DOMAIN,
  type ServiceContainerOptions,
  type ServiceImageSource,
  type ServiceWait,
  type StartedService,
  serviceContainerName,
  serviceExec,
  serviceExited,
  serviceHost,
  serviceImage,
  serviceImageTag,
  serviceLogs,
  serviceNetworkName,
  serviceNonce,
  startService,
  waitForService,
} from './service.ts'
export {
  createDockerSession,
  DEFAULT_LIMITS,
  type DockerSession,
  type EgressOptions,
  type EgressStatus,
  EgressUnavailableError,
  type Observer,
  PRIVILEGED_CAPABILITIES,
  pathOperations,
  ROOT_CAPABILITIES,
  type SandboxLimits,
  type SessionOptions,
  type Spawned,
  sizeBytes,
} from './session.ts'
export { darwinShell } from './shells.ts'
export {
  connectSsh,
  keepHomeCopy,
  keepImageEnv,
  resetSlot,
  type SshMachine,
  type SshSessionOptions,
} from './ssh-session.ts'
export {
  extractTar,
  readTar,
  readTarStream,
  readTree,
  safeTarPath,
  TAR_END,
  type TarEntry,
  tarEntry,
  writeTar,
} from './tarball.ts'
export { type DockerCommand, OPAQUE_OUTPUT, onDockerCommand, traceDocker } from './trace.ts'
export {
  type HostCommand,
  type SessionShell,
  type TransportSessionOptions,
  transportSession,
} from './transport-session.ts'
