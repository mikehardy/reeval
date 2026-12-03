// Stateless, idempotent JSONL transcript parser for Claude Code (and Cursor when available).
// Resilient to unknown/drift row types and duplicate streamed `requestId` chunks.
// Strictly metadata-only: never extracts or returns prompt text, assistant prose, or file contents.
import { existsSync, readFileSync } from 'node:fs'
import {
  normalizeSessionPath,
  sanitizeCommand,
  skillNameFromPath,
  summarizeShellProgram,
} from './paths.ts'
import type { NormalizedEvent } from './types.ts'

export type ParsedTranscript = {
  model: string | null
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  turn1InputTokens: number | null
  costUsd: number | null
  toolCalls: number
  toolErrors: number
  events: NormalizedEvent[]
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
export function parseTranscriptJsonl(transcriptPath: string, repoRoot: string): ParsedTranscript {
  const empty: ParsedTranscript = {
    model: null,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turn1InputTokens: null,
    costUsd: null,
    toolCalls: 0,
    toolErrors: 0,
    events: [],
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
  let turns = 0
  let costSum = 0
  let hasCost = false
  let toolCalls = 0
  let toolErrors = 0

  type PendingTool = {
    id: string
    tool: string
    ts: string
    turn: number
    input: Record<string, unknown>
    ok: boolean | null
    exitCode: number | null
  }
  const pendingTools: PendingTool[] = []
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

    // Ignore non-message drift / internal rows (e.g. api-request-blob, progress, file-history-snapshot).
    const rowType = asString(row.type)
    const ts = asString(row.timestamp) ?? asString(row.ts) ?? new Date().toISOString()

    // Track cost if reported directly on a row.
    const rowCost = asNumber(row.costUSD) ?? asNumber(row.total_cost_usd) ?? asNumber(row.cost_usd)
    if (rowCost !== undefined && rowCost > 0) {
      costSum += rowCost
      hasCost = true
    }

    const message = isObj(row.message) ? row.message : undefined
    const role =
      asString(message?.role) ??
      (rowType === 'user' || rowType === 'assistant' ? rowType : undefined)
    if (rowType && rowType !== 'user' && rowType !== 'assistant' && !message) {
      continue
    }

    // Count real user turns (exclude tool_result-only user messages).
    if (role === 'user') {
      const content = message?.content ?? row.content
      let hasToolResult = false
      let hasNonToolContent = false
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
            }
          } else {
            hasNonToolContent = true
          }
        }
      } else if (typeof content === 'string' && content.trim().length > 0) {
        hasNonToolContent = true
      }
      if (hasNonToolContent && !hasToolResult) {
        turns++
      }
      continue
    }

    if (role === 'assistant') {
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
          const id = asString(block.id) ?? `tool_${pendingTools.length}`
          // Deduplicate tool_use blocks emitted across streamed assistant chunks for the same id.
          if (toolById.has(id)) continue
          toolCalls++
          const entry: PendingTool = {
            id,
            tool: name,
            ts,
            turn: Math.max(turns, 1),
            input: isObj(block.input) ? block.input : {},
            ok: true,
            exitCode: null,
          }
          pendingTools.push(entry)
          toolById.set(id, entry)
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

  const events: NormalizedEvent[] = []
  for (const t of pendingTools) {
    const normalized = normalizeToolCall({
      tool: t.tool,
      input: t.input,
      repoRoot,
      ts: t.ts,
      turn: t.turn,
      ok: t.ok,
      exitCode: t.exitCode,
    })
    events.push(...normalized)
  }

  return {
    model,
    turns,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    turn1InputTokens: firstCallTotalInput,
    costUsd: hasCost ? Math.round(costSum * 1e6) / 1e6 : null,
    toolCalls,
    toolErrors,
    events,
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
    const lineLimit = asNumber(args.input.limit) ?? asNumber(args.input.lines)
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

  return []
}
