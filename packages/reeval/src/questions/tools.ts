// The 7 read-only MVP AI SDK tools over an `EvalQuerySource` (both freeform and blinded pairwise).
import { tool } from 'ai'
import { z } from 'zod'
import { redactSecrets } from '../redact.ts'
import type { EvalQuerySource, QuestionTraceToolCall } from './types.ts'

const MAX_TOOL_OUTPUT_CHARS = 24 * 1024

export type QuestionToolsOptions = {
  source: EvalQuerySource
  /** In blinded pairwise mode, tool inputs accept only `candidate: 'A' | 'B'` (no raw trialId/variant). */
  blinded?: boolean
  /** Collects every tool invocation for the `<eval>/questions/<index>.json` trace. */
  trace?: QuestionTraceToolCall[]
}

function capOutput<T>(value: T): T | { truncated: true; preview: string } {
  const json = JSON.stringify(value)
  if (json.length <= MAX_TOOL_OUTPUT_CHARS) {
    const redacted = redactSecrets(json)
    return redacted === json ? value : (JSON.parse(redacted) as T)
  }
  return {
    truncated: true,
    preview: `${redactSecrets(json.slice(0, MAX_TOOL_OUTPUT_CHARS))}… [truncated ${json.length - MAX_TOOL_OUTPUT_CHARS} chars; narrow your query or paginate]`,
  }
}

const AGGREGATE_METRICS = ['count', 'passRate', 'sum', 'mean', 'median', 'p95'] as const
const AGGREGATE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'steps',
  'toolCalls',
  'costUsd',
  'durationMs',
  'score',
] as const

const OUTCOMES = ['pass', 'fail', 'infra_error', 'skipped'] as const
const CANDIDATE_SCHEMA = z.enum(['A', 'B'])

export function createQuestionTools({ source, blinded = false, trace }: QuestionToolsOptions) {
  let stepCounter = 0

  const record = async <I, O>(toolName: string, input: I, fn: () => Promise<O>) => {
    const step = ++stepCounter
    try {
      const raw = await fn()
      const output = capOutput(raw)
      trace?.push({ step, toolName, input, output })
      return output
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error))
      const output = { error: message }
      trace?.push({ step, toolName, input, output })
      return output
    }
  }

  if (blinded) {
    return {
      list_grader_results: tool({
        description:
          'Inspect per-candidate grader verdicts, scores, weights, required flags, judge reasons, and classification answers.',
        inputSchema: z.object({
          candidate: CANDIDATE_SCHEMA.optional().describe(
            'Restrict to Candidate A or Candidate B.',
          ),
          grader: z.string().optional().describe('Filter by grader name.'),
          passed: z.boolean().optional().describe('Filter by pass/fail status.'),
        }),
        execute: (input) =>
          record('list_grader_results', input, () =>
            source.listGraderResults({
              ...(input.candidate ? { trialId: input.candidate } : {}),
              ...(input.grader !== undefined ? { grader: input.grader } : {}),
              ...(input.passed !== undefined ? { passed: input.passed } : {}),
            }),
          ),
      }),

      list_tool_calls: tool({
        description:
          'Inspect agent tool invocations for Candidate A and/or Candidate B (tool name, summarized arguments, ok/error status, duration, step index).',
        inputSchema: z.object({
          candidate: CANDIDATE_SCHEMA.optional().describe(
            'Restrict to Candidate A or Candidate B.',
          ),
          toolName: z.string().optional().describe('Filter by tool name.'),
          status: z.enum(['ok', 'error']).optional().describe('Filter by call outcome.'),
          offset: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        }),
        execute: (input) =>
          record('list_tool_calls', input, async () => {
            const limit = input.limit ?? 50
            const offset = input.offset ?? 0
            const rows = await source.listToolCalls({
              ...(input.candidate ? { trialId: input.candidate } : {}),
              ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
              ...(input.status !== undefined ? { status: input.status } : {}),
              offset,
              limit: limit + 1,
            })
            const truncated = rows.length > limit
            return {
              items: truncated ? rows.slice(0, limit) : rows,
              truncated,
              nextOffset: truncated ? offset + limit : null,
            }
          }),
      }),

      get_trial_diff: tool({
        description:
          'Read the unified git diff or changed-file stat summary for Candidate A or Candidate B.',
        inputSchema: z.object({
          candidate: CANDIDATE_SCHEMA.describe('Which candidate to inspect: A or B.'),
          path: z.string().optional().describe('Optional path prefix or glob filter.'),
          statOnly: z.boolean().optional().describe('Return changed file list only without patch.'),
          offset: z.number().int().min(0).optional().describe('0-based starting line offset.'),
          limit: z.number().int().min(1).max(400).optional().describe('Max diff lines to return.'),
        }),
        execute: (input) =>
          record('get_trial_diff', input, () =>
            source.getTrialDiff({
              trialId: input.candidate,
              ...(input.path !== undefined ? { path: input.path } : {}),
              ...(input.statOnly !== undefined ? { statOnly: input.statOnly } : {}),
              ...(input.offset !== undefined ? { offset: input.offset } : {}),
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
            }),
          ),
      }),

      get_trial_transcript: tool({
        description:
          'Inspect Candidate A or Candidate B trajectory turns and steps. Use mode "outline" for compact step summaries with per-step tokens and latency, or "full" for detailed events.',
        inputSchema: z.object({
          candidate: CANDIDATE_SCHEMA.describe('Which candidate to inspect: A or B.'),
          mode: z.enum(['outline', 'full']).optional().describe('Default: outline.'),
          fromStep: z.number().int().min(1).optional(),
          toStep: z.number().int().min(1).optional(),
        }),
        execute: (input) =>
          record('get_trial_transcript', input, () =>
            source.getTrialTranscript({
              trialId: input.candidate,
              ...(input.mode !== undefined ? { mode: input.mode } : {}),
              ...(input.fromStep !== undefined ? { fromStep: input.fromStep } : {}),
              ...(input.toStep !== undefined ? { toStep: input.toStep } : {}),
            }),
          ),
      }),

      search_trials: tool({
        description:
          'Substring or regex search across Candidate A and/or Candidate B transcripts, diffs, changed files, or grader reasons.',
        inputSchema: z.object({
          pattern: z.string().min(1).describe('Substring or regular expression.'),
          scope: z.enum(['transcript', 'diff', 'files', 'graders']),
          candidates: z.array(CANDIDATE_SCHEMA).min(1).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        }),
        execute: (input) =>
          record('search_trials', input, () =>
            source.searchTrials({
              pattern: input.pattern,
              scope: input.scope,
              ...(input.candidates ? { trialIds: input.candidates } : {}),
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
            }),
          ),
      }),

      get_trial_file: tool({
        description:
          'Read a file (or line range) from Candidate A or Candidate B finalState workspace snapshot or text artifacts.',
        inputSchema: z.object({
          candidate: CANDIDATE_SCHEMA.describe('Which candidate to read from: A or B.'),
          path: z.string().min(1).describe('Relative path within the workspace.'),
          offset: z.number().int().min(1).optional().describe('1-based starting line number.'),
          limit: z.number().int().min(1).max(400).optional().describe('Max lines to return.'),
        }),
        execute: (input) =>
          record('get_trial_file', input, () =>
            source.getTrialFile({
              trialId: input.candidate,
              path: input.path,
              ...(input.offset !== undefined ? { offset: input.offset } : {}),
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
            }),
          ),
      }),

      aggregate_trials: tool({
        description:
          'Deterministic grouping and math over Candidate A and Candidate B metrics or grader results.',
        inputSchema: z.object({
          groupBy: z.enum(['variant', 'outcome', 'grader']),
          metrics: z.array(z.enum(AGGREGATE_METRICS)).min(1),
          field: z.enum(AGGREGATE_FIELDS).optional(),
          filters: z
            .object({
              outcome: z.enum(OUTCOMES).optional(),
              grader: z.string().optional(),
            })
            .optional(),
        }),
        execute: (input) =>
          record('aggregate_trials', input, () =>
            source.aggregateTrials({
              groupBy: input.groupBy,
              metrics: input.metrics,
              ...(input.field !== undefined ? { field: input.field } : {}),
              ...(input.filters !== undefined ? { filters: input.filters } : {}),
            }),
          ),
      }),
    }
  }

  return {
    list_grader_results: tool({
      description:
        'Inspect detailed per-trial grader verdicts, scores, weights, required flags, judge reasons, and classification answers.',
      inputSchema: z.object({
        trialId: z.string().optional().describe('Filter by trialId.'),
        grader: z.string().optional().describe('Filter by grader name.'),
        passed: z.boolean().optional().describe('Filter by pass/fail status.'),
        variant: z.string().optional().describe('Filter by environment/variant name.'),
        agent: z.string().optional().describe('Filter by agent id.'),
      }),
      execute: (input) =>
        record('list_grader_results', input, () => source.listGraderResults(input)),
    }),

    list_tool_calls: tool({
      description:
        'Inspect agent tool invocations across trials (tool name, summarized arguments, ok/error status, duration, step index). Supports pagination.',
      inputSchema: z.object({
        trialId: z.string().optional(),
        toolName: z.string().optional(),
        status: z.enum(['ok', 'error']).optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      execute: (input) =>
        record('list_tool_calls', input, async () => {
          const limit = input.limit ?? 50
          const offset = input.offset ?? 0
          const rows = await source.listToolCalls({ ...input, offset, limit: limit + 1 })
          const truncated = rows.length > limit
          return {
            items: truncated ? rows.slice(0, limit) : rows,
            truncated,
            nextOffset: truncated ? offset + limit : null,
          }
        }),
    }),

    get_trial_diff: tool({
      description: 'Read a trial unified git diff or changed-file stat summary.',
      inputSchema: z.object({
        trialId: z.string().min(1),
        path: z.string().optional().describe('Optional path prefix or glob filter.'),
        statOnly: z.boolean().optional().describe('Return changed file list only without patch.'),
        offset: z.number().int().min(0).optional().describe('0-based starting line offset.'),
        limit: z.number().int().min(1).max(400).optional().describe('Max diff lines to return.'),
      }),
      execute: (input) => record('get_trial_diff', input, () => source.getTrialDiff(input)),
    }),

    get_trial_transcript: tool({
      description:
        'Inspect a trial trajectory turns and steps. Use mode "outline" for compact step summaries with per-step tokens and latency, or "full" for detailed events.',
      inputSchema: z.object({
        trialId: z.string().min(1),
        mode: z.enum(['outline', 'full']).optional().describe('Default: outline.'),
        fromStep: z.number().int().min(1).optional(),
        toStep: z.number().int().min(1).optional(),
      }),
      execute: (input) =>
        record('get_trial_transcript', input, () => source.getTrialTranscript(input)),
    }),

    search_trials: tool({
      description:
        'Substring or regex search across trial trajectories, diffs, changed files, or grader reasons.',
      inputSchema: z.object({
        pattern: z.string().min(1).describe('Substring or regular expression.'),
        scope: z.enum(['transcript', 'diff', 'files', 'graders']),
        trialIds: z.array(z.string().min(1)).optional(),
        variant: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      execute: (input) => record('search_trials', input, () => source.searchTrials(input)),
    }),

    get_trial_file: tool({
      description:
        'Read a file (or line range) from a trial finalState workspace snapshot or captured text artifacts.',
      inputSchema: z.object({
        trialId: z.string().min(1),
        path: z.string().min(1).describe('Relative path within the workspace.'),
        offset: z.number().int().min(1).optional().describe('1-based starting line number.'),
        limit: z.number().int().min(1).max(400).optional().describe('Max lines to return.'),
      }),
      execute: (input) => record('get_trial_file', input, () => source.getTrialFile(input)),
    }),

    aggregate_trials: tool({
      description:
        'Deterministic grouping and math over trials and grader results (count, passRate, sum, mean, median, p95, and classification choice distributions).',
      inputSchema: z.object({
        groupBy: z.enum(['variant', 'agent', 'outcome', 'grader']),
        metrics: z.array(z.enum(AGGREGATE_METRICS)).min(1),
        field: z.enum(AGGREGATE_FIELDS).optional(),
        filters: z
          .object({
            variant: z.string().optional(),
            agent: z.string().optional(),
            outcome: z.enum(OUTCOMES).optional(),
            grader: z.string().optional(),
          })
          .optional(),
      }),
      execute: (input) => record('aggregate_trials', input, () => source.aggregateTrials(input)),
    }),
  }
}
