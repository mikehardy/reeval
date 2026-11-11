// The SDK-facing plain-data contract: the shapes another language's declaration tree carries,
// each a Zod schema that validates it and gives its JSON Schema, described by the TSDoc of the
// hand-written type of the same name.
import type { z } from 'zod'
import { boatProviderSchema, boatSandboxSchema } from './boat.ts'
import { cloudSandboxSchema } from './cloud.ts'
import {
  budgetSchema,
  captureOptionsSchema,
  captureWindowSchema,
  decideConfigSchema,
  defaultSuiteSchema,
  explainConfigDataSchema,
  fakeExplainDataSchema,
  historyConfigDataSchema,
  localStoreDescriptorSchema,
  reevalConfigDataSchema,
  s3StoreDescriptorSchema,
  s3StoreEnvSchema,
  suiteDataSchema,
} from './config.ts'
import { daytonaProviderSchema, daytonaSandboxSchema } from './daytona.ts'
import {
  declarationTreeSchema,
  declaredEvalSchema,
  declaredFamilySchema,
  declaredGroupSchema,
  declaredModeSchema,
  declaredNodeSchema,
  declaredSourceSchema,
  declaredTodoSchema,
  evalOptionsDataSchema,
} from './declaration.ts'
import { dockerSandboxSchema, fakeSandboxSchema } from './docker.ts'
import {
  declaredSandboxSchema,
  environmentDataSchema,
  environmentLayerSchema,
  environmentSpecSchema,
  sandboxDescriptorSchema,
  setupStepSchema,
} from './environment.ts'
import {
  directGatewaySchema,
  gatewayDescriptorSchema,
  gatewayEntryDataSchema,
  gatewayNameSchema,
  openrouterGatewaySchema,
  vercelGatewaySchema,
  vertexGatewaySchema,
} from './gateway.ts'
import { builtinGraderDataSchema, builtinKindSchema } from './graders.ts'
import {
  antigravityHarnessSchema,
  claudeCodeHarnessSchema,
  codexHarnessSchema,
  cursorHarnessSchema,
  fakeHarnessSchema,
  fakeScriptStepSchema,
  fxHarnessSchema,
  gooseHarnessSchema,
  grokBuildHarnessSchema,
  harnessDescriptorSchema,
  opencodeHarnessSchema,
  piHarnessSchema,
} from './harness.ts'
import { hostSandboxSchema } from './host.ts'
import { configJudgeDataSchema, fakeJudgeDataSchema } from './judge.ts'
import { melliferaSandboxSchema } from './mellifera.ts'
import {
  egressPolicySchema,
  egressSchema,
  envValueSchema,
  envVarsSchema,
  gateOptionSchema,
  gateSchema,
  gitWorkspaceSchema,
  hostFileSchema,
  liftGateSchema,
  mcpServerSchema,
  nonCompareGateSchema,
  phasedEgressSchema,
  pluginMarketplaceSchema,
  pluginPartSchema,
  pluginSourceSchema,
  secretSchema,
  secretTemplateSchema,
  skillPlacementSchema,
  skillSourceSchema,
  substituteInSchema,
} from './plain.ts'
import { nonCompareQuestionSchema, questionSchema } from './questions.ts'
import { installStepSchema } from './recipe.ts'
import { durationSchema, jsonValueSchema } from './shared.ts'
import { tartSandboxSchema } from './tart.ts'
import { vercelProviderSchema, vercelSandboxSchema } from './vercel.ts'

/**
 * The schemas that own a `$def` in schema/plan/, by its name there. scripts/schema/zod.ts puts
 * their JSON Schema in place of the one generated from the TypeScript type, with that type's
 * TSDoc as its descriptions, and fails when the two disagree on a property or whether it's
 * required, or when a `.describe()` repeats or contradicts the TSDoc.
 */
export const CONTRACT_SCHEMAS: Record<string, z.ZodType> = {
  Duration: durationSchema,
  DockerSandboxDescriptor: dockerSandboxSchema,
  FakeSandboxDescriptor: fakeSandboxSchema,
  HostSandboxDescriptor: hostSandboxSchema,
  TartSandboxDescriptor: tartSandboxSchema,
  BoatSandboxDescriptor: boatSandboxSchema,
  MelliferaSandboxDescriptor: melliferaSandboxSchema,
  DaytonaSandboxDescriptor: daytonaSandboxSchema,
  VercelSandboxDescriptor: vercelSandboxSchema,
  CloudSandboxDescriptor: cloudSandboxSchema,
  BoatProviderDescriptor: boatProviderSchema,
  DaytonaProviderDescriptor: daytonaProviderSchema,
  VercelProviderDescriptor: vercelProviderSchema,
  InstallStep: installStepSchema,
  Agent: harnessDescriptorSchema,
  FakeAgent: fakeHarnessSchema,
  FakeScriptStep: fakeScriptStepSchema,
  CursorAgent: cursorHarnessSchema,
  ClaudeCodeAgent: claudeCodeHarnessSchema,
  AntigravityAgent: antigravityHarnessSchema,
  OpenCodeAgent: opencodeHarnessSchema,
  GooseAgent: gooseHarnessSchema,
  PiAgent: piHarnessSchema,
  CodexAgent: codexHarnessSchema,
  FxAgent: fxHarnessSchema,
  GrokBuildAgent: grokBuildHarnessSchema,
  GatewayName: gatewayNameSchema,
  GatewayDescriptor: gatewayDescriptorSchema,
  DirectGatewayDescriptor: directGatewaySchema,
  VercelGatewayDescriptor: vercelGatewaySchema,
  OpenRouterGatewayDescriptor: openrouterGatewaySchema,
  VertexGatewayDescriptor: vertexGatewaySchema,
  GatewayEntryData: gatewayEntryDataSchema,
  Question: questionSchema,
  NonCompareQuestion: nonCompareQuestionSchema,
  NonCompareGate: nonCompareGateSchema,
  LiftGate: liftGateSchema,
  Gate: gateSchema,
  GateOption: gateOptionSchema,
  EgressPolicy: egressPolicySchema,
  PhasedEgress: phasedEgressSchema,
  Egress: egressSchema,
  Secret: secretSchema,
  SecretTemplate: secretTemplateSchema,
  SubstituteIn: substituteInSchema,
  EnvValue: envValueSchema,
  EnvVars: envVarsSchema,
  HostFile: hostFileSchema,
  SkillPlacement: skillPlacementSchema,
  SkillSource: skillSourceSchema,
  PluginPart: pluginPartSchema,
  PluginMarketplace: pluginMarketplaceSchema,
  PluginSource: pluginSourceSchema,
  McpServer: mcpServerSchema,
  GitWorkspace: gitWorkspaceSchema,
  DeclaredSandbox: declaredSandboxSchema,
  SandboxDescriptor: sandboxDescriptorSchema,
  SetupStep: setupStepSchema,
  EnvironmentSpec: environmentSpecSchema,
  EnvironmentLayer: environmentLayerSchema,
  EnvironmentData: environmentDataSchema,
  DeclarationTree: declarationTreeSchema,
  DeclaredNode: declaredNodeSchema,
  DeclaredGroup: declaredGroupSchema,
  DeclaredEval: declaredEvalSchema,
  DeclaredFamily: declaredFamilySchema,
  DeclaredSource: declaredSourceSchema,
  DeclaredTodo: declaredTodoSchema,
  DeclaredMode: declaredModeSchema,
  ReevalConfigData: reevalConfigDataSchema,
  SuiteData: suiteDataSchema,
  DefaultSuite: defaultSuiteSchema,
  Budget: budgetSchema,
  HistoryConfigData: historyConfigDataSchema,
  LocalStoreDescriptor: localStoreDescriptorSchema,
  S3StoreDescriptor: s3StoreDescriptorSchema,
  S3StoreEnv: s3StoreEnvSchema,
  ConfigJudgeData: configJudgeDataSchema,
  FakeJudgeData: fakeJudgeDataSchema,
  CaptureOptions: captureOptionsSchema,
  CaptureWindow: captureWindowSchema,
  ExplainConfigData: explainConfigDataSchema,
  FakeExplainData: fakeExplainDataSchema,
  BuiltinKind: builtinKindSchema,
  BuiltinGraderData: builtinGraderDataSchema,
  DecideConfig: decideConfigSchema,
}

/**
 * Schemas registered only so the contract's JSON Schema refers to them by name: their `$def`
 * stays the one generated from the type, since another check validates them in its own words.
 */
export const CONTRACT_REFS: Record<string, z.ZodType> = {
  EvalOptionsData: evalOptionsDataSchema,
  JSONValue: jsonValueSchema,
}
