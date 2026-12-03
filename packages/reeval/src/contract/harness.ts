// The harness descriptors' plain-data contract: what `cursor()`, `claudeCode()` and the other
// factories in `reeval/agent` return, and what a declaration tree from any language carries.
// One schema per kind, joined on `kind`; the types in types.ts are held to them by
// `_SameAsSchema`.

import type { AgentKind } from '@reeval/agents'
import {
  HARNESS_OPTIONS,
  OPTION_SUPPORT,
  optionProblem,
  type SharedOption,
  TOOL_NAMES,
} from '@reeval/agents/options'
import { splitModel } from '@reeval/harness-opencode/providers'
import { z } from 'zod'
import { MAX_TIMER_MS, TIMER_LIMIT } from '../duration.ts'
import type {
  Agent,
  AntigravityAgent,
  ClaudeCodeAgent,
  CodexAgent,
  CursorAgent,
  FakeAgent,
  FakeScriptStep,
  FxAgent,
  GooseAgent,
  GrokBuildAgent,
  OpenCodeAgent,
  PiAgent,
  RealAgent,
} from '../types.ts'
import { GATEWAY_NAMES, gatewayNameSchema, ROUTING_GATEWAY_NAMES } from './gateway.ts'
import {
  type Assert,
  closest,
  durationSchema,
  genericProblem,
  got,
  type Issue,
  nonEmpty,
  refusal,
  type Same,
  tokenUsageSchema,
} from './shared.ts'

/** Why `model` can't run on OpenCode, or undefined when it can. */
export function opencodeModelError(model: unknown): string | undefined {
  if (typeof model !== 'string' || !model) {
    return `needs a model, <provider>/<model>, e.g. opencode({ model: 'google/gemini-3.8-flash' }) (got ${JSON.stringify(model)})`
  }
  for (const gateway of ROUTING_GATEWAY_NAMES) {
    if (model.startsWith(`${gateway}/`)) {
      return `${/^[aeiou]/.test(gateway) ? 'an' : 'a'} ${gateway}/… id would bypass the config's gateway list: write the model as '${model.slice(gateway.length + 1)}' and add ${gateway}() to gateway (got ${JSON.stringify(model)})`
    }
  }
  // The provider table gates direct() only: on a gateway any <provider>/<model> runs.
  return splitModel(model)
    ? undefined
    : `an OpenCode model id names its provider, <provider>/<model>, such as 'google/gemini-3.8-flash' or 'anthropic/claude-haiku-4-5' (got ${JSON.stringify(model)})`
}

/** A model id with no provider prefix. */
const BARE_MODEL = /^[\w.-]+$/
/** A model id naming its provider once: `anthropic/claude-haiku-4-5`. */
const PROVIDER_MODEL = /^[\w.-]+\/[\w.-]+$/
/** A pi model id, `<provider>/<model>`: the model's own id may have slashes (`huggingface/moonshotai/Kimi-K2.6`). */
const PI_MODEL = /^[\w.-]+\/\S+$/

/** The shared options' schemas, for the kinds that take each. */
const OPTION_SHAPE = {
  instructions: nonEmpty().optional(),
  systemPrompt: nonEmpty().optional(),
  tools: z.array(z.enum(TOOL_NAMES)).min(1).optional(),
  commands: z.array(nonEmpty()).min(1).optional(),
}
const INSTRUCTIONS = { instructions: OPTION_SHAPE.instructions }

export const cursorHarnessSchema = z.strictObject({
  harness: z.literal('cursor'),
  gateway: gatewayNameSchema.optional(),
  ...INSTRUCTIONS,
  model: z.string().min(1),
  params: z.record(z.string(), z.string()).optional(),
  effort: nonEmpty().optional(),
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
})

export const CLAUDE_CODE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export const claudeCodeEffortSchema = z.enum(CLAUDE_CODE_EFFORTS)

export const claudeCodeHarnessSchema = z.strictObject({
  harness: z.literal('claude-code'),
  gateway: gatewayNameSchema.optional(),
  ...OPTION_SHAPE,
  model: z.string().min(1),
  effort: claudeCodeEffortSchema.optional(),
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
})

export const antigravityHarnessSchema = z.strictObject({
  harness: z.literal('antigravity'),
  gateway: gatewayNameSchema.optional(),
  ...INSTRUCTIONS,
  model: z.string().min(1),
  effort: nonEmpty().optional(),
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
})

export const opencodeHarnessSchema = z.strictObject({
  harness: z.literal('opencode'),
  gateway: gatewayNameSchema.optional(),
  ...OPTION_SHAPE,
  model: z.string().min(1),
  effort: nonEmpty().optional(),
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
})

export const gooseHarnessSchema = z.strictObject({
  harness: z.literal('goose'),
  gateway: gatewayNameSchema.optional(),
  ...INSTRUCTIONS,
  model: z.string().regex(PROVIDER_MODEL),
  effort: nonEmpty().optional(),
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
})

export const fxHarnessSchema = z.strictObject({
  harness: z.literal('fx'),
  gateway: gatewayNameSchema.optional(),
  ...INSTRUCTIONS,
  model: z.string().min(1),
  effort: nonEmpty().optional(),
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
})

export const piHarnessSchema = z.strictObject({
  harness: z.literal('pi'),
  gateway: gatewayNameSchema.optional(),
  ...OPTION_SHAPE,
  tools: z.array(z.enum(OPTION_SUPPORT.pi.tools)).min(1).optional(),
  model: z.string().regex(PI_MODEL),
  effort: nonEmpty().optional(),
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
})

export const codexHarnessSchema = z.strictObject({
  harness: z.literal('codex'),
  gateway: gatewayNameSchema.optional(),
  ...INSTRUCTIONS,
  systemPrompt: OPTION_SHAPE.systemPrompt,
  model: z.string().regex(BARE_MODEL),
  effort: nonEmpty().optional(),
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
})

export const grokBuildHarnessSchema = z.strictObject({
  harness: z.literal('grok-build'),
  gateway: gatewayNameSchema.optional(),
  ...INSTRUCTIONS,
  model: z.string().regex(BARE_MODEL),
  effort: nonEmpty().optional(),
  id: nonEmpty().optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
})

export const fakeScriptStepSchema = z.union([
  z.strictObject({ exec: z.string() }),
  z.strictObject({ write: z.record(z.string(), z.string()) }),
  z.strictObject({ reply: z.string() }),
  z.strictObject({ mcp: z.string().regex(/^[^/]+\/[^/]+$/) }),
  z.strictObject({ error: z.string() }),
  z.strictObject({ refuseKey: nonEmpty() }),
])

export const FAKE_LAYOUTS = [
  'cursor',
  'claude-code',
  'antigravity',
  'opencode',
  'goose',
  'pi',
  'codex',
  'fx',
  'grok-build',
] as const

export const fakeHarnessSchema = z.strictObject({
  harness: z.literal('fake'),
  gateway: gatewayNameSchema.optional(),
  id: nonEmpty().optional(),
  files: z.record(z.string(), z.string()).optional(),
  text: z.string().optional(),
  delayMs: z.number().max(MAX_TIMER_MS, `must be ${TIMER_LIMIT}`).optional(),
  ignoreAbort: z.boolean().optional(),
  turnMs: z.number().nonnegative().optional(),
  failWith: z.string().optional(),
  startHangs: z.union([z.number(), z.literal(true)]).optional(),
  bootstrap: nonEmpty().optional(),
  reasoning: z.string().optional(),
  servedModel: z.string().optional(),
  effort: nonEmpty().optional(),
  tools: z
    .array(
      z.strictObject({
        tool: z.string(),
        input: z.unknown(),
        output: z.unknown(),
        ok: z.boolean().nullable().optional(),
        durationMs: z.number().nonnegative().nullable().optional(),
      }),
    )
    .optional(),
  subagents: z
    .array(
      z.strictObject({
        prompt: z.string(),
        agent: z.string().optional(),
        files: z.record(z.string(), z.string()).optional(),
        text: z.string().optional(),
        events: z.enum(['streamed', 'none']).optional(),
        usage: z.strictObject({ input: z.number(), output: z.number() }).optional(),
        status: z.enum(['completed', 'failed', 'canceled']).nullable().optional(),
      }),
    )
    .optional(),
  withSkill: z
    .strictObject({
      files: z.record(z.string(), z.string()).optional(),
      text: z.string().optional(),
    })
    .optional(),
  flakeRate: z.number().optional(),
  costUsd: z.number().nonnegative().optional(),
  usage: tokenUsageSchema.optional(),
  script: z.array(z.array(fakeScriptStepSchema)).optional(),
  maxConcurrent: z.number().optional(),
  startTimeout: durationSchema.optional(),
  layout: z.enum(FAKE_LAYOUTS).optional(),
  brokers: z.literal(true).optional(),
})

const SCHEMAS = {
  fake: fakeHarnessSchema,
  cursor: cursorHarnessSchema,
  'claude-code': claudeCodeHarnessSchema,
  antigravity: antigravityHarnessSchema,
  opencode: opencodeHarnessSchema,
  goose: gooseHarnessSchema,
  pi: piHarnessSchema,
  codex: codexHarnessSchema,
  fx: fxHarnessSchema,
  'grok-build': grokBuildHarnessSchema,
} as const

export const harnessDescriptorSchema = z.discriminatedUnion('harness', [
  fakeHarnessSchema,
  cursorHarnessSchema,
  claudeCodeHarnessSchema,
  antigravityHarnessSchema,
  opencodeHarnessSchema,
  gooseHarnessSchema,
  piHarnessSchema,
  codexHarnessSchema,
  fxHarnessSchema,
  grokBuildHarnessSchema,
])

export type _SameAsSchema = [
  Assert<Same<RealAgent['harness'], AgentKind>>,
  Assert<Same<z.infer<typeof cursorHarnessSchema>, CursorAgent>>,
  Assert<Same<keyof z.infer<typeof cursorHarnessSchema>, keyof CursorAgent>>,
  Assert<Same<z.infer<typeof claudeCodeHarnessSchema>, ClaudeCodeAgent>>,
  Assert<Same<keyof z.infer<typeof claudeCodeHarnessSchema>, keyof ClaudeCodeAgent>>,
  Assert<Same<z.infer<typeof antigravityHarnessSchema>, AntigravityAgent>>,
  Assert<Same<keyof z.infer<typeof antigravityHarnessSchema>, keyof AntigravityAgent>>,
  Assert<Same<z.infer<typeof opencodeHarnessSchema>, OpenCodeAgent>>,
  Assert<Same<keyof z.infer<typeof opencodeHarnessSchema>, keyof OpenCodeAgent>>,
  Assert<Same<z.infer<typeof gooseHarnessSchema>, GooseAgent>>,
  Assert<Same<keyof z.infer<typeof gooseHarnessSchema>, keyof GooseAgent>>,
  Assert<Same<z.infer<typeof piHarnessSchema>, PiAgent>>,
  Assert<Same<keyof z.infer<typeof piHarnessSchema>, keyof PiAgent>>,
  Assert<Same<z.infer<typeof codexHarnessSchema>, CodexAgent>>,
  Assert<Same<keyof z.infer<typeof codexHarnessSchema>, keyof CodexAgent>>,
  Assert<Same<z.infer<typeof fxHarnessSchema>, FxAgent>>,
  Assert<Same<keyof z.infer<typeof fxHarnessSchema>, keyof FxAgent>>,
  Assert<Same<z.infer<typeof grokBuildHarnessSchema>, GrokBuildAgent>>,
  Assert<Same<keyof z.infer<typeof grokBuildHarnessSchema>, keyof GrokBuildAgent>>,
  Assert<Same<z.infer<typeof fakeHarnessSchema>, FakeAgent>>,
  Assert<Same<keyof z.infer<typeof fakeHarnessSchema>, keyof FakeAgent>>,
  Assert<Same<z.infer<typeof fakeScriptStepSchema>, FakeScriptStep>>,
  Assert<Same<z.infer<typeof harnessDescriptorSchema>, Agent>>,
]

/** The factory in `reeval/agent` that makes each harness, as messages name it. */
export const FACTORY: Record<Agent['harness'], string> = {
  fake: 'fakeAgent',
  cursor: 'cursor',
  'claude-code': 'claudeCode',
  antigravity: 'antigravity',
  opencode: 'opencode',
  goose: 'goose',
  pi: 'pi',
  codex: 'codex',
  fx: 'fx',
  'grok-build': 'grokBuild',
}

const MODEL: Partial<Record<Agent['harness'], (v: unknown) => string>> = {
  cursor: () => "cursor() needs a model, e.g. cursor({ model: 'composer-2.5' })",
  'claude-code': () => "claudeCode() needs a model, e.g. claudeCode({ model: 'claude-sonnet-5' })",
  antigravity: () =>
    "antigravity() needs a model, e.g. antigravity({ model: 'gemini-3.8-flash-medium' })",
  opencode: (v) =>
    `opencode(): needs a model, <provider>/<model>, e.g. opencode({ model: 'google/gemini-3.8-flash' }) (got ${got(v)})`,
  goose: (v) =>
    `goose() needs a model, <provider>/<model>, e.g. goose({ model: 'google/gemini-3.8-flash' }) (got ${got(v)})`,
  pi: (v) =>
    `pi() needs a model, <provider>/<model>, e.g. pi({ model: 'google/gemini-3.8-flash' }) (got ${got(v)})`,
  codex: (v) =>
    `codex() needs an OpenAI model id, without a provider, since it runs on an OpenAI API key, e.g. codex({ model: 'gpt-5.6-luna' }) (got ${got(v)})`,
  fx: (v) =>
    `fx() needs a model: a Vercel AI Gateway id, e.g. fx({ model: 'anthropic/claude-sonnet-5' }), or a bare OpenAI id, e.g. fx({ model: 'gpt-5.5' }) (got ${got(v)})`,
  'grok-build': (v) =>
    `grokBuild() needs an xAI model id, without a provider, since it runs on an xAI API key, e.g. grokBuild({ model: 'grok-4.6' }) (got ${got(v)})`,
}

const SCRIPT_EXAMPLE = "script: [[{ exec: 'cat notes.txt' }, { reply: 'done' }]]"

/** The order the factories have always checked in, so the first refusal stays the same. */
const ORDER = ['harness', 'model', 'params', 'effort', ...HARNESS_OPTIONS, 'script', 'layout']

/** The factories that take `option`, as messages list them. */
const takers = (option: SharedOption) => {
  const names = (Object.keys(OPTION_SUPPORT) as AgentKind[])
    .filter((k) => (OPTION_SUPPORT[k].options as readonly string[]).includes(option))
    .map((k) => `${FACTORY[k]}()`)
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

function explain(harness: Agent['harness']) {
  const factory = FACTORY[harness]
  return (issue: Issue, value: unknown): string => {
    const options = value as Record<string, unknown>
    if (issue.code === 'unrecognized_keys' && issue.path.length === 0) {
      const key = issue.keys[0] as string
      if ((HARNESS_OPTIONS as readonly string[]).includes(key)) {
        return `${factory}() doesn't take ${key}: that harness can't enforce it. ${key} works on ${takers(key as SharedOption)}`
      }
      const near = closest(key, Object.keys(SCHEMAS[harness].shape))
      return `Unknown ${factory}() option "${key}".${near ? ` Did you mean "${near}"?` : ''}`
    }
    const [key, turn, step] = issue.path as [string, number?, number?]
    const v = options[key]
    if (key === 'model') return (MODEL[harness] as (v: unknown) => string)(v)
    if (key === 'effort') {
      if (harness === 'claude-code' && typeof v === 'string' && v.trim()) {
        return `claudeCode({ effort }) must be low, medium, high, xhigh or max (got ${got(v)})`
      }
      return `${factory}({ effort }) is the value that CLI takes, e.g. ${factory}({ effort: 'high' }) (got ${got(v)})`
    }
    if (key === 'params') {
      const bad =
        v && typeof v === 'object'
          ? Object.entries(v).find(([, value]) => typeof value !== 'string')
          : undefined
      if (bad && (typeof bad[1] === 'boolean' || typeof bad[1] === 'number')) {
        return `cursor({ params }) values are strings, as Cursor's model catalog lists them: write ${bad[0]}: '${bad[1]}', not ${bad[0]}: ${bad[1]}`
      }
      return `cursor({ params }) maps parameter ids to string values, e.g. { fast: 'false' } (got ${got(v)})`
    }
    if (key === 'script') {
      if (step === undefined) {
        return `fakeAgent({ script }) takes one list of steps per turn, e.g. ${SCRIPT_EXAMPLE} (got ${got(v)})`
      }
      const at = (v as unknown[][])[turn as number]?.[step]
      return `fakeAgent({ script }) steps are { exec: string }, { write: { path: content } }, { reply: string }, { mcp: '<server>/<tool>' } or { error: string } (got ${got(at)})`
    }
    if (key === 'layout') {
      return `fakeAgent({ layout }) is one of ${FAKE_LAYOUTS.map((l) => `'${l}'`).join(', ')} (got ${got(v)})`
    }
    if (key === 'id' || key === 'instructions' || key === 'systemPrompt') {
      return `${factory}({ ${key} }) must be a non-empty string (got ${got(v)})`
    }
    if (key === 'tools' && harness !== 'fake') {
      const tools: readonly string[] =
        (OPTION_SUPPORT[harness] as { tools?: readonly string[] }).tools ?? []
      const names = tools.map((t) => `'${t}'`).join(', ')
      const missing =
        Array.isArray(v) &&
        v.find(
          (t) => typeof t === 'string' && TOOL_NAMES.includes(t as never) && !tools.includes(t),
        )
      if (missing) return `${factory}() has no ${missing} tool to keep; its tools are ${names}`
      return `${factory}({ tools }) lists the built-in tools to keep by their common names, some of ${names} (got ${got(v)})`
    }
    if (key === 'commands') {
      return `${factory}({ commands }) lists the command prefixes the agent may run, e.g. ['npm test'] (got ${got(v)})`
    }
    if (key === 'gateway') {
      return `${factory}({ gateway }) names a gateway in the config's gateway list: ${GATEWAY_NAMES.map((g) => `'${g}'`).join(' or ')} (got ${got(v)})`
    }
    return genericProblem(factory, issue, value)
  }
}

/**
 * Claude Code drops `effort` for these models and sends none (claude-code 2.1.290's
 * `supportsEffort`): every `claude-3-` model, and the ones named.
 */
const CLAUDE_CODE_NO_EFFORT = new Set([
  'claude-opus-4-0',
  'claude-opus-4-1',
  'claude-sonnet-4-0',
  'claude-sonnet-4-5',
  'claude-haiku-4-5',
])

/**
 * The model each alias names in claude-code 2.1.290's catalog: its default, and on Vertex AI its
 * Vertex one where that differs. `opusplan` runs Opus in plan mode and Sonnet's model otherwise.
 */
const CLAUDE_CODE_ALIASES: Record<string, { default: string; vertex?: string }> = {
  opus: { default: 'claude-opus-5-5' },
  sonnet: { default: 'claude-sonnet-5-5', vertex: 'claude-sonnet-4-5' },
  opusplan: { default: 'claude-sonnet-5-5', vertex: 'claude-sonnet-4-5' },
  haiku: { default: 'claude-haiku-4-5' },
  fable: { default: 'claude-fable-5-1' },
}

/**
 * `claude-haiku-4-5` from `claude-haiku-4-5@20251001`, `claude-haiku-4-5-20251001` or
 * `anthropic/claude-haiku-4-5`, `claude-sonnet-5-5` from `claude-sonnet-5-5[1m]`, and an alias as
 * the model Claude Code resolves it to through `gateway`.
 */
const claudeBase = (model: string, gateway?: string) => {
  const base = model
    .toLowerCase()
    .replace(/^anthropic\//, '')
    .replace(/\[1m\]$/, '')
    .replace(/@.*$/, '')
    .replace(/-\d{8}$/, '')
  const alias = CLAUDE_CODE_ALIASES[base]
  return alias ? (gateway === 'vertex' && alias.vertex) || alias.default : base
}

/**
 * The models Claude Code's own catalog says take effort (claude-code 2.1.290). On Vertex AI it
 * sends an effort only to these: a model its catalog doesn't list, such as `claude-haiku-5-5`,
 * gets none there, though it gets one on Anthropic's API and through a base URL.
 */
const CLAUDE_CODE_CATALOG_EFFORT = new Set([
  'claude-sonnet-4-6',
  'claude-sonnet-5',
  'claude-sonnet-5-5',
  'claude-opus-4-6',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-opus-5-5',
  'claude-fable-5',
  'claude-fable-5-1',
  'claude-mythos-5',
  'claude-mythos-5-1',
])

const claudeAlias = (model: string) =>
  CLAUDE_CODE_ALIASES[model.toLowerCase().replace(/\[1m\]$/, '')]

/** `model` as the messages name it: an alias with the model it resolves to through `gateway`. */
export const claudeCodeModelName = (model: string, gateway?: string): string =>
  claudeAlias(model) ? `${model} (${claudeBase(model, gateway)})` : model

/**
 * Why Claude Code can't run the alias `model` on Vertex AI: claude-code 2.1.290 resolves `sonnet`
 * and `opusplan` there to `claude-sonnet-4-5`, which Anthropic retires on 2026-11-30.
 */
export const claudeCodeVertexAliasRefusal = (model: string): string | undefined => {
  const retired = claudeAlias(model)?.vertex
  return retired
    ? `Claude Code resolves ${model} on Vertex AI to ${retired}, which Anthropic retires on 2026-11-30: name the model, e.g. claude-sonnet-5-5`
    : undefined
}

/** Whether Claude Code sends an effort to `model`, through `gateway` when it's known. */
export const claudeCodeTakesEffort = (model: string, gateway?: string): boolean => {
  const base = claudeBase(model, gateway)
  if (base.includes('claude-3-') || CLAUDE_CODE_NO_EFFORT.has(base)) return false
  return gateway !== 'vertex' || CLAUDE_CODE_CATALOG_EFFORT.has(base)
}

/** Antigravity model ids that name their effort, e.g. `gemini-3.8-flash-low`. */
const ANTIGRAVITY_EFFORT_ID = /-(minimal|low|medium|high|max)$/

/** The effort an Antigravity model id names, e.g. `low` for `gemini-3.8-flash-low`. */
export const antigravityIdEffort = (model: string): string | undefined =>
  model.match(ANTIGRAVITY_EFFORT_ID)?.[1]

/** Why `value` sets an effort its model can't take, in its factory's words, or undefined. */
function effortProblem(value: Agent): string | undefined {
  if (value.harness === 'claude-code' && value.effort && !claudeCodeTakesEffort(value.model)) {
    return `claudeCode({ effort }): Claude Code sends no effort to ${claudeCodeModelName(value.model)}, so drop effort or run a model that takes one, e.g. claude-sonnet-5-5`
  }
  if (value.harness === 'antigravity' && value.effort) {
    const named = antigravityIdEffort(value.model)
    if (named) {
      return `antigravity({ effort }): the model id ${value.model} names its effort (${named}), which the CLI refuses beside --effort; drop effort, or name the model without its -${named}`
    }
  }
  return undefined
}

/**
 * What's wrong with an agent descriptor of a known harness, in the words its factory uses, or
 * undefined. `maxConcurrent` and `startTimeout` are left to the check that names where they were
 * set.
 */
export function harnessProblem(value: Agent): string | undefined {
  return (
    refusal(SCHEMAS[value.harness], value, explain(value.harness), {
      order: ORDER,
      skip: ['maxConcurrent', 'startTimeout'],
    }) ??
    effortProblem(value) ??
    (value.harness === 'fake'
      ? undefined
      : optionProblem(value.harness, value, `${FACTORY[value.harness]}()`))
  )
}
