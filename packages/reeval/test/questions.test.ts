import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { writeTar } from '@reeval/sandbox-docker'
import type { EvalEntry, RunRecord, TrialRecord } from '../src/history/types.ts'
import { BlindedPairQuerySource } from '../src/questions/blind.ts'
import { LocalEvalQuerySource } from '../src/questions/local-source.ts'
import {
  matchPairwiseTrials,
  reconcilePairVerdict,
  runFreeformQuestion,
  runPairwiseQuestion,
} from '../src/questions/runner.ts'
import { createQuestionTools } from '../src/questions/tools.ts'
import type { QuestionTrace } from '../src/questions/types.ts'
import { createStudioApi } from '../src/studio/server.ts'
import { project, readRun, runCli, tempDir } from './helpers.ts'

// ---------------------------------------------------------------------------
// Synthetic RunRecord v4 fixture for LocalEvalQuerySource & BlindedPairQuerySource
// ---------------------------------------------------------------------------

function makeTrial(
  overrides: Partial<TrialRecord> & { id: string; cell: string; n: number },
): TrialRecord {
  const { id, cell, n, ...rest } = overrides
  return {
    id,
    key: `${cell}#${n}`,
    cell,
    n,
    outcome: 'pass',
    score: 1,
    minScore: 1,
    durationMs: 1200,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.200Z',
    agent: { id: 'fake', harness: 'fake', model: 'fake-model' },
    environment: 'base',
    usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 0, reasoning: 5 },
    cost: { usd: 0.005, source: 'estimated' },
    activity: {
      llmCalls: 2,
      tools: 2,
      failedTools: 0,
      toolCounts: { read_file: 1, write_file: 1 },
      filesModified: ['src/app.ts'],
      filesCreated: [],
      filesDeleted: [],
    },
    grades: [
      {
        kind: 'assert',
        grader: 'compiles',
        score: 1,
        weight: 1,
        required: true,
        summary: 'ok',
      },
    ],
    turns: [
      {
        turn: 0,
        prompt: 'Fix the bug in src/app.ts',
        text: 'Fixed the bug',
        durationMs: 1200,
        status: 'completed',
      },
    ],
    finalState: {
      files: {},
      artifacts: [],
      changedFiles: [{ status: 'M', path: 'src/app.ts' }],
    },
    ...rest,
  } as TrialRecord
}

function buildSyntheticRun(dir: string): { run: RunRecord; evalEntry: EvalEntry; runDir: string } {
  const runId = '2026-01-01T00-00-00Z-aaaa1111'
  const runDir = join(dir, runId)
  mkdirSync(runDir, { recursive: true })

  const writeArtifact = (rel: string, data: string | Buffer) => {
    const abs = join(runDir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, data)
    return { path: rel, bytes: Buffer.byteLength(data) }
  }

  // Diffs (intentionally include env names to verify blinding scrubs them)
  const baseDiffRef = writeArtifact(
    'eval/base-1/diff.patch',
    [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,2 @@',
      '-export const mode = "old"',
      '+export const mode = "legacy-env broken"',
      'diff --git a/src/other.ts b/src/other.ts',
      '--- a/src/other.ts',
      '+++ b/src/other.ts',
      '@@ -1 +1 @@',
      '-x',
      '+y',
    ].join('\n'),
  )
  const varDiffRef = writeArtifact(
    'eval/var-1/diff.patch',
    [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,2 @@',
      '-export const mode = "old"',
      '+export const mode = "fast-skill fixed"',
    ].join('\n'),
  )

  // Workspace tarballs + workspace manifests (with text + binary file)
  const baseTar = gzipSync(
    writeTar([
      {
        type: 'file',
        path: 'src/app.ts',
        mode: 0o644,
        mtime: 0,
        data: Buffer.from('line1\nexport const mode = "legacy-env broken"\nline3\n'),
      },
      {
        type: 'file',
        path: 'assets/logo.bin',
        mode: 0o644,
        mtime: 0,
        data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
      },
    ]),
  )
  const varTar = gzipSync(
    writeTar([
      {
        type: 'file',
        path: 'src/app.ts',
        mode: 0o644,
        mtime: 0,
        data: Buffer.from('line1\nexport const mode = "fast-skill fixed"\nline3\n'),
      },
    ]),
  )
  const baseWsRef = writeArtifact('eval/base-1/workspace.tar.gz', baseTar)
  const varWsRef = writeArtifact('eval/var-1/workspace.tar.gz', varTar)
  const baseManifestRef = writeArtifact(
    'eval/base-1/workspace-manifest.json',
    JSON.stringify({
      schemaVersion: 1,
      files: [
        { path: 'src/app.ts', sha256: 'a'.repeat(64), bytes: 50 },
        { path: 'assets/logo.bin', sha256: 'b'.repeat(64), bytes: 7 },
      ],
    }),
  )
  const varManifestRef = writeArtifact(
    'eval/var-1/workspace-manifest.json',
    JSON.stringify({
      schemaVersion: 1,
      files: [{ path: 'src/app.ts', sha256: 'c'.repeat(64), bytes: 49 }],
    }),
  )

  // Trajectories using real TrajectoryLine v4 shapes (including per-step model-call tokens & latency)
  const baseTraj = [
    { type: 'prompt', turn: 0, text: 'Fix the bug in src/app.ts' },
    { type: 'text', turn: 0, step: 1, text: 'Inspecting src/app.ts in legacy-env', durationMs: 50 },
    {
      type: 'tool',
      turn: 0,
      step: 1,
      tool: 'read_file',
      input: { path: 'src/app.ts' },
      output: 'export const mode = "old"',
      ok: true,
      durationMs: 45,
    },
    {
      type: 'model-call',
      turn: 0,
      durationMs: 300,
      usage: { input: 100, output: 30, cacheRead: 10, cacheWrite: 0, reasoning: 5 },
    },
    {
      type: 'tool',
      turn: 0,
      step: 2,
      tool: 'shell',
      input: { cmd: 'npm test' },
      output: 'FAIL: legacy-env assertion failed',
      ok: false,
      durationMs: 600,
    },
    {
      type: 'model-call',
      turn: 0,
      durationMs: 400,
      usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 0, reasoning: 5 },
    },
    { type: 'turn-end', turn: 0, durationMs: 2500 },
  ]
  const varTraj = [
    { type: 'prompt', turn: 0, text: 'Fix the bug in src/app.ts' },
    { type: 'text', turn: 0, step: 1, text: 'Updating src/app.ts with fast-skill', durationMs: 40 },
    {
      type: 'tool',
      turn: 0,
      step: 1,
      tool: 'read_file',
      input: { path: 'src/app.ts' },
      output: 'export const mode = "old"',
      ok: true,
      durationMs: 25,
    },
    {
      type: 'tool',
      turn: 0,
      step: 1,
      tool: 'write_file',
      input: { path: 'src/app.ts' },
      output: 'wrote src/app.ts',
      ok: true,
      durationMs: 30,
    },
    {
      type: 'model-call',
      turn: 0,
      durationMs: 250,
      usage: { input: 120, output: 40, cacheRead: 30, cacheWrite: 0, reasoning: 5 },
    },
    { type: 'turn-end', turn: 0, durationMs: 1100 },
  ]
  const baseTrajRef = writeArtifact(
    'eval/base-1/trajectory.jsonl',
    baseTraj.map((l) => JSON.stringify(l)).join('\n'),
  )
  const varTrajRef = writeArtifact(
    'eval/var-1/trajectory.jsonl',
    varTraj.map((l) => JSON.stringify(l)).join('\n'),
  )

  const baseTrial = makeTrial({
    id: 'fake/legacy-env/fake#1',
    cell: 'fake/legacy-env/fake',
    n: 1,
    environment: 'legacy-env',
    outcome: 'fail',
    score: 0,
    durationMs: 2500,
    usage: { input: 200, output: 80, cacheRead: 20, cacheWrite: 0, reasoning: 10 },
    cost: { usd: 0.012, source: 'estimated' },
    activity: {
      llmCalls: 3,
      tools: 2,
      failedTools: 1,
      toolCounts: { read_file: 1, shell: 1 },
      filesModified: ['src/app.ts'],
      filesCreated: [],
      filesDeleted: [],
    },
    grades: [
      {
        kind: 'code',
        grader: 'tests-pass',
        score: 0,
        weight: 1,
        required: true,
        grade: { reason: 'legacy-env failed unit test' },
      },
      {
        kind: 'judge',
        grader: 'style-class',
        score: 1,
        weight: 1,
        required: false,
        grade: 'verbose',
        judge: { calls: [{ answer: 'verbose', reason: 'verbose code in legacy-env' }] },
      },
    ],
    finalState: {
      files: {
        diff: baseDiffRef,
        trajectory: baseTrajRef,
        workspace: baseWsRef,
        workspaceManifest: baseManifestRef,
      },
      artifacts: [],
      changedFiles: [
        { status: 'M', path: 'src/app.ts' },
        { status: 'M', path: 'src/other.ts' },
      ],
    },
  })

  const varTrial = makeTrial({
    id: 'fake/fast-skill/fake#1',
    cell: 'fake/fast-skill/fake',
    n: 1,
    environment: 'fast-skill',
    outcome: 'pass',
    score: 1,
    durationMs: 1100,
    usage: { input: 120, output: 40, cacheRead: 30, cacheWrite: 0, reasoning: 5 },
    cost: { usd: 0.004, source: 'estimated' },
    activity: {
      llmCalls: 2,
      tools: 2,
      failedTools: 0,
      toolCounts: { read_file: 1, write_file: 1 },
      filesModified: ['src/app.ts'],
      filesCreated: [],
      filesDeleted: [],
    },
    grades: [
      {
        kind: 'code',
        grader: 'tests-pass',
        score: 1,
        weight: 1,
        required: true,
        grade: { reason: 'fast-skill passed all tests' },
      },
      {
        kind: 'judge',
        grader: 'style-class',
        score: 1,
        weight: 1,
        required: false,
        grade: 'concise',
        judge: { calls: [{ answer: 'concise', reason: 'clean in fast-skill' }] },
      },
    ],
    finalState: {
      files: {
        diff: varDiffRef,
        trajectory: varTrajRef,
        workspace: varWsRef,
        workspaceManifest: varManifestRef,
      },
      artifacts: [],
      changedFiles: [{ status: 'M', path: 'src/app.ts' }],
    },
  })

  const evalEntry: EvalEntry = {
    name: 'fix-bug',
    slug: 'eval',
    file: 'fix.eval.ts',
    description: 'Fix the bug',
    minScore: 1,
    compare: { baseline: 'legacy-env', variants: ['fast-skill'] },
    cells: [
      {
        key: 'fake/legacy-env/fake',
        harness: 'fake',
        sandbox: 'fake',
        environment: 'legacy-env',
        variant: 'legacy-env',
        role: 'baseline',
        agent: { id: 'fake', harness: 'fake', model: 'fake-model' },
        trials: 1,
        passed: 0,
        failed: 1,
        errored: 0,
        skipped: 0,
        passRate: 0,
        meanScore: 0,
        passAtK: { '1': 0 },
        passHatK: 0,
      },
      {
        key: 'fake/fast-skill/fake',
        harness: 'fake',
        sandbox: 'fake',
        environment: 'fast-skill',
        variant: 'fast-skill',
        role: 'variant',
        agent: { id: 'fake', harness: 'fake', model: 'fake-model' },
        trials: 1,
        passed: 1,
        failed: 0,
        errored: 0,
        skipped: 0,
        passRate: 1,
        meanScore: 1,
        passAtK: { '1': 1 },
        passHatK: 1,
      },
    ],
    trials: [baseTrial, varTrial],
  } as EvalEntry

  const run = {
    schemaVersion: 4,
    id: runId,
    createdAt: '2026-01-01T00:00:00.000Z',
    reevalVersion: '0.31.0',
    evals: [evalEntry],
  } as unknown as RunRecord

  writeFileSync(join(dir, `${runId}.json`), JSON.stringify(run, null, 2))
  return { run, evalEntry, runDir }
}

// ---------------------------------------------------------------------------
// Scripted AI SDK v4 LanguageModel for testing multi-step tool calling + Output.object
// ---------------------------------------------------------------------------

type ScriptStep =
  | { kind: 'tool-call'; toolName: string; input: Record<string, unknown> }
  | { kind: 'json'; value: unknown }
  | { kind: 'error'; message: string }

function scriptedLanguageModel(
  steps: ScriptStep[],
  seenPrompts: unknown[] = [],
  modelId = 'scripted-v4',
) {
  let idx = 0
  return {
    specificationVersion: 'v4' as const,
    provider: 'test',
    modelId,
    supportedUrls: {},
    doGenerate: async (options: { prompt: unknown }) => {
      seenPrompts.push(options.prompt)
      const step = steps[idx++]
      if (!step) throw new Error(`scriptedLanguageModel ran out of steps at call ${idx}`)
      if (step.kind === 'error') throw new Error(step.message)
      if (step.kind === 'tool-call') {
        return {
          content: [
            {
              type: 'tool-call' as const,
              toolCallId: `call_${idx}`,
              toolName: step.toolName,
              input: JSON.stringify(step.input),
            },
          ],
          finishReason: { unified: 'tool-calls' as const, raw: 'tool_use' },
          usage: {
            inputTokens: { total: 40, noCache: 35, cacheRead: 5, cacheWrite: 0 },
            outputTokens: { total: 15, text: 12, reasoning: 3 },
          },
          warnings: [],
        }
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(step.value) }],
        finishReason: { unified: 'stop' as const, raw: 'end_turn' },
        usage: {
          inputTokens: { total: 60, noCache: 50, cacheRead: 10, cacheWrite: 0 },
          outputTokens: { total: 25, text: 20, reasoning: 5 },
        },
        warnings: [],
      }
    },
    doStream: async () => {
      throw new Error('doStream not used')
    },
  }
}

// ---------------------------------------------------------------------------
// 1. LocalEvalQuerySource (all 8 methods, .fromRunDir & .fromAssembled)
// ---------------------------------------------------------------------------

describe('LocalEvalQuerySource', () => {
  test('all 7 query tools + getContext work over runDir and assembled regrade overlay', async () => {
    const dir = tempDir('q-source')
    const { run, evalEntry, runDir } = buildSyntheticRun(dir)
    const source = LocalEvalQuerySource.fromRunDir(evalEntry, runDir)

    // 1. getContext
    const ctx = await source.getContext()
    assert.equal(ctx.evalName, 'fix-bug')
    assert.deepEqual(ctx.compare, {
      baseline: 'legacy-env',
      variants: ['fast-skill'],
      agents: ['fake'],
    })
    assert.equal(ctx.cells.length, 2)
    assert.equal(ctx.trials.length, 2)
    assert.deepEqual(
      ctx.graders.map((g) => g.name),
      ['tests-pass', 'style-class'],
    )
    const baseCtxTrial = ctx.trials.find((tr) => tr.variant === 'legacy-env')
    assert.equal(baseCtxTrial?.failingGraders.length, 1)
    assert.equal(baseCtxTrial?.failingGraders[0]?.grader, 'tests-pass')

    // 2. listGraderResults
    const failing = await source.listGraderResults({ passed: false })
    assert.equal(failing.length, 1)
    assert.equal(failing[0]?.variant, 'legacy-env')
    assert.equal(failing[0]?.grader, 'tests-pass')
    const styles = await source.listGraderResults({ grader: 'style-class' })
    assert.equal(styles.length, 2)
    assert.deepEqual(
      styles.map((s) => s.answer),
      ['verbose', 'concise'],
    )

    // 3. listToolCalls
    const failedCalls = await source.listToolCalls({ status: 'error' })
    assert.equal(failedCalls.length, 1)
    assert.equal(failedCalls[0]?.toolName, 'shell')
    assert.match(failedCalls[0]?.error ?? '', /assertion failed/)
    const pagedCalls = await source.listToolCalls({ offset: 1, limit: 2 })
    assert.equal(pagedCalls.length, 2)

    // 4. getTrialDiff
    const fullDiff = await source.getTrialDiff({ trialId: 'fake/legacy-env/fake#1' })
    assert.match(fullDiff.diff ?? '', /src\/app\.ts/)
    assert.match(fullDiff.diff ?? '', /src\/other\.ts/)
    const filteredDiff = await source.getTrialDiff({
      trialId: 'fake/legacy-env/fake#1',
      path: 'src/app.ts',
    })
    assert.match(filteredDiff.diff ?? '', /legacy-env broken/)
    assert.ok(!(filteredDiff.diff ?? '').includes('src/other.ts'))
    const clippedDiff = await source.getTrialDiff({
      trialId: 'fake/legacy-env/fake#1',
      offset: 0,
      limit: 2,
    })
    assert.equal(clippedDiff.truncated, true)
    assert.equal(clippedDiff.nextOffset, 2)

    // 5. getTrialTranscript (outline with per-step tokens & durationMs, and full)
    const outline = await source.getTrialTranscript({
      trialId: 'fake/legacy-env/fake#1',
      mode: 'outline',
    })
    assert.equal(outline.mode, 'outline')
    assert.ok((outline.outline?.length ?? 0) >= 2)
    const stepWithTokens = outline.outline?.find((s) => s.tokens.input === 100)
    assert.ok(stepWithTokens, 'outline step attaches per-step model-call tokens')
    assert.equal(stepWithTokens.tokens.output, 30)
    assert.ok((stepWithTokens.durationMs ?? 0) >= 300)

    const full = await source.getTrialTranscript({
      trialId: 'fake/legacy-env/fake#1',
      mode: 'full',
      fromStep: 1,
      toStep: 2,
    })
    assert.equal(full.mode, 'full')
    assert.ok((full.entries?.length ?? 0) > 0)

    // 6. searchTrials
    const hits = await source.searchTrials({ pattern: 'broken', scope: 'diff' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.trialId, 'fake/legacy-env/fake#1')
    assert.equal(hits[0]?.scope, 'diff')
    const reasonHits = await source.searchTrials({ pattern: 'passed all', scope: 'graders' })
    assert.equal(reasonHits.length, 1)
    assert.equal(reasonHits[0]?.trialId, 'fake/fast-skill/fake#1')
    const fileHits = await source.searchTrials({ pattern: 'fast-skill fixed', scope: 'files' })
    assert.equal(fileHits.length, 1)

    // 7. getTrialFile (text, offset/limit, binary guard, traversal guard, missing file)
    const fileRes = await source.getTrialFile({
      trialId: 'fake/legacy-env/fake#1',
      path: 'src/app.ts',
      offset: 2,
      limit: 1,
    })
    assert.equal(fileRes.found, true)
    assert.equal(fileRes.content, 'export const mode = "legacy-env broken"')
    assert.equal(fileRes.truncated, true)
    assert.equal(fileRes.nextOffset, 3)

    const binaryRes = await source.getTrialFile({
      trialId: 'fake/legacy-env/fake#1',
      path: 'assets/logo.bin',
    })
    assert.equal(binaryRes.found, true)
    assert.equal(binaryRes.content, null)
    assert.match(binaryRes.note ?? '', /binary/i)

    const traversalRes = await source.getTrialFile({
      trialId: 'fake/legacy-env/fake#1',
      path: '../etc/passwd',
    })
    assert.equal(traversalRes.found, false)
    assert.match(traversalRes.note ?? '', /invalid path/i)

    const missingRes = await source.getTrialFile({
      trialId: 'fake/legacy-env/fake#1',
      path: 'does-not-exist.ts',
    })
    assert.equal(missingRes.found, false)

    // 8. aggregateTrials (metrics + grouping + classification choices)
    const byVariant = await source.aggregateTrials({
      groupBy: 'variant',
      metrics: ['count', 'passRate', 'mean'],
      field: 'durationMs',
    })
    const baseRow = byVariant.groups.find((r) => r.group === 'legacy-env')
    const varRow = byVariant.groups.find((r) => r.group === 'fast-skill')
    assert.equal(baseRow?.passRate, 0)
    assert.equal(baseRow?.mean, 2500)
    assert.equal(varRow?.passRate, 1)
    assert.equal(varRow?.mean, 1100)

    const byAgent = await source.aggregateTrials({
      groupBy: 'agent',
      metrics: ['mean', 'p95'],
      field: 'costUsd',
    })
    assert.equal(byAgent.groups[0]?.mean, 0.008)
    assert.equal(byAgent.groups[0]?.p95, 0.0116)

    const byGrader = await source.aggregateTrials({
      groupBy: 'grader',
      metrics: ['count'],
    })
    const styleGroup = byGrader.groups.find((g) => g.group === 'style-class')
    assert.deepEqual(styleGroup?.choices, { verbose: 1, concise: 1 })

    // Also works via fromAssembled() (in-memory artifact overlay before persistence)
    const diffPath = evalEntry.trials[1]!.finalState.files.diff!.path
    const assembledSource = LocalEvalQuerySource.fromAssembled(evalEntry, {
      artifacts: new Map([[diffPath, Buffer.from(readFileSync(join(runDir, diffPath)))]]),
      moves: new Map(),
      copies: new Map(),
    })
    const assembledCtx = await assembledSource.getContext()
    assert.equal(assembledCtx.evalName, 'fix-bug')
    const assembledDiff = await assembledSource.getTrialDiff({
      trialId: 'fake/fast-skill/fake#1',
    })
    assert.match(assembledDiff.diff ?? '', /fast-skill fixed/)
    assert.ok(run.id.length > 0)
  })
})

// ---------------------------------------------------------------------------
// 2. BlindedPairQuerySource (zero leakage + refusal of raw trialIds/filters)
// ---------------------------------------------------------------------------

describe('BlindedPairQuerySource', () => {
  test('blinds all variant/env/baseline/cell identifiers and rejects raw trialIds & variant filters', async () => {
    const dir = tempDir('q-blind')
    const { evalEntry, runDir } = buildSyntheticRun(dir)
    const inner = LocalEvalQuerySource.fromRunDir(evalEntry, runDir)
    const [baseTrial, varTrial] = evalEntry.trials as [TrialRecord, TrialRecord]
    const blinded = new BlindedPairQuerySource(inner, {
      evalEntry,
      slotA: baseTrial,
      slotB: varTrial,
    })

    const assertNoLeak = (label: string, payload: unknown) => {
      const text = JSON.stringify(payload)
      for (const secret of ['legacy-env', 'fast-skill', 'fake/legacy-env', 'fake/fast-skill']) {
        assert.ok(!text.includes(secret), `${label} leaked "${secret}": ${text}`)
      }
    }

    const ctx = await blinded.getContext()
    assert.equal(ctx.compare, null)
    assert.deepEqual(
      ctx.trials.map((tr) => tr.trialId),
      ['Candidate A', 'Candidate B'],
    )
    assertNoLeak('getContext', ctx)

    const graders = await blinded.listGraderResults({})
    assert.equal(graders.length, 4)
    assertNoLeak('listGraderResults', graders)

    const calls = await blinded.listToolCalls({})
    assert.equal(calls.length, 4)
    assertNoLeak('listToolCalls', calls)

    const diffA = await blinded.getTrialDiff({ trialId: 'A' })
    assert.equal(diffA.trialId, 'Candidate A')
    assertNoLeak('getTrialDiff(A)', diffA)

    const diffB = await blinded.getTrialDiff({ trialId: 'Candidate B' })
    assert.equal(diffB.trialId, 'Candidate B')
    assertNoLeak('getTrialDiff(B)', diffB)

    const transcriptA = await blinded.getTrialTranscript({ trialId: 'A', mode: 'full' })
    assert.equal(transcriptA.trialId, 'Candidate A')
    assertNoLeak('getTrialTranscript(A)', transcriptA)

    const fileA = await blinded.getTrialFile({ trialId: 'A', path: 'src/app.ts' })
    assert.equal(fileA.trialId, 'Candidate A')
    assertNoLeak('getTrialFile(A)', fileA)

    const hits = await blinded.searchTrials({ pattern: 'broken', scope: 'diff' })
    assertNoLeak('searchTrials', hits)

    const agg = await blinded.aggregateTrials({
      groupBy: 'variant',
      metrics: ['count', 'passRate'],
    })
    assert.deepEqual(
      agg.groups.map((g) => g.group),
      ['Candidate A', 'Candidate B'],
    )
    assertNoLeak('aggregateTrials', agg)

    // Raw trial IDs and variant/agent filters are refused
    await assert.rejects(
      () => blinded.getTrialDiff({ trialId: 'fake/legacy-env/fake#1' }),
      /Invalid candidate/,
    )
    await assert.rejects(
      () => blinded.listGraderResults({ variant: 'legacy-env' }),
      /not allowed in blinded pairwise mode/,
    )
    await assert.rejects(
      () => blinded.listGraderResults({ agent: 'fake' }),
      /not allowed in blinded pairwise mode/,
    )
    await assert.rejects(
      () => blinded.searchTrials({ pattern: 'x', scope: 'diff', variant: 'legacy-env' }),
      /not allowed in blinded pairwise mode/,
    )
    await assert.rejects(
      () =>
        blinded.aggregateTrials({
          groupBy: 'outcome',
          metrics: ['count'],
          filters: { variant: 'legacy-env' },
        }),
      /not allowed in blinded pairwise mode/,
    )
  })
})

// ---------------------------------------------------------------------------
// 3. Pairwise reconciliation & trial matching
// ---------------------------------------------------------------------------

describe('pairwise reconciliation and matching', () => {
  test('reconcilePairVerdict handles all 9 (ab, ba) outcomes', () => {
    const j = (pick: 'A' | 'B' | 'tie') => ({ pick, reasoning: '' })
    assert.equal(reconcilePairVerdict(j('B'), j('A')), 'win')
    assert.equal(reconcilePairVerdict(j('A'), j('B')), 'loss')
    assert.equal(reconcilePairVerdict(j('tie'), j('tie')), 'tie')
    assert.equal(reconcilePairVerdict(j('A'), j('A')), 'inconsistent')
    assert.equal(reconcilePairVerdict(j('B'), j('B')), 'inconsistent')
    assert.equal(reconcilePairVerdict(j('A'), j('tie')), 'inconsistent')
    assert.equal(reconcilePairVerdict(j('tie'), j('A')), 'inconsistent')
    assert.equal(reconcilePairVerdict(j('B'), j('tie')), 'inconsistent')
    assert.equal(reconcilePairVerdict(j('tie'), j('B')), 'inconsistent')
  })

  test('matchPairwiseTrials matches by (agent, case, n), includes fail, skips infra_error/skipped', () => {
    const evalEntry: EvalEntry = {
      name: 'e',
      slug: 'e',
      file: 'e.eval.ts',
      minScore: 1,
      compare: { baseline: 'base', variants: ['var'] },
      cells: [
        {
          key: 'a/base/fake',
          harness: 'fake',
          sandbox: 'fake',
          environment: 'base',
          role: 'baseline',
          agent: { id: 'a', harness: 'fake' },
          trials: 4,
          passed: 1,
          failed: 1,
          errored: 1,
          skipped: 1,
          passRate: 0.5,
          meanScore: 0.5,
          passAtK: {},
          passHatK: 0,
        },
        {
          key: 'a/var/fake',
          harness: 'fake',
          sandbox: 'fake',
          environment: 'var',
          role: 'variant',
          agent: { id: 'a', harness: 'fake' },
          trials: 4,
          passed: 2,
          failed: 1,
          errored: 1,
          skipped: 0,
          passRate: 2 / 3,
          meanScore: 2 / 3,
          passAtK: {},
          passHatK: 0,
        },
      ],
      trials: [
        makeTrial({ id: 'b1', cell: 'a/base/fake', n: 1, outcome: 'pass' }),
        makeTrial({ id: 'b2', cell: 'a/base/fake', n: 2, outcome: 'fail' }),
        makeTrial({ id: 'b3', cell: 'a/base/fake', n: 3, outcome: 'infra_error' }),
        makeTrial({ id: 'b4', cell: 'a/base/fake', n: 4, outcome: 'skipped' }),
        makeTrial({ id: 'v1', cell: 'a/var/fake', n: 1, outcome: 'pass' }),
        makeTrial({ id: 'v2', cell: 'a/var/fake', n: 2, outcome: 'pass' }),
        makeTrial({ id: 'v3', cell: 'a/var/fake', n: 3, outcome: 'pass' }),
        makeTrial({ id: 'v4', cell: 'a/var/fake', n: 4, outcome: 'pass' }),
      ],
    } as EvalEntry

    const pairs = matchPairwiseTrials(evalEntry)
    assert.equal(pairs.length, 2)
    assert.deepEqual(
      pairs.map((p) => [p.baselineTrial.id, p.variantTrial.id]),
      [
        ['b1', 'v1'],
        ['b2', 'v2'],
      ],
    )
  })
})

// ---------------------------------------------------------------------------
// 4. Real AI SDK tool-calling loop (freeform, pairwise, and non-gating error)
// ---------------------------------------------------------------------------

describe('question runner with scripted AI SDK v4 LanguageModel', () => {
  test('runFreeformQuestion invokes tools, returns structured answer + citations, and records trace', async () => {
    const dir = tempDir('q-freeform')
    const { evalEntry, runDir } = buildSyntheticRun(dir)
    const source = LocalEvalQuerySource.fromRunDir(evalEntry, runDir)

    const model = scriptedLanguageModel([
      {
        kind: 'tool-call',
        toolName: 'aggregate_trials',
        input: { groupBy: 'variant', metrics: ['passRate'] },
      },
      { kind: 'tool-call', toolName: 'list_grader_results', input: { passed: false } },
      {
        kind: 'json',
        value: {
          answer: 'fast-skill achieved 100% pass rate while legacy-env failed tests-pass.',
          citations: [{ trialId: 'fake/legacy-env/fake#1', file: 'src/app.ts' }],
        },
      },
    ])

    const { answer, trace } = await runFreeformQuestion({
      question: 'Why did legacy-env fail?',
      evalEntry,
      source,
      model: { kind: 'language-model', name: 'test/scripted-v4', model },
    })

    assert.equal(answer.mode, 'freeform')
    assert.equal(answer.error, undefined)
    assert.match(answer.answer, /fast-skill achieved 100%/)
    assert.equal(answer.citations?.length, 1)
    assert.equal(answer.citations?.[0]?.trialId, 'fake/legacy-env/fake#1')
    assert.equal(answer.toolCalls, 2)
    assert.equal(answer.tokens.input, 40 + 40 + 60)
    assert.equal(answer.tokens.output, 15 + 15 + 25)
    assert.equal(answer.tokens.cacheRead, 5 + 5 + 10)
    assert.equal(answer.tokens.reasoning, 3 + 3 + 5)
    assert.equal(trace.passes.length, 1)
    assert.deepEqual(
      trace.passes[0]?.toolCalls.map((c) => c.toolName),
      ['aggregate_trials', 'list_grader_results'],
    )
  })

  test('runPairwiseQuestion runs blinded A/B and B/A passes with tools and reconciles verdict', async () => {
    const dir = tempDir('q-pairwise')
    const { evalEntry, runDir } = buildSyntheticRun(dir)
    const source = LocalEvalQuerySource.fromRunDir(evalEntry, runDir)
    const prompts: unknown[] = []

    const model = scriptedLanguageModel(
      [
        // Pass 1 (A = legacy-env, B = fast-skill): inspects diff of B, picks B
        { kind: 'tool-call', toolName: 'get_trial_diff', input: { candidate: 'B' } },
        {
          kind: 'json',
          value: { pick: 'B', reasoning: 'Candidate B fixed src/app.ts cleanly.' },
        },
        // Pass 2 (A = fast-skill, B = legacy-env): inspects diff of A, picks A
        { kind: 'tool-call', toolName: 'get_trial_diff', input: { candidate: 'A' } },
        {
          kind: 'json',
          value: { pick: 'A', reasoning: 'Candidate A fixed src/app.ts cleanly.' },
        },
      ],
      prompts,
    )

    const { answer, trace } = await runPairwiseQuestion({
      question: 'Which fix is cleaner?',
      evalEntry,
      source,
      model: { kind: 'language-model', name: 'test/scripted-v4', model },
    })

    assert.equal(answer.mode, 'pairwise')
    assert.equal(answer.error, undefined)
    assert.equal(answer.pairs.length, 1)
    assert.equal(answer.pairs[0]?.verdict, 'win')
    assert.equal(answer.pairs[0]?.orders.ab.pick, 'B')
    assert.equal(answer.pairs[0]?.orders.ba.pick, 'A')
    assert.match(answer.pairs[0]?.reasoning ?? '', /fast-skill fixed src\/app\.ts/)
    assert.deepEqual(answer.summary, [
      {
        agentId: 'fake',
        baseline: 'legacy-env',
        variant: 'fast-skill',
        wins: 1,
        losses: 0,
        ties: 0,
        inconsistent: 0,
        total: 1,
      },
    ])
    assert.equal(answer.toolCalls, 2)
    assert.equal(trace.passes.length, 2)

    // Verify neither pass's prompt/tool results ever exposed raw env names
    const allPromptText = JSON.stringify(prompts)
    assert.ok(!allPromptText.includes('legacy-env'), 'legacy-env leaked to pairwise model')
    assert.ok(!allPromptText.includes('fast-skill'), 'fast-skill leaked to pairwise model')
  })

  test('model error is captured on answer.error without throwing', async () => {
    const dir = tempDir('q-err')
    const { evalEntry, runDir } = buildSyntheticRun(dir)
    const source = LocalEvalQuerySource.fromRunDir(evalEntry, runDir)

    const model = scriptedLanguageModel([{ kind: 'error', message: 'upstream 503 unavailable' }])
    const { answer } = await runFreeformQuestion({
      question: 'What happened?',
      evalEntry,
      source,
      model: { kind: 'language-model', name: 'test/scripted-v4', model },
    })

    assert.equal(answer.mode, 'freeform')
    assert.match(answer.error ?? '', /upstream 503 unavailable/)
    assert.equal(answer.answer, '')
  })
})

// ---------------------------------------------------------------------------
// 5. CLI end-to-end: planning, refusals, running, non-gating errors, regrade, studio
// ---------------------------------------------------------------------------

const FAKE_CONFIG_NO_MODEL = `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent({ files: { 'out.txt': 'ok\\n' }, text: 'done' }),
  sandbox: fakeSandbox(),
})
`

describe('questions CLI integration', () => {
  test('--dry-run lists eval-level questions without a model; run exits 2 before trials', async () => {
    const p = await project('q-dry', {
      'reeval.config.ts': FAKE_CONFIG_NO_MODEL,
      'evals/q.eval.ts': `import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'
export default defineEval({
  graders: [hasFile('out.txt', 'ok\\n')],
  questions: ['Why did trials pass?'],
  task: async (c) => {
    await c.send('write out.txt')
  },
})
`,
    })

    const dry = await runCli(p.dir, ['run', '--dry-run'])
    assert.equal(dry.code, 0, dry.stderr)
    assert.match(dry.stdout, /Why did trials pass\?/)

    const run = await runCli(p.dir, ['run'])
    assert.equal(run.code, 2)
    assert.match(run.stderr, /question|explain\.model|judge/i)
  })

  test('typesafe-ai/* evaluation model and pairwise without compare are refused at plan time', async () => {
    const p1 = await project('q-eval-model', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'
export default defineConfig({
  agents: fakeAgent(),
  sandbox: fakeSandbox(),
  explain: { model: 'typesafe-ai/eval-1' },
})
`,
      'evals/q.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  questions: ['Any failure modes?'],
  task: async (c) => {
    await c.send('go')
  },
})
`,
    })

    const badModel = await runCli(p1.dir, ['run'])
    assert.equal(badModel.code, 2)
    assert.match(badModel.stderr, /typesafe-ai/i)

    const p2 = await project('q-no-compare', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'
export default defineConfig({
  agents: fakeAgent(),
  sandbox: fakeSandbox(),
  explain: { model: fakeExplain({ answer: () => ({ answer: 'ok' }) }) },
})
`,
      'evals/q.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  questions: [{ question: 'Which is better?', pairwise: true }],
  task: async (c) => {
    await c.send('go')
  },
})
`,
    })

    const noCompare = await runCli(p2.dir, ['run', '--dry-run'])
    assert.equal(noCompare.code, 2)
    assert.match(noCompare.stderr, /pairwise/i)
  })

  test('question.model needs its key, cascades over explain.model, and rejects malformed keys', async () => {
    const p = await project('q-key', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'
export default defineConfig({
  agents: fakeAgent(),
  sandbox: fakeSandbox(),
  explain: { model: fakeExplain({ answer: () => ({ answer: 'ok' }) }) },
})
`,
      'evals/q.eval.ts': `import { defineEval } from 'reeval'
export default defineEval({
  questions: [{ question: 'Check this', model: 'anthropic/claude-haiku-4-5' }],
  task: async (c) => {
    await c.send('go')
  },
})
`,
    })

    const missing = await runCli(p.dir, ['run'], { env: { ANTHROPIC_API_KEY: '' } })
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /ANTHROPIC_API_KEY/)

    const malformed = await runCli(p.dir, ['run'], {
      env: { ANTHROPIC_API_KEY: 'sk-ant-bad\nkey' },
    })
    assert.equal(malformed.code, 2)
    assert.match(malformed.stderr, /ANTHROPIC_API_KEY/)
  })

  test('suite.compare: false skips pairwise questions with a note while running freeform questions', async () => {
    const p = await project('q-suite-nocompare', {
      'reeval.config.ts': `import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent({ files: { 'out.txt': 'ok\\n' }, text: 'done' }),
  sandbox: fakeSandbox(),
  explain: {
    model: fakeExplain({
      answer: () => ({ answer: 'freeform ran' }),
      vote: () => ({ pick: 'B', reasoning: 'should not run' }),
    }),
  },
  suites: [defineSuite('smoke', { compare: false })],
})
`,
      'evals/q.eval.ts': `import { defineEnvironment, defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'

const base = defineEnvironment('base', {})
const variant = defineEnvironment('variant', {})

export default defineEval({
  compare: { baseline: base, variants: [variant] },
  graders: [hasFile('out.txt', 'ok\\n')],
  questions: [
    'Summarize behavior',
    { question: 'Which variant is cleaner?', pairwise: true },
  ],
  task: async (c) => {
    await c.send('go')
  },
})
`,
    })

    const dry = await runCli(p.dir, ['run', '--suite', 'smoke', '--dry-run'])
    assert.equal(dry.code, 0, dry.stderr)
    assert.match(dry.stdout, /skipped.*compare|pairwise.*skip/i)

    const res = await runCli(p.dir, ['run', '--suite', 'smoke'])
    assert.equal(res.code, 0, res.stderr)
    const { run } = readRun(p.dir)
    const answers = run.evals[0]?.answers ?? []
    assert.equal(answers.length, 1)
    assert.equal(answers[0]?.mode, 'freeform')
    assert.equal(answers[0]?.answer, 'freeform ran')
  })

  test('non-gating question error keeps exit code 0 and records answer.error', async () => {
    const p = await project('q-non-gating', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent({ files: { 'out.txt': 'ok\\n' }, text: 'done' }),
  sandbox: fakeSandbox(),
  explain: {
    model: fakeExplain({
      answer: () => {
        throw new Error('rate limited 429')
      },
    }),
  },
})
`,
      'evals/q.eval.ts': `import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'
export default defineEval({
  graders: [hasFile('out.txt', 'ok\\n')],
  questions: ['Summarize behavior'],
  task: async (c) => {
    await c.send('go')
  },
})
`,
    })

    const res = await runCli(p.dir, ['run'])
    assert.equal(res.code, 0, res.stderr)
    const { run } = readRun(p.dir)
    const answer = run.evals[0]?.answers?.[0]
    assert.ok(answer)
    assert.match(answer.error ?? '', /rate limited 429/)
  })

  test('reeval regrade preserves recorded answers by default and re-runs them with --questions', async () => {
    const p = await project('q-regrade', {
      'reeval.config.ts': `import { allPass, defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  gate: allPass(),
  agents: fakeAgent({ files: { 'out.txt': 'ok\\n' }, text: 'done' }),
  sandbox: fakeSandbox(),
  explain: {
    model: fakeExplain({
      answer: ({ context }) => ({
        answer: \`pass-count=\${context.trials.filter((tr) => tr.outcome === 'pass').length}\`,
      }),
    }),
  },
})
`,
      'evals/q.eval.ts': `import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'
export default defineEval({
  graders: [hasFile('out.txt', 'ok\\n')],
  questions: ['How many passed?'],
  task: async (c) => {
    await c.send('go')
  },
})
`,
    })

    const first = await runCli(p.dir, ['run', '--record'])
    assert.equal(first.code, 0, first.stderr)
    const { run: original } = readRun(p.dir)
    const historyRunDir = join(p.dir, 'evals/.history', original.runId)
    assert.equal(original.evals[0]?.answers?.[0]?.mode, 'freeform')
    assert.equal(original.evals[0]?.answers?.[0]?.answer, 'pass-count=1')

    // Change the grader so regrade flips outcome to fail
    writeFileSync(
      join(p.dir, 'evals/q.eval.ts'),
      `import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'
export default defineEval({
  graders: [hasFile('out.txt', 'different\\n')],
  questions: ['How many passed?'],
  task: async (c) => {
    await c.send('go')
  },
})
`,
    )

    // Default regrade preserves recorded question answers
    const regradeDefault = await runCli(p.dir, ['regrade', '--yes'])
    assert.equal(regradeDefault.code, 0, regradeDefault.stdout + regradeDefault.stderr)
    const showDefault = await runCli(p.dir, ['show', original.runId, '--json'])
    assert.equal(showDefault.code, 0, showDefault.stderr)
    const shownDefault = JSON.parse(showDefault.stdout) as { evals: EvalEntry[] }
    assert.equal(
      shownDefault.evals[0]?.answers?.[0]?.mode === 'freeform'
        ? shownDefault.evals[0].answers[0].answer
        : '',
      'pass-count=1',
      'default regrade preserves original recorded question answer',
    )

    // regrade --questions re-runs questions against the newly regraded trial outcomes
    const regradeQ = await runCli(p.dir, ['regrade', '--questions', '--yes'])
    assert.equal(regradeQ.code, 0, regradeQ.stdout + regradeQ.stderr)
    const show = await runCli(p.dir, ['show', original.runId, '--json'])
    assert.equal(show.code, 0, show.stderr)
    const shown = JSON.parse(show.stdout) as { evals: EvalEntry[] }
    const latestAnswer = shown.evals[0]?.answers?.[0]
    assert.ok(latestAnswer && latestAnswer.mode === 'freeform')
    assert.equal(latestAnswer.answer, 'pass-count=0')
    assert.ok(latestAnswer.trace?.path)
    const tracePath = join(historyRunDir, latestAnswer.trace.path)
    assert.ok(existsSync(tracePath), `expected trace at ${tracePath}`)
    const trace = JSON.parse(readFileSync(tracePath, 'utf8')) as QuestionTrace
    assert.equal(trace.question, 'How many passed?')
  })

  test('studio POST /api/v1/runs/:runId/evals/:evalId/ask answers freeform and pairwise questions', async () => {
    const p = await project('q-studio', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent({ files: { 'out.txt': 'ok\\n' }, text: 'done' }),
  sandbox: fakeSandbox(),
})
`,
      'evals/q.eval.ts': `import { defineEnvironment, defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'

const base = defineEnvironment('base', {})
const variant = defineEnvironment('variant', {})

export default defineEval({
  compare: { baseline: base, variants: [variant] },
  graders: [hasFile('out.txt', 'ok\\n')],
  task: async (c) => {
    await c.send('go')
  },
})
`,
    })

    const runRes = await runCli(p.dir, ['run'])
    assert.equal(runRes.code, 0, runRes.stderr)
    const { run } = readRun(p.dir)
    const evalId = encodeURIComponent(run.evals[0]!.key)

    const fakeModel = {
      kind: 'fake-explain' as const,
      answer: () => ({ answer: 'Studio freeform answer' }),
      vote: () => ({ pick: 'B' as const, reasoning: 'Candidate B wins' }),
    }

    const app = createStudioApi({
      source: { root: p.dir, historyDir: join(p.dir, '.reeval/runs'), scratch: true },
      reeval: '0.31.0',
      project: 'test',
      origin: 'https://reeval.ai',
      pairingToken: 'tok',
      hosts: [],
      focus: null,
      defaultModel: fakeModel,
    })

    // Pair in Bearer token
    const pairRes = await app.request('http://127.0.0.1/api/v1/pair', {
      method: 'POST',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'tok' }),
    })
    assert.equal(pairRes.status, 200)
    const { session } = (await pairRes.json()) as { session: string }
    const authHeaders = {
      host: '127.0.0.1',
      authorization: `Bearer ${session}`,
      'content-type': 'application/json',
    }

    // Freeform ask
    const freeformRes = await app.request(
      `http://127.0.0.1/api/v1/runs/${run.runId}/evals/${evalId}/ask`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ question: 'Why did base pass?' }),
      },
    )
    assert.equal(freeformRes.status, 200, await freeformRes.clone().text())
    const freeformBody = (await freeformRes.json()) as { answer: { mode: string; answer: string } }
    assert.equal(freeformBody.answer.mode, 'freeform')
    assert.equal(freeformBody.answer.answer, 'Studio freeform answer')

    // Pairwise ask
    const pairwiseRes = await app.request(
      `http://127.0.0.1/api/v1/runs/${run.runId}/evals/${evalId}/ask`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ question: 'Which is better?', pairwise: true }),
      },
    )
    assert.equal(pairwiseRes.status, 200, await pairwiseRes.clone().text())
    const pairwiseBody = (await pairwiseRes.json()) as {
      answer: { mode: string; pairs: Array<{ verdict: string }> }
    }
    assert.equal(pairwiseBody.answer.mode, 'pairwise')
    assert.equal(pairwiseBody.answer.pairs.length, 4)

    // Unknown eval -> 404
    const notFound = await app.request(
      `http://127.0.0.1/api/v1/runs/${run.runId}/evals/no-such-eval/ask`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ question: 'Hello?' }),
      },
    )
    assert.equal(notFound.status, 404)
  })
})

describe('review regression checks', () => {
  test('BlindedPairQuerySource uses neutral [redacted-env], scrubs tool names and variants, and blocks search oracles', async () => {
    const dir = tempDir()
    const runDir = join(dir, 'run-blind-reg')
    mkdirSync(runDir, { recursive: true })

    const writeRel = (rel: string, data: string | Buffer) => {
      const full = join(runDir, rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, data)
    }

    const tarA = gzipSync(
      writeTar([
        {
          type: 'file',
          path: 'src/retry.ts',
          mode: 0o644,
          mtime: 0,
          data: Buffer.from('const repo = "ok"\nconst token = 42\n'),
        },
      ]),
    )
    const tarB = gzipSync(
      writeTar([
        {
          type: 'file',
          path: 'src/retry.ts',
          mode: 0o644,
          mtime: 0,
          data: Buffer.from('const skillVariant = "enhanced"\nconst token = 42\n'),
        },
      ]),
    )
    writeRel('eval/a/workspace.tar.gz', tarA)
    writeRel(
      'eval/a/workspace.json',
      JSON.stringify({ schemaVersion: 1, files: [{ path: 'src/retry.ts', bytes: 35 }] }),
    )
    writeRel('eval/b/workspace.tar.gz', tarB)
    writeRel(
      'eval/b/workspace.json',
      JSON.stringify({ schemaVersion: 1, files: [{ path: 'src/retry.ts', bytes: 49 }] }),
    )
    writeRel(
      'eval/a/diff.patch',
      'diff --git a/src/retry.ts b/src/retry.ts\n+const repo = "ok"\n+const sharedMarker = 1\n',
    )
    writeRel(
      'eval/b/diff.patch',
      'diff --git a/src/retry.ts b/src/retry.ts\n+const skillVariant = "enhanced"\n+const sharedMarker = 2\n',
    )
    writeRel(
      'eval/a/trajectory.jsonl',
      `${JSON.stringify({
        type: 'tool',
        turn: 0,
        step: 1,
        tool: 'mcp__repo__lookup',
        input: { env: 'repo' },
        output: 'found in repo',
        ok: true,
        durationMs: 12,
      })}\n`,
    )
    writeRel(
      'eval/b/trajectory.jsonl',
      `${JSON.stringify({
        type: 'tool',
        turn: 0,
        step: 1,
        tool: 'mcp__skillVariant__lookup',
        input: { env: 'with-skill' },
        output: 'found in with-skill and skillVariant',
        ok: true,
        durationMs: 15,
      })}\n`,
    )

    const trialA = makeTrial({
      id: 'fake/repo#1',
      cell: 'fake/repo/fake',
      n: 1,
      environment: 'repo',
      durationMs: 1000,
      turns: [
        {
          turn: 0,
          prompt: 'Fix the retry bug in this repo',
          text: 'Done in repo',
          durationMs: 1000,
          status: 'completed',
        },
      ],
      finalState: {
        changedFiles: [{ path: 'src/retry.ts', status: 'M' }],
        files: {
          diff: { path: 'eval/a/diff.patch', sha256: 'a', bytes: 1 },
          trajectory: { path: 'eval/a/trajectory.jsonl', sha256: 'a', bytes: 1 },
          workspace: { path: 'eval/a/workspace.tar.gz', sha256: 'a', bytes: tarA.length },
          workspaceManifest: { path: 'eval/a/workspace.json', sha256: 'a', bytes: 1 },
        },
      },
    })
    const trialB = makeTrial({
      id: 'fake/with-skill#1',
      cell: 'fake/with-skill/fake',
      n: 1,
      environment: 'with-skill',
      durationMs: 2000,
      turns: [
        {
          turn: 0,
          prompt: 'Fix the retry bug in this repo',
          text: 'Done with skillVariant',
          durationMs: 2000,
          status: 'completed',
        },
      ],
      finalState: {
        changedFiles: [{ path: 'src/retry.ts', status: 'M' }],
        files: {
          diff: { path: 'eval/b/diff.patch', sha256: 'b', bytes: 1 },
          trajectory: { path: 'eval/b/trajectory.jsonl', sha256: 'b', bytes: 1 },
          workspace: { path: 'eval/b/workspace.tar.gz', sha256: 'b', bytes: tarB.length },
          workspaceManifest: { path: 'eval/b/workspace.json', sha256: 'b', bytes: 1 },
        },
      },
    })

    const evalEntry = {
      id: 'retry-eval',
      key: 'retry-eval',
      slug: 'retry-eval',
      name: 'Fix repo retry',
      file: 'retry.eval.ts',
      compare: { baseline: 'repo', variants: ['with-skill'] },
      cells: [
        {
          key: 'fake/repo/fake',
          harness: 'fake',
          agent: { id: 'fake', harness: 'fake' },
          environment: 'repo',
          variant: 'repo',
          role: 'baseline',
          pass: 1,
          fail: 0,
        },
        {
          key: 'fake/with-skill/fake',
          harness: 'fake',
          agent: { id: 'fake', harness: 'fake' },
          environment: 'with-skill',
          variant: 'skillVariant',
          role: 'variant',
          pass: 1,
          fail: 0,
        },
      ],
      trials: [trialA, trialB],
    } as unknown as EvalEntry

    const inner = LocalEvalQuerySource.fromRunDir(evalEntry, runDir)
    const ab = new BlindedPairQuerySource(inner, { evalEntry, slotA: trialA, slotB: trialB })
    const ba = new BlindedPairQuerySource(inner, { evalEntry, slotA: trialB, slotB: trialA })

    // 1. Env name "repo" is redacted neutrally to "[redacted-env]" in BOTH A/B and B/A (never "Candidate A"/"Candidate B").
    const forwardCtx = await ab.getContext()
    const swappedCtx = await ba.getContext()
    assert.equal(forwardCtx.taskPrompts[0], 'Fix the retry bug in this [redacted-env]')
    assert.equal(swappedCtx.taskPrompts[0], 'Fix the retry bug in this [redacted-env]')
    assert.equal(forwardCtx.evalName, 'Fix [redacted-env] retry')
    assert.equal(swappedCtx.evalName, 'Fix [redacted-env] retry')

    // 2. Distinct cell.variant ("skillVariant") is scrubbed alongside cell.environment ("with-skill").
    const diffB = await ab.getTrialDiff({ trialId: 'B' })
    assert.ok(
      diffB.diff && !diffB.diff.includes('skillVariant') && !diffB.diff.includes('with-skill'),
    )
    assert.ok(diffB.diff.includes('[redacted-env]'))

    // 3. Variant-prefixed toolName is scrubbed in listToolCalls and getTrialTranscript (outline + entries).
    const calls = await ab.listToolCalls({})
    assert.equal(calls.length, 2)
    for (const c of calls) {
      assert.ok(!c.toolName.includes('repo') && !c.toolName.includes('skillVariant'))
      assert.equal(c.toolName, 'mcp__[redacted-env]__lookup')
    }
    // Filtering by unscrubbed toolName does not act as an oracle.
    assert.deepEqual(await ab.listToolCalls({ toolName: 'mcp__skillVariant__lookup' }), [])

    const outlineB = await ab.getTrialTranscript({ trialId: 'B', mode: 'outline' })
    assert.deepEqual(outlineB.outline?.[0]?.toolCalls, ['mcp__[redacted-env]__lookup'])
    const fullB = await ab.getTrialTranscript({ trialId: 'B', mode: 'full' })
    assert.equal(fullB.entries?.[0]?.toolName, 'mcp__[redacted-env]__lookup')

    // 4. searchTrials cannot be used as an oracle to probe env/variant names.
    for (const scope of ['diff', 'files', 'transcript'] as const) {
      assert.deepEqual(await ab.searchTrials({ pattern: 'skillVariant', scope }), [])
      assert.deepEqual(await ab.searchTrials({ pattern: 'repo', scope }), [])
    }
    // Non-redacted tokens still match normally on both candidates.
    const diffHits = await ab.searchTrials({ pattern: 'sharedMarker', scope: 'diff' })
    assert.equal(diffHits.length, 2)
    assert.deepEqual(
      diffHits.map((m) => m.trialId),
      ['Candidate A', 'Candidate B'],
    )

    // 5. aggregateTrials groupBy: 'grader' respects filters.outcome and non-score fields.
    const agg = await ab.aggregateTrials({
      groupBy: 'grader',
      metrics: ['mean', 'p95'],
      field: 'durationMs',
      filters: { outcome: 'fail' },
    })
    assert.deepEqual(agg.groups, [])
    const aggPass = await ab.aggregateTrials({
      groupBy: 'grader',
      metrics: ['mean', 'p95'],
      field: 'durationMs',
      filters: { outcome: 'pass' },
    })
    assert.equal(aggPass.groups[0]?.mean, 1500)
    assert.equal(aggPass.groups[0]?.p95, 1950)
  })

  test('LocalEvalQuerySource handles missing workspace.tar.gz without throwing ENOENT', async () => {
    const dir = tempDir()
    const runDir = join(dir, 'run-missing-tar')
    mkdirSync(runDir, { recursive: true })

    const writeRel = (rel: string, data: string | Buffer) => {
      const full = join(runDir, rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, data)
    }

    const tarGood = gzipSync(
      writeTar([
        {
          type: 'file',
          path: 'src/ok.ts',
          mode: 0o644,
          mtime: 0,
          data: Buffer.from('export const needle = 1\n'),
        },
      ]),
    )
    writeRel('eval/good/workspace.tar.gz', tarGood)
    writeRel(
      'eval/good/workspace.json',
      JSON.stringify({ schemaVersion: 1, files: [{ path: 'src/ok.ts', bytes: 24 }] }),
    )
    // Only write manifest for trial "missing"; intentionally omit workspace.tar.gz on disk.
    writeRel(
      'eval/missing/workspace.json',
      JSON.stringify({ schemaVersion: 1, files: [{ path: 'src/ok.ts', bytes: 24 }] }),
    )

    const tMissing = makeTrial({
      id: 'fake/base#1',
      cell: 'fake/base/fake',
      n: 1,
      finalState: {
        changedFiles: [{ path: 'src/ok.ts', status: 'M' }],
        files: {
          workspace: { path: 'eval/missing/workspace.tar.gz', sha256: 'm', bytes: 100 },
          workspaceManifest: { path: 'eval/missing/workspace.json', sha256: 'm', bytes: 60 },
        },
      },
    })
    const tGood = makeTrial({
      id: 'fake/base#2',
      cell: 'fake/base/fake',
      n: 2,
      finalState: {
        changedFiles: [{ path: 'src/ok.ts', status: 'M' }],
        files: {
          workspace: { path: 'eval/good/workspace.tar.gz', sha256: 'g', bytes: tarGood.length },
          workspaceManifest: { path: 'eval/good/workspace.json', sha256: 'g', bytes: 60 },
        },
      },
    })
    const evalEntry = {
      id: 'enoent-eval',
      key: 'enoent-eval',
      slug: 'enoent-eval',
      name: 'ENOENT eval',
      file: 'e.eval.ts',
      cells: [
        {
          key: 'fake/base/fake',
          harness: 'fake',
          agent: { id: 'fake', harness: 'fake' },
          environment: 'base',
          role: 'standalone',
          pass: 2,
          fail: 0,
        },
      ],
      trials: [tMissing, tGood],
    } as unknown as EvalEntry

    const source = LocalEvalQuerySource.fromRunDir(evalEntry, runDir)
    const missingRes = await source.getTrialFile({ trialId: 'fake/base#1', path: 'src/ok.ts' })
    assert.equal(missingRes.found, false)
    assert.equal(missingRes.content, null)

    const hits = await source.searchTrials({ pattern: 'needle', scope: 'files' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.trialId, 'fake/base#2')
    assert.equal(hits[0]?.location, 'src/ok.ts:1')
  })

  test('list_tool_calls paginates cleanly past limit 200 in both direct and blinded modes, and transcript search finds late/file-edit entries', async () => {
    const dir = tempDir()
    const runDir = join(dir, 'run-paging')
    mkdirSync(runDir, { recursive: true })
    const longOutput = `${'x'.repeat(300)}LATE_TOKEN_HERE`
    const lines: string[] = []
    for (let i = 1; i <= 205; i++) {
      lines.push(
        JSON.stringify({
          type: 'tool',
          turn: 0,
          step: i,
          tool: 'b',
          input: i,
          output: i === 1 ? longOutput : 'ok',
          ok: true,
          durationMs: 5,
        }),
      )
    }
    lines.push(
      JSON.stringify({
        type: 'file-edit',
        turn: 0,
        step: 206,
        kind: 'modify',
        path: 'src/edited-target.ts',
        durationMs: 3,
      }),
    )
    const trajRel = 'eval/a/trajectory.jsonl'
    mkdirSync(join(runDir, 'eval/a'), { recursive: true })
    writeFileSync(join(runDir, trajRel), `${lines.join('\n')}\n`)

    const tA = makeTrial({
      id: 'fake/base#1',
      cell: 'fake/base/fake',
      n: 1,
      finalState: {
        changedFiles: [],
        files: { trajectory: { path: trajRel, sha256: 'a', bytes: 1 } },
      },
    })
    const tB = makeTrial({
      id: 'fake/var#1',
      cell: 'fake/var/fake',
      n: 1,
      environment: 'var',
      finalState: { changedFiles: [], files: {} },
    })
    const evalEntry = {
      id: 'paging-eval',
      key: 'paging-eval',
      slug: 'paging-eval',
      name: 'Paging',
      file: 'p.eval.ts',
      compare: { baseline: 'base', variants: ['var'] },
      cells: [
        {
          key: 'fake/base/fake',
          harness: 'fake',
          agent: { id: 'fake', harness: 'fake' },
          environment: 'base',
          role: 'baseline',
          pass: 1,
          fail: 0,
        },
        {
          key: 'fake/var/fake',
          harness: 'fake',
          agent: { id: 'fake', harness: 'fake' },
          environment: 'var',
          role: 'variant',
          pass: 1,
          fail: 0,
        },
      ],
      trials: [tA, tB],
    } as unknown as EvalEntry

    const source = LocalEvalQuerySource.fromRunDir(evalEntry, runDir)
    const directTools = createQuestionTools({ source })
    const p1 = (await directTools.list_tool_calls.execute!(
      { trialId: 'fake/base#1', offset: 0, limit: 200 },
      { toolCallId: '1', messages: [] },
    )) as { items: unknown[]; truncated: boolean; nextOffset: number | null }
    assert.equal(p1.items.length, 200)
    assert.equal(p1.truncated, true)
    assert.equal(p1.nextOffset, 200)
    const p2 = (await directTools.list_tool_calls.execute!(
      { trialId: 'fake/base#1', offset: 200, limit: 200 },
      { toolCallId: '2', messages: [] },
    )) as { items: unknown[]; truncated: boolean; nextOffset: number | null }
    assert.equal(p2.items.length, 6) // 205 bash + 1 file-edit
    assert.equal(p2.truncated, false)
    assert.equal(p2.nextOffset, null)

    const blind = new BlindedPairQuerySource(source, { evalEntry, slotA: tA, slotB: tB })
    const blindTools = createQuestionTools({ source: blind, blinded: true })
    const bp1 = (await blindTools.list_tool_calls.execute!(
      { candidate: 'A', offset: 0, limit: 200 },
      { toolCallId: '3', messages: [] },
    )) as { items: unknown[]; truncated: boolean; nextOffset: number | null }
    assert.equal(bp1.items.length, 200)
    assert.equal(bp1.truncated, true)
    assert.equal(bp1.nextOffset, 200)
    const bp2 = (await blindTools.list_tool_calls.execute!(
      { candidate: 'A', offset: 200, limit: 200 },
      { toolCallId: '4', messages: [] },
    )) as { items: unknown[]; truncated: boolean; nextOffset: number | null }
    assert.equal(bp2.items.length, 6)
    assert.equal(bp2.truncated, false)

    // Transcript search finds tokens past char 200 and file-edit entries.
    const lateHits = await source.searchTrials({ pattern: 'LATE_TOKEN_HERE', scope: 'transcript' })
    assert.equal(lateHits.length, 1)
    assert.ok(lateHits[0]?.snippet.includes('LATE_TOKEN_HERE'))
    const editHits = await source.searchTrials({
      pattern: 'edited-target\\.ts',
      scope: 'transcript',
    })
    assert.equal(editHits.length, 1)
  })

  test('reeval regrade --questions refuses to write trace or regrade record when trace contains a secret pattern', async () => {
    // Build a GitHub PAT pattern dynamically so the test file itself stays clean.
    const fakeSecret = `${'ghp'}_${'aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2'}`
    const p = await project('q-regrade-scan', {
      'reeval.config.ts': `import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  agents: fakeAgent({ files: { 'out.txt': 'ok\\n' }, text: 'done' }),
  sandbox: fakeSandbox(),
  explain: {
    model: fakeExplain({
      answer: () => ({
        answer: 'Clean summary without secret',
        ...(process.env.INJECT_TRACE_SECRET
          ? { citations: [{ trialId: 't1', file: process.env.INJECT_TRACE_SECRET }] }
          : {}),
      }),
    }),
  },
})
`,
      'evals/scan.eval.ts': `import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'

export default defineEval({
  graders: [hasFile('out.txt', 'ok\\n')],
  questions: ['What happened?'],
  task: async (c) => {
    await c.send('go')
  },
})
`,
    })

    const runRes = await runCli(p.dir, ['run', '--record'])
    assert.equal(runRes.code, 0, runRes.stderr)
    const { run } = readRun(p.dir)

    const regradeDir = join(p.dir, 'evals/.history', run.runId, 'regrades')
    rmSync(regradeDir, { recursive: true, force: true })

    const regradeRes = await runCli(p.dir, ['regrade', '--questions', '--yes'], {
      env: { INJECT_TRACE_SECRET: fakeSecret },
    })
    assert.equal(
      regradeRes.code,
      1,
      `expected refusal exit 1:\n${regradeRes.stdout}${regradeRes.stderr}`,
    )
    assert.match(regradeRes.stdout + regradeRes.stderr, /looks like it contains a secret/)
    assert.match(regradeRes.stdout + regradeRes.stderr, /questions\/1\.json/)
    assert.equal(
      existsSync(regradeDir),
      false,
      'neither trace file nor regrade record should be written',
    )
  })
})
