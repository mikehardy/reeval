// Claude Code subagent transcripts. Each subagent a session spawns writes
// `<session transcript without .jsonl>/subagents/agent-<id>.jsonl` beside an `agent-<id>.meta.json`
// (agent type, description, the spawning `toolUseId`, `spawnDepth`, background or not, finished).
// Workflow agents live one level down, in `subagents/workflows/<runId>/`. Metadata only, like the
// main transcript: no prompt text, prose or tool output is kept.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sanitizeSessionTitle } from './paths.ts'
import { parseTranscriptJsonl } from './transcript.ts'
import type { NormalizedEvent, SessionAgentRecord } from './types.ts'

const MAX_AGENT_TYPE_CHARS = 64

/** One subagent read from disk: its row (less the session-level fields) and its events. */
export type ParsedSubagent = {
  agent: Omit<SessionAgentRecord, 'sessionId' | 'lazyTokensRead'>
  /** Tagged with `agentId`, and with the main-agent turn that spawned it (no `turn_start` rows). */
  events: NormalizedEvent[]
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const asString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v : undefined

function readMeta(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return isObj(parsed) ? parsed : null
  } catch {
    return null
  }
}

function subagentDirs(transcriptPath: string): string[] {
  if (!transcriptPath.endsWith('.jsonl')) return []
  const root = join(transcriptPath.slice(0, -'.jsonl'.length), 'subagents')
  if (!existsSync(root)) return []
  const dirs = [root]
  const workflows = join(root, 'workflows')
  try {
    for (const name of readdirSync(workflows).sort()) {
      const dir = join(workflows, name)
      if (statSync(dir).isDirectory()) dirs.push(dir)
    }
  } catch {}
  return dirs
}

/**
 * Reads every subagent of the Claude Code session whose main transcript is `transcriptPath`.
 * `mainSpawns` are the main transcript's Agent/Task calls, so each subagent's events land in the
 * turn that spawned it; a nested subagent inherits its parent's turn. Paths normalize against
 * `rootForCwd(cwd)` for the directory each subagent ran in, or `fallbackRoot`.
 */
export function parseClaudeSubagents(
  transcriptPath: string,
  fallbackRoot: string,
  mainSpawns: ReadonlyArray<{ toolUseId: string; turn: number }>,
  rootForCwd?: (cwd: string) => string,
): ParsedSubagent[] {
  type Entry = {
    agentId: string
    meta: Record<string, unknown>
    parsed: ReturnType<typeof parseTranscriptJsonl>
  }
  const entries: Entry[] = []
  const seen = new Set<string>()
  for (const dir of subagentDirs(transcriptPath)) {
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.meta.json')) continue
      const stem = name.slice(0, -'.meta.json'.length)
      const agentId = stem.startsWith('agent-') ? stem.slice('agent-'.length) : stem
      if (seen.has(agentId)) continue
      const meta = readMeta(join(dir, name))
      if (!meta) continue
      seen.add(agentId)
      const parsed = parseTranscriptJsonl(
        join(dir, `${stem}.jsonl`),
        fallbackRoot,
        rootForCwd ? { rootForCwd } : {},
      )
      entries.push({ agentId, meta, parsed })
    }
  }
  if (!entries.length) return []

  const spawnerByToolUse = new Map<string, string>()
  for (const e of entries) {
    for (const spawn of e.parsed.spawns) spawnerByToolUse.set(spawn.toolUseId, e.agentId)
  }
  const mainTurnByToolUse = new Map(mainSpawns.map((s) => [s.toolUseId, s.turn]))
  const byId = new Map(entries.map((e) => [e.agentId, e]))

  const parentOf = (e: Entry): string | null => {
    const toolUseId = asString(e.meta.toolUseId)
    const parent = toolUseId ? spawnerByToolUse.get(toolUseId) : undefined
    return parent && parent !== e.agentId ? parent : null
  }
  const turnOf = (e: Entry, depth = 0): number | undefined => {
    const toolUseId = asString(e.meta.toolUseId)
    const direct = toolUseId ? mainTurnByToolUse.get(toolUseId) : undefined
    if (direct !== undefined) return direct
    const parent = parentOf(e)
    const parentEntry = parent ? byId.get(parent) : undefined
    return parentEntry && depth < entries.length ? turnOf(parentEntry, depth + 1) : undefined
  }

  return entries.map((e) => {
    const { agentId, meta, parsed } = e
    const turn = turnOf(e)
    const events: NormalizedEvent[] = []
    for (const ev of parsed.events) {
      if (ev.type === 'turn_start') continue
      const { turn: _subagentTurn, ...rest } = ev
      events.push({ ...rest, ...(turn !== undefined ? { turn } : {}), agentId })
    }
    const spawnDepth = typeof meta.spawnDepth === 'number' ? meta.spawnDepth : null
    const wallMs =
      parsed.firstTs && parsed.lastTs ? Date.parse(parsed.lastTs) - Date.parse(parsed.firstTs) : NaN
    const description = asString(meta.description)
    return {
      agent: {
        agentId,
        parentAgentId: parentOf(e),
        spawnToolUseId: asString(meta.toolUseId) ?? null,
        agentType: asString(meta.agentType)?.slice(0, MAX_AGENT_TYPE_CHARS) ?? null,
        description: description ? sanitizeSessionTitle(description) : null,
        model: parsed.model ?? asString(meta.model) ?? null,
        depth: spawnDepth !== null && spawnDepth >= 1 ? spawnDepth : 1,
        background: meta.requestShape === 'background',
        finished: meta.finished === true,
        startedAt: parsed.firstTs,
        endedAt: parsed.lastTs,
        durationMs:
          parsed.activeDurationMs ?? (Number.isFinite(wallMs) && wallMs >= 0 ? wallMs : null),
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        cacheWriteTokens: parsed.cacheWriteTokens,
        toolCalls: parsed.toolCalls,
        toolErrors: parsed.toolErrors,
      },
      events,
    }
  })
}
