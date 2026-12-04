// Stateless, idempotent JSONL transcript parser for Claude Code (and Cursor when available).
// Resilient to unknown/drift row types and duplicate streamed `requestId` chunks.
// Strictly metadata-only: never extracts or returns prompt text, assistant prose, or file contents.
import { existsSync, readFileSync } from 'node:fs'
import {
  normalizeSessionPath,
  sanitizeCommand,
  sanitizeSessionTitle,
  skillNameFromPath,
  summarizeShellProgram,
  summarizeToolDetail,
} from './paths.ts'
import type { NormalizedEvent } from './types.ts'

export type ParsedTranscript = {
  model: string | null
  /** Short single-line, secret-scrubbed title derived from the first user prompt. */
  title: string | null
  turns: number
  /** Sum of per-turn active durations (prompt -> last response/tool result), excluding human idle gaps. */
  activeDurationMs: number | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  turn1InputTokens: number | null
  costUsd: number | null
  toolCalls: number
  toolErrors: number
  events: NormalizedEvent[]
  /** The first `cwd` a row recorded (Claude Code writes one on every message row). */
  cwd: string | null
  /** Timestamps of the first and last user or assistant rows. */
  firstTs: string | null
  lastTs: string | null
  /** Agent/Task tool calls in this transcript, each with the turn it ran in. */
  spawns: Array<{ toolUseId: string; turn: number }>
}

export type ParseTranscriptOptions = {
  /**
   * The root to normalize paths against for a transcript whose rows ran in `cwd`, when that can
   * differ from the caller's root (a subagent working in another worktree).
   */
  rootForCwd?: (cwd: string) => string
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const asString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v : undefined

const asNumber = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

type UsageBucket = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

const parseBlockInput = (raw: unknown): Record<string, unknown> => {
  if (isObj(raw)) return raw
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isObj(parsed)) return parsed
    } catch {}
  }
  return {}
}

const READ_TOOLS = new Set(['read', 'read_file', 'readfile', 'notebookread', 'view_file'])
const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'edit_file',
  'write_file',
  'strreplace',
  'search_replace',
  'apply_patch',
])
const SHELL_TOOLS = new Set(['bash', 'shell', 'run_terminal_cmd', 'terminal', 'exec'])
const SKILL_TOOLS = new Set(['skill', 'load_skill'])
const SPAWN_TOOLS = new Set(['agent', 'task'])

function extractPathFromInput(input: Record<string, unknown>): string | undefined {
  return (
    asString(input.file_path) ??
    asString(input.filePath) ??
    asString(input.path) ??
    asString(input.target_file) ??
    asString(input.notebook_path)
  )
}

function extractCommandFromInput(input: Record<string, unknown>): string | undefined {
  return asString(input.command) ?? asString(input.cmd)
}

function extractExitCodeFromResult(result: Record<string, unknown>): number | null {
  const direct = asNumber(result.exit_code) ?? asNumber(result.exitCode)
  if (direct !== undefined) return direct
  const content = typeof result.content === 'string' ? result.content : ''
  const match = /\bexit(?:ed with)? code[: ]+(\d+)\b/i.exec(content)
  return match?.[1] ? Number(match[1]) : null
}

/**
 * Parses a Claude Code or Cursor JSONL transcript from byte 0 into strictly metadata-only totals
 * and normalized events. Safe to call repeatedly on `Stop` and `SessionEnd` with identical output.
 */
export function parseTranscriptJsonl(
  transcriptPath: string,
  repoRoot: string,
  options: ParseTranscriptOptions = {},
): ParsedTranscript {
  const empty: ParsedTranscript = {
    model: null,
    title: null,
    turns: 0,
    activeDurationMs: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turn1InputTokens: null,
    costUsd: null,
    toolCalls: 0,
    toolErrors: 0,
    events: [],
    cwd: null,
    firstTs: null,
    lastTs: null,
    spawns: [],
  }
  if (!transcriptPath || !existsSync(transcriptPath)) return empty

  let raw: string
  try {
    raw = readFileSync(transcriptPath, 'utf8')
  } catch {
    return empty
  }

  const usageByRequest = new Map<string, UsageBucket>()
  let anonymousSeq = 0
  let firstCallTotalInput: number | null = null
  let model: string | null = null
  let title: string | null = null
  let turns = 0
  let costSum = 0
  let hasCost = false
  let costStateUsd: number | null = null
  let toolCalls = 0
  let toolErrors = 0
  let activeDurationTotal = 0
  let hasActiveDuration = false
  let currentTurnStartMs: number | null = null
  let currentTurnLastMs: number | null = null
  let cwd: string | null = null
  let firstTs: string | null = null
  let lastTs: string | null = null
  const spawns: Array<{ toolUseId: string; turn: number }> = []

  const flushTurnDuration = () => {
    if (
      currentTurnStartMs !== null &&
      currentTurnLastMs !== null &&
      currentTurnLastMs >= currentTurnStartMs
    ) {
      activeDurationTotal += currentTurnLastMs - currentTurnStartMs
      hasActiveDuration = true
    }
    currentTurnStartMs = null
    currentTurnLastMs = null
  }

  type PendingTool = {
    id: string
    tool: string
    ts: string
    startMs: number | null
    durationMs: number | null
    turn: number
    input: Record<string, unknown>
    ok: boolean | null
    exitCode: number | null
  }
  type TimelineItem =
    | { kind: 'turn_start'; ts: string; turn: number }
    | { kind: 'tool'; tool: PendingTool }
  const timelineItems: TimelineItem[] = []
  const toolById = new Map<string, PendingTool>()

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row: unknown
    try {
      row = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isObj(row)) continue

    const rowType = asString(row.type)
    const rawTs = asString(row.timestamp) ?? asString(row.ts)
    const ts = rawTs ?? new Date().toISOString()
    const rowMs = rawTs ? Date.parse(rawTs) : Number.NaN
    if (cwd === null) cwd = asString(row.cwd) ?? null

    // Claude Code 2.1+ writes cumulative `cost-state` records with `totalCostUSD`.
    if (rowType === 'cost-state') {
      const totalCost = asNumber(row.totalCostUSD) ?? asNumber(row.total_cost_usd)
      if (totalCost !== undefined && totalCost >= 0 && row.hasUnknownModelCost !== true) {
        costStateUsd = totalCost
      }
      continue
    }

    // Track per-row cost if reported directly on a message row.
    const rowCost = asNumber(row.costUSD) ?? asNumber(row.total_cost_usd) ?? asNumber(row.cost_usd)
    if (rowCost !== undefined && rowCost > 0) {
      costSum += rowCost
      hasCost = true
    }

    // Ignore non-message drift / internal rows even when they carry a nested `message` object
    // (e.g. Claude Code's `api-request-blob`, which replays the full prompt with `message.role === 'user'`
    // and no timestamp). Cursor transcripts omit `type` and use top-level `role`.
    if (rowType && rowType !== 'user' && rowType !== 'assistant') {
      continue
    }

    if (rawTs && (rowType === 'user' || rowType === 'assistant')) {
      firstTs ??= rawTs
      lastTs = rawTs
    }

    const message = isObj(row.message) ? row.message : undefined
    const role =
      rowType === 'user' || rowType === 'assistant'
        ? rowType
        : (asString(row.role) ?? asString(message?.role))

    // Count real user turns (exclude tool_result-only user messages and synthetic meta rows).
    if (role === 'user') {
      if (row.isMeta === true) continue
      const content = message?.content ?? row.content
      let hasToolResult = false
      let hasNonToolContent = false
      let firstPromptText: string | null = null
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObj(block)) continue
          if (block.type === 'tool_result') {
            hasToolResult = true
            const useId = asString(block.tool_use_id)
            const target = useId ? toolById.get(useId) : undefined
            const isError = block.is_error === true
            if (isError) toolErrors++
            if (target) {
              target.ok = !isError
              const code = extractExitCodeFromResult(block)
              if (code !== null) target.exitCode = code
              if (
                target.durationMs === null &&
                target.startMs !== null &&
                Number.isFinite(rowMs) &&
                rowMs >= target.startMs
              ) {
                target.durationMs = rowMs - target.startMs
              }
            }
          } else {
            hasNonToolContent = true
            if (
              firstPromptText === null &&
              block.type === 'text' &&
              typeof block.text === 'string'
            ) {
              firstPromptText = block.text
            }
          }
        }
      } else if (typeof content === 'string' && content.trim().length > 0) {
        hasNonToolContent = true
        firstPromptText = content
      }
      if (hasNonToolContent && !hasToolResult) {
        flushTurnDuration()
        turns++
        timelineItems.push({ kind: 'turn_start', ts, turn: turns })
        if (title === null && firstPromptText !== null) {
          title = sanitizeSessionTitle(firstPromptText)
        }
        if (Number.isFinite(rowMs)) {
          currentTurnStartMs = rowMs
          currentTurnLastMs = rowMs
        }
      } else if (hasToolResult && Number.isFinite(rowMs)) {
        if (currentTurnStartMs === null) currentTurnStartMs = rowMs
        currentTurnLastMs = Math.max(currentTurnLastMs ?? rowMs, rowMs)
      }
      continue
    }

    if (role === 'assistant') {
      if (Number.isFinite(rowMs)) {
        if (currentTurnStartMs === null) currentTurnStartMs = rowMs
        currentTurnLastMs = Math.max(currentTurnLastMs ?? rowMs, rowMs)
      }
      const rowModel = asString(message?.model) ?? asString(row.model)
      if (rowModel && !rowModel.startsWith('<synthetic')) {
        model = rowModel
      }

      const usage = isObj(message?.usage) ? message.usage : isObj(row.usage) ? row.usage : undefined
      if (usage) {
        const key =
          asString(row.requestId) ??
          asString(message?.id) ??
          asString(row.uuid) ??
          `anon_${anonymousSeq++}`
        const input = asNumber(usage.input_tokens) ?? asNumber(usage.inputTokens) ?? 0
        const output = asNumber(usage.output_tokens) ?? asNumber(usage.outputTokens) ?? 0
        const cacheRead =
          asNumber(usage.cache_read_input_tokens) ?? asNumber(usage.cache_read_tokens) ?? 0
        const cacheWrite =
          asNumber(usage.cache_creation_input_tokens) ?? asNumber(usage.cache_write_tokens) ?? 0
        const prev = usageByRequest.get(key)
        const next: UsageBucket = prev
          ? {
              input: Math.max(prev.input, input),
              output: Math.max(prev.output, output),
              cacheRead: Math.max(prev.cacheRead, cacheRead),
              cacheWrite: Math.max(prev.cacheWrite, cacheWrite),
            }
          : { input, output, cacheRead, cacheWrite }
        usageByRequest.set(key, next)
        if (firstCallTotalInput === null && input + cacheRead + cacheWrite > 0) {
          firstCallTotalInput = input + cacheRead + cacheWrite
        }
      }

      const content = message?.content ?? row.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObj(block) || block.type !== 'tool_use') continue
          const name = asString(block.name)
          if (!name) continue
          const id = asString(block.id) ?? `tool_${timelineItems.length}`
          // Deduplicate tool_use blocks emitted across streamed assistant chunks for the same id.
          if (toolById.has(id)) continue
          toolCalls++
          const entry: PendingTool = {
            id,
            tool: name,
            ts,
            startMs: Number.isFinite(rowMs) ? rowMs : null,
            durationMs: null,
            turn: Math.max(turns, 1),
            input: parseBlockInput(block.input),
            ok: true,
            exitCode: null,
          }
          timelineItems.push({ kind: 'tool', tool: entry })
          toolById.set(id, entry)
          if (SPAWN_TOOLS.has(name.toLowerCase())) spawns.push({ toolUseId: id, turn: entry.turn })
        }
      }
    }
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  for (const u of usageByRequest.values()) {
    inputTokens += u.input
    outputTokens += u.output
    cacheReadTokens += u.cacheRead
    cacheWriteTokens += u.cacheWrite
  }

  const root = cwd !== null && options.rootForCwd ? options.rootForCwd(cwd) : repoRoot
  const events: NormalizedEvent[] = []
  for (const item of timelineItems) {
    if (item.kind === 'turn_start') {
      events.push({ type: 'turn_start', ts: item.ts, turn: item.turn })
      continue
    }
    const t = item.tool
    const normalized = normalizeToolCall({
      tool: t.tool,
      input: t.input,
      repoRoot: root,
      ts: t.ts,
      turn: t.turn,
      ok: t.ok,
      exitCode: t.exitCode,
      ...(t.durationMs !== null ? { durationMs: t.durationMs } : {}),
    })
    events.push(...normalized)
  }

  flushTurnDuration()

  const finalCost =
    costStateUsd !== null
      ? Math.round(costStateUsd * 1e6) / 1e6
      : hasCost
        ? Math.round(costSum * 1e6) / 1e6
        : null

  return {
    model,
    title,
    turns,
    activeDurationMs: hasActiveDuration ? activeDurationTotal : null,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    turn1InputTokens: firstCallTotalInput,
    costUsd: finalCost,
    toolCalls,
    toolErrors,
    events,
    cwd,
    firstTs,
    lastTs,
    spawns,
  }
}

/** Converts one tool invocation into metadata-only normalized event(s); never retains content. */
export function normalizeToolCall(args: {
  tool: string
  input: Record<string, unknown>
  repoRoot: string
  ts: string
  turn?: number
  ok?: boolean | null
  exitCode?: number | null
  durationMs?: number
}): NormalizedEvent[] {
  const lower = args.tool.toLowerCase()
  const base = {
    ts: args.ts,
    tool: args.tool,
    ...(args.turn !== undefined ? { turn: args.turn } : {}),
    ...(args.ok !== undefined ? { ok: args.ok } : {}),
    ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
  }

  if (SKILL_TOOLS.has(lower)) {
    const skillName =
      asString(args.input.skill) ?? asString(args.input.name) ?? asString(args.input.skill_name)
    if (!skillName) return []
    return [
      {
        ...base,
        type: 'skill_load',
        skillName,
        loadReason: 'tool_invoke',
      },
    ]
  }

  if (READ_TOOLS.has(lower)) {
    const rawPath = extractPathFromInput(args.input)
    if (!rawPath) return []
    const path = normalizeSessionPath(args.repoRoot, rawPath)
    if (!path) return []
    const lineOffset = asNumber(args.input.offset) ?? asNumber(args.input.start_line)
    const endLine = asNumber(args.input.end_line)
    const lineLimit =
      asNumber(args.input.limit) ??
      asNumber(args.input.lines) ??
      (lineOffset !== undefined && endLine !== undefined && endLine >= lineOffset
        ? endLine - lineOffset + 1
        : undefined)
    const skillName = skillNameFromPath(path)
    const out: NormalizedEvent[] = [
      {
        ...base,
        type: 'file_read',
        path,
        loadReason: 'tool_read',
        ...(lineOffset !== undefined ? { lineOffset } : {}),
        ...(lineLimit !== undefined ? { lineLimit } : {}),
        ...(skillName ? { skillName } : {}),
      },
    ]
    if (skillName) {
      out.push({
        ...base,
        type: 'skill_load',
        path,
        skillName,
        loadReason: 'skill_file_read',
      })
    }
    return out
  }

  if (EDIT_TOOLS.has(lower)) {
    const rawPath = extractPathFromInput(args.input)
    if (!rawPath) return []
    const path = normalizeSessionPath(args.repoRoot, rawPath)
    if (!path) return []
    return [
      {
        ...base,
        type: 'file_edit',
        path,
      },
    ]
  }

  if (SHELL_TOOLS.has(lower)) {
    const rawCmd = extractCommandFromInput(args.input)
    if (!rawCmd) return []
    const command = sanitizeCommand(rawCmd)
    const program = summarizeShellProgram(command)
    return [
      {
        ...base,
        type: 'shell_exec',
        command,
        program,
        ...(args.exitCode !== undefined ? { exitCode: args.exitCode } : {}),
      },
    ]
  }

  // Record metadata-only tool_call for other tools (Grep, Glob, WebSearch, MCP, Task, etc.)
  // with a short redacted summary string and never file contents or raw output.
  const detail = summarizeToolDetail(args.tool, args.input, args.repoRoot)
  return [{ ...base, type: 'tool_call', ...(detail ? { detail } : {}) }]
}
