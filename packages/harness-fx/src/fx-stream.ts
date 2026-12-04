type Part = { type: string; [key: string]: unknown }

/** fx's MCP tool name segment: bytes outside `[A-Za-z0-9_-]` become `_`. */
export const fxMcpSegment = (value: string) =>
  value ? Array.from(new TextEncoder().encode(value), fxMcpByte).join('') : 'server'

const fxMcpByte = (byte: number) =>
  (byte >= 48 && byte <= 57) ||
  (byte >= 65 && byte <= 90) ||
  (byte >= 97 && byte <= 122) ||
  byte === 45 ||
  byte === 95
    ? String.fromCharCode(byte)
    : '_'

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/** The text of an ACP tool call's `content` blocks, or nothing when it has none. */
const contentText = (content: unknown) => {
  if (!Array.isArray(content)) return undefined
  const texts = content.flatMap((block) => {
    const inner = record(record(block).content)
    return inner.type === 'text' && typeof inner.text === 'string' ? [inner.text] : []
  })
  return texts.length ? texts.join('') : undefined
}

const parseInput = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined
}

const withInputName = (part: Part, name: string): Part => {
  const input = parseInput(part.input)
  if (!input || input.name !== undefined) return part
  const named = { ...input, name }
  return { ...part, input: typeof part.input === 'string' ? JSON.stringify(named) : named }
}

/** A `skill` call's part with the skill's `name` from its `location`, input kept as it came. */
const withSkillName = (part: Part): Part => {
  const location = parseInput(part.input)?.location
  const name = typeof location === 'string' ? /\/([^/]+)$/.exec(location)?.[1] : undefined
  return name ? withInputName(part, name) : part
}

/** Extracts the skill name from a `toolbox` `open` target (bare name or path to skill dir / `SKILL.md`). */
const skillNameFromOpen = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/+SKILL\.md$/i, '')
  if (!trimmed) return undefined
  const slash = trimmed.lastIndexOf('/')
  const name = slash >= 0 ? trimmed.slice(slash + 1) : trimmed
  if (!name || name === '.' || name === '..' || /^SKILL\.md$/i.test(name)) return undefined
  return name
}

const isSkillPath = (open: string) =>
  /\/+SKILL\.md\/?$/i.test(open) || /(?:^|\/)\.fx\/skills\/.+/.test(open)

/** True when a `toolbox` `rawInput` can open a skill (`open` set, and `kind` is `'skill'` or omitted). */
const isToolboxSkillCandidate = (input: Record<string, unknown> | undefined) =>
  Boolean(
    input &&
      typeof input.open === 'string' &&
      input.open.trim().length > 0 &&
      (input.kind === undefined || input.kind === 'skill'),
  )

/** Skill name from a `toolbox` input that unambiguously asks for a skill. */
const toolboxInputSkill = (input: Record<string, unknown> | undefined): string | undefined => {
  if (!input || (input.kind !== undefined && input.kind !== 'skill')) return undefined
  if (typeof input.open !== 'string') return undefined
  if (input.kind === 'skill') return skillNameFromOpen(input.open)
  const hasResource = typeof input.resource === 'string' && input.resource.trim().length > 0
  if (!hasResource && !isSkillPath(input.open.trim())) return undefined
  return skillNameFromOpen(input.open)
}

/** Skill name from fx's `<skill_content name="...">` envelope at the start of a `toolbox` result. */
const skillContentName = (text: string | undefined): string | undefined =>
  text ? /^\s*<skill_content\b[^>]*\bname="([^"]+)"/.exec(text)?.[1] : undefined

/** A turn's cache and reasoning tokens, each unset when nothing counted it. */
export type FxUsageSplit = {
  readonly cacheRead?: number | undefined
  readonly cacheWrite?: number | undefined
  readonly reasoning?: number | undefined
}

/**
 * A `finish` part with `split` in its `totalUsage`, and the uncached input that leaves. A count
 * the part already has stays, unless `override`.
 */
export function withUsageSplit(part: Part, split: FxUsageSplit, override: boolean): Part {
  const usage = record(part.totalUsage)
  const input = record(usage.inputTokens)
  const output = record(usage.outputTokens)
  const pick = (had: unknown, found: number | undefined) =>
    found !== undefined && (override || had === undefined) ? found : had
  const cacheRead = pick(input.cacheRead, split.cacheRead)
  const cacheWrite = pick(input.cacheWrite, split.cacheWrite)
  const reasoning = pick(output.reasoning, split.reasoning)
  const cacheChanged = cacheRead !== input.cacheRead || cacheWrite !== input.cacheWrite
  if (!cacheChanged && reasoning === output.reasoning) return part
  const cached =
    (typeof cacheRead === 'number' ? cacheRead : 0) +
    (typeof cacheWrite === 'number' ? cacheWrite : 0)
  return {
    ...part,
    totalUsage: {
      ...usage,
      inputTokens: cacheChanged
        ? {
            ...input,
            ...(typeof input.total === 'number'
              ? { noCache: Math.max(input.total - cached, 0) }
              : {}),
            cacheRead,
            cacheWrite,
          }
        : input,
      outputTokens: reasoning === output.reasoning ? output : { ...output, reasoning },
    },
  }
}

/** One Chat Completions call's `usage`, as fx's relay logs it. */
type ChatUsage = {
  prompt_tokens?: unknown
  completion_tokens?: unknown
  prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown }
  completion_tokens_details?: { reasoning_tokens?: unknown }
}

/**
 * The cache and reasoning split of a turn whose prompt response counted `input` and `output`
 * tokens, from the relay's log lines since the last turn: the longest run of the last calls whose
 * `prompt_tokens` and `completion_tokens` sum to exactly those, so a call left over from a turn cut
 * short isn't counted. `undefined` when no run does, since then the log isn't this turn's.
 */
export function fxCallsSplit(
  lines: readonly string[],
  input: number,
  output: number,
): FxUsageSplit | undefined {
  const calls = lines.flatMap((line): ChatUsage[] => {
    try {
      const value = JSON.parse(line)
      return value && typeof value === 'object' ? [value] : []
    } catch {
      return []
    }
  })
  const count = (value: unknown) => (typeof value === 'number' ? value : undefined)
  for (let start = 0; start < calls.length; start++) {
    const turn = calls.slice(start)
    const sum = (get: (call: ChatUsage) => unknown) => {
      const counts = turn.map((call) => count(get(call)))
      return counts.every((c) => c === undefined)
        ? undefined
        : counts.reduce<number>((total, c) => total + (c ?? 0), 0)
    }
    if (sum((c) => c.prompt_tokens) !== input || sum((c) => c.completion_tokens) !== output) {
      continue
    }
    return {
      cacheRead: sum((c) => c.prompt_tokens_details?.cached_tokens),
      cacheWrite: sum((c) => c.prompt_tokens_details?.cache_write_tokens),
      reasoning: sum((c) => c.completion_tokens_details?.reasoning_tokens),
    }
  }
  return undefined
}

/**
 * Fixes up one fx turn's parts from `@ai-sdk/harness-acp`'s bridge:
 *
 * - A command's output streams in its `in_progress` updates; the `completed` update's `content`
 *   is the output clipped, ending in `... output truncated ...`, and its `command_result` has the exit code. A shell result
 *   becomes `{ output, exitCode }` from those.
 * - MCP calls are renamed from fx's `mcp_<server>_<tool>` to `mcp__<server>__<tool>`, as Claude
 *   Code names them, for the servers the session was given. The longest matching server wins,
 *   since a server's name can itself contain `_`.
 * - A `skill` call names its skill by `location` (`skill:<source>:<n>/<name>`), and a `toolbox`
 *   call that opens a skill names it via `open` (`kind: 'skill'` / `resource`) or its
 *   `<skill_content name="...">` result; skill-opening `toolbox` calls are rewritten to `skill`,
 *   and their input gains `name`, which is how reeval reads which skill a load tool loaded.
 * - fx's prompt response names its usage `reasoningTokens`, `cacheReadTokens` and
 *   `cacheWriteTokens`, where ACP says `thoughtTokens`, `cachedReadTokens` and
 *   `cachedWriteTokens`, so the bridge drops them; the turn's `finish` part's `totalUsage` gets
 *   them back.
 */
export class FxStreamTranslator {
  private readonly prefixes: ReadonlyArray<readonly [string, string]>
  private readonly outputs = new Map<string, string>()
  private readonly exitCodes = new Map<string, number>()
  private readonly skillNames = new Map<string, string>()
  private readonly toolboxSkillCandidates = new Set<string>()
  private split: FxUsageSplit = {}

  constructor(options: { mcpServers?: readonly string[] } = {}) {
    this.prefixes = (options.mcpServers ?? [])
      .map((name) => [`mcp_${fxMcpSegment(name)}_`, name] as const)
      .sort((a, b) => b[0].length - a[0].length)
  }

  push(part: Part): Part {
    if (part.type === 'raw') {
      this.observe(record(part.rawValue))
      return part
    }
    if (part.type === 'finish') return withUsageSplit(part, this.split, false)
    if (
      (part.type !== 'tool-call' && part.type !== 'tool-result' && part.type !== 'tool-error') ||
      typeof part.toolName !== 'string'
    ) {
      return part
    }
    const name = part.toolName
    if (name === 'skill') return withSkillName(part)
    const id = typeof part.toolCallId === 'string' ? part.toolCallId : ''
    if (name === 'toolbox') {
      const skill =
        (id ? this.skillNames.get(id) : undefined) ?? toolboxInputSkill(parseInput(part.input))
      if (skill) {
        if (id) this.skillNames.set(id, skill)
        return withInputName({ ...part, toolName: 'skill' }, skill)
      }
      return part
    }
    const match = this.prefixes.find(([prefix]) => name.startsWith(prefix))
    const out = match
      ? { ...part, toolName: `mcp__${match[1]}__${name.slice(match[0].length)}` }
      : part
    if (out.type !== 'tool-result' || out.toolName !== 'bash' || !this.outputs.has(id)) return out
    const exitCode = this.exitCodes.get(id)
    return {
      ...out,
      result: { output: this.outputs.get(id), ...(exitCode === undefined ? {} : { exitCode }) },
    }
  }

  private observe(update: Record<string, unknown>) {
    if (typeof update.stopReason === 'string') {
      const usage = record(update.usage)
      const count = (key: string) => (typeof usage[key] === 'number' ? usage[key] : undefined)
      this.split = {
        cacheRead: count('cacheReadTokens'),
        cacheWrite: count('cacheWriteTokens'),
        reasoning: count('reasoningTokens'),
      }
    }
    const id = update.toolCallId
    if (typeof id !== 'string') return
    if (update.sessionUpdate === 'tool_call') {
      if (update.name === 'toolbox') {
        const rawInput = parseInput(update.rawInput)
        if (isToolboxSkillCandidate(rawInput)) this.toolboxSkillCandidates.add(id)
        const skill = toolboxInputSkill(rawInput)
        if (skill) this.skillNames.set(id, skill)
      }
      return
    }
    if (update.sessionUpdate !== 'tool_call_update') return
    const content = contentText(update.content)
    if (this.toolboxSkillCandidates.has(id) && update.status !== 'failed') {
      const openedSkill = skillContentName(content)
      if (openedSkill) this.skillNames.set(id, openedSkill)
    }
    if (update.status === 'in_progress') {
      if (content !== undefined) this.outputs.set(id, (this.outputs.get(id) ?? '') + content)
    }
    const exitCode = record(update.command_result).exit_code
    if (typeof exitCode === 'number') {
      this.exitCodes.set(id, exitCode)
      if (!this.outputs.has(id)) this.outputs.set(id, '')
    }
  }
}
