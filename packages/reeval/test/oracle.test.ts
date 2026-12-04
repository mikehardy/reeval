import assert from 'node:assert/strict'
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { BASE_IMAGE, baseImageFor, baseImageKey } from '@reeval/sandbox-docker'
import { defineGrader } from '../src/grade/define.ts'
import { openHistoryDb } from '../src/history/db.ts'
import { applyRegrades } from '../src/history/regrades.ts'
import type { RegradeRecord } from '../src/history/types.ts'
import { pickBaseline } from '../src/history/views.ts'
import { checkOraclePath, defineOracle, oracleDef } from '../src/oracle/define.ts'
import { imageStages, imageTargets } from '../src/sandbox/images.ts'
import { targetHarness } from '../src/sandbox/prepare.ts'
import { imageRecipeKey } from '../src/sandbox/recipe.ts'
import { runHeader } from '../src/view/header.ts'
import { readableInvocation } from '../src/view/live.ts'
import { fakeConfig, project, readRun, runCli } from './helpers.ts'

const latestRecord = (dir: string) => readRun(dir).run

describe('defineOracle validation', () => {
  test('refuses invalid names, non-object/callback spec, missing onTurn, unknown keys, and bad expect', () => {
    assert.throws(() => defineOracle('', { onTurn: () => 'ok' }), /defineOracle name must be/)
    assert.throws(
      () => defineOracle('bad name', { onTurn: () => 'ok' }),
      /defineOracle name must be/,
    )
    assert.throws(
      () => defineOracle('bad:name', { onTurn: () => 'ok' }),
      /defineOracle name must be/,
    )

    assert.throws(
      // @ts-expect-error callback overload was removed
      () => defineOracle('cb', () => ({ onTurn: () => 'ok' })),
      /spec must be an object/i,
    )
    assert.throws(
      // @ts-expect-error onTurn is required
      () => defineOracle('empty-spec', {}),
      /onTurn in defineOracle\("empty-spec"\) must be a function/i,
    )
    assert.throws(
      // @ts-expect-error files root key was removed
      () => defineOracle('has-files', { files: {}, onTurn: () => 'ok' }),
      /Unknown key "files"/,
    )
    assert.throws(
      // @ts-expect-error solve key was removed
      () => defineOracle('has-solve', { solve: () => 'ok' }),
      /Unknown key "solve"/,
    )
    assert.throws(
      // @ts-expect-error respond key was removed
      () => defineOracle('has-respond', { respond: () => 'ok' }),
      /Unknown key "respond"/,
    )
    assert.throws(
      // @ts-expect-error reply key was removed
      () => defineOracle('has-reply', { onTurn: () => 'ok', reply: 'hi' }),
      /Unknown key "reply"/,
    )
    assert.throws(
      // @ts-expect-error unknown key
      () => defineOracle('extra', { onTurn: () => 'ok', bogus: true }),
      /Unknown key "bogus"/,
    )
    assert.throws(
      // @ts-expect-error invalid expect
      () => defineOracle('bad-expect', { onTurn: () => 'ok', expect: 'fail' }),
      /expect in defineOracle\("bad-expect"\)/,
    )
    assert.throws(
      () => defineOracle('empty-fail', { onTurn: () => 'ok', expect: { fail: [] } }),
      /non-empty list/,
    )

    const g = defineGrader('unit', { grade: () => true })
    const canary = defineOracle('noop', {
      expect: { fail: [g] },
      onTurn: () => 'Nothing to change.',
    })
    assert.equal(canary.name, 'noop')
    assert.deepEqual(canary.expect, { fail: ['unit'] })

    const refA = defineOracle('ref', { onTurn: () => 'ok' })
    const refB = defineOracle('ref', { onTurn: () => 'ok', timeout: '30s' })
    assert.notEqual(oracleDef(refA)?.digest, oracleDef(refB)?.digest)
  })
})

describe('reeval run --oracle', () => {
  test('c.writeFile with c.file, canary verification, and skipping evals without oracle', async () => {
    const p = await project('oracle-static', {
      'reeval.config.ts': fakeConfig(),
      'fixtures/good.txt': 'answer=42\n',
      'evals/with-oracles.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const checksAnswer = defineGrader('checks-answer', {
          files: ['out.txt'],
          async grade(c) {
            const text = await c.readFile('out.txt')
            return text?.trim() === 'answer=42'
          },
        })

        const checksReply = defineGrader('checks-reply', {
          grade(c) {
            return (c.turns.at(-1)?.text ?? '').includes('all set')
          },
        })

        export default defineEval({
          graders: [checksAnswer, checksReply],
          oracles: [
            defineOracle('reference', {
              async onTurn(c) {
                await c.writeFile('out.txt', c.file('../fixtures/good.txt'))
                return 'all set'
              },
            }),
            defineOracle('empty', {
              expect: { fail: [checksAnswer] },
              onTurn: () => 'did nothing',
            }),
            defineOracle('wrong-file', {
              expect: { fail: [checksAnswer] },
              async onTurn(c) {
                await c.writeFile('out.txt', 'answer=0\\n')
                return 'all set'
              },
            }),
          ],
          task: async (c) => {
            await c.send('Write out.txt with answer=42')
          },
        })
      `,
      'evals/empty-string-reply.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [
            defineGrader('empty-reply', {
              grade: (c) => c.turns[0]?.text === '',
            }),
          ],
          oracles: [defineOracle('silent', { onTurn: () => '' })],
          task: async (c) => { await c.send('go') },
        })
      `,
      'evals/no-oracle.eval.ts': `
        import { defineEval, defineGrader } from 'reeval'
        export default defineEval({
          graders: [defineGrader('ok', { grade: () => true })],
          task: async (c) => { await c.send('hello') },
        })
      `,
    })

    // Ordinary `reeval run` never runs oracles.
    const normal = await runCli(p.dir, ['run'])
    assert.equal(normal.code, 1, `fake agent fails normal run:\n${normal.stdout}\n${normal.stderr}`)
    const normalRec = latestRecord(p.dir)
    assert.equal(normalRec.oracle, undefined)
    assert.equal(
      normalRec.evals.flatMap((e) => e.cells).every((c) => !c.oracle),
      true,
    )

    // `--oracle` verifies all four oracles and skips the eval without an oracle.
    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 0, `expected exit 0:\n${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /oracle:reference/)
    assert.match(res.stdout, /oracle:empty/)
    assert.match(res.stdout, /failed as expected, caught by checks-answer/)
    assert.match(res.stdout, /no oracle/)
    assert.match(res.stdout, /Oracles: 4 of 4 as expected/)

    const rec = latestRecord(p.dir)
    assert.equal(rec.oracle, true)
    assert.equal(rec.invocation?.oracle, true)

    const withOracles = rec.evals.find((e) => e.id === 'with-oracles')
    assert.ok(withOracles)
    assert.equal(withOracles.outcome, 'pass')
    assert.equal(withOracles.cells.length, 3)

    const refCell = withOracles.cells.find((c) => c.oracle?.name === 'reference')
    assert.ok(refCell)
    assert.equal(refCell.agent.harness, 'oracle')
    assert.equal(refCell.outcome, 'pass')
    assert.equal(refCell.oracle?.expect, 'pass')

    const refTrial = withOracles.trials.find((t) => t.cell === refCell.key)
    assert.equal(refTrial?.oracleCheck?.passed, true)
    assert.equal(refTrial?.oracleCheck?.expect, 'pass')

    const emptyCell = withOracles.cells.find((c) => c.oracle?.name === 'empty')
    assert.ok(emptyCell)
    assert.equal(emptyCell.outcome, 'pass')
    const emptyTrial = withOracles.trials.find((t) => t.cell === emptyCell.key)
    assert.equal(emptyTrial?.outcome, 'pass')
    assert.equal(emptyTrial?.oracleCheck?.passed, true)
    assert.deepEqual(emptyTrial?.oracleCheck?.caughtBy, ['checks-answer'])

    const silentEval = rec.evals.find((e) => e.id === 'empty-string-reply')
    assert.equal(silentEval?.outcome, 'pass')

    const noOracle = rec.evals.find((e) => e.id === 'no-oracle')
    assert.ok(noOracle)
    assert.equal(noOracle.outcome, 'skipped')
  })

  test('canary fails when trial passes or when a different grader catches it, even with gate: false', async () => {
    const p = await project('oracle-canary-fail', {
      'reeval.config.ts': fakeConfig(),
      'evals/uncaught.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const checksA = defineGrader('checks-a', {
          files: ['a.txt'],
          async grade(c) {
            return (await c.readFile('a.txt')) === 'ok'
          },
        })
        const checksB = defineGrader('checks-b', {
          files: ['b.txt'],
          async grade(c) {
            return (await c.readFile('b.txt')) === 'ok'
          },
        })

        export default defineEval({
          gate: false,
          graders: [checksA, checksB],
          oracles: [
            defineOracle('slipped-through', {
              expect: { fail: [checksA] },
              async onTurn(c) {
                await c.writeFiles({ 'a.txt': 'ok', 'b.txt': 'ok' })
                return 'wrote both'
              },
            }),
            defineOracle('wrong-grader', {
              expect: { fail: [checksA] },
              async onTurn(c) {
                await c.writeFile('a.txt', 'ok')
                return 'wrote only a'
              },
            }),
          ],
          task: async (c) => { await c.send('do it') },
        })
      `,
    })

    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 1, `expected exit 1:\n${res.stdout}\n${res.stderr}`)

    const rec = latestRecord(p.dir)
    const ev = rec.evals[0]!
    assert.equal(ev.outcome, 'fail')
    assert.equal(ev.gated, true)

    const slippedCell = ev.cells.find((c) => c.oracle?.name === 'slipped-through')!
    assert.equal(slippedCell.outcome, 'fail')
    const slippedTrial = ev.trials.find((t) => t.cell === slippedCell.key)!
    assert.equal(slippedTrial.oracleCheck?.passed, false)
    assert.match(slippedTrial.error?.message ?? '', /passed.*expected checks-a to catch it/i)

    const wrongCell = ev.cells.find((c) => c.oracle?.name === 'wrong-grader')!
    assert.equal(wrongCell.outcome, 'fail')
    const wrongTrial = ev.trials.find((t) => t.cell === wrongCell.key)!
    assert.equal(wrongTrial.oracleCheck?.passed, false)
    assert.deepEqual(wrongTrial.oracleCheck?.missedBy, ['checks-a'])
    assert.match(wrongTrial.error?.message ?? '', /checks-a passed/i)
  })

  test('multi-turn onTurn with c.writeFiles, cases, non-string return refusal, path refusal, and timeout', async () => {
    const p = await project('oracle-scripted', {
      'reeval.config.ts': fakeConfig(),
      'evals/multi-turn.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const checksFinal = defineGrader('checks-final', {
          files: ['result.txt'],
          async grade(c) {
            const text = await c.readFile('result.txt')
            return text === 'seed:turn1:turn2:alpha'
          },
        })

        export default defineEval({
          cases: [{ key: 'alpha', suffix: 'alpha' }],
          graders: [checksFinal],
          oracles: [
            defineOracle<{ suffix: string }>('multi-ref', {
              async onTurn(c) {
                if (c.turn === 1) {
                  await c.writeFiles({ 'seed.txt': 'seed', 'extra.txt': 'ok' })
                  const seed = await c.readFile('seed.txt')
                  await c.writeFile('seed.txt', 'modified-on-turn-1')
                  await c.writeFile('step.txt', \`\${seed}:turn1\`)
                  return \`step 1 (\${c.prompt})\`
                }
                const after = await c.readFile('seed.txt')
                if (after !== 'modified-on-turn-1') throw new Error(\`unexpected seed.txt: \${after}\`)
                const prev = await c.readFile('step.txt')
                const r = await c.exec('printf "%s" "turn2"')
                await c.writeFile('result.txt', \`\${prev}:\${r.stdout}:\${c.case.suffix}\`)
                return 'step 2 done'
              },
            }),
            defineOracle('non-string', {
              onTurn: (() => undefined) as unknown as () => string,
            }),
            defineOracle('bad-path', {
              async onTurn(c) {
                await c.writeFile('../escape.txt', 'nope')
                return 'escaped'
              },
            }),
            defineOracle('slow-oracle', {
              timeout: '100ms',
              async onTurn() {
                await new Promise((r) => setTimeout(r, 2000))
                return 'late'
              },
            }),
          ],
          task: async (c) => {
            await c.send('First turn')
            await c.send('Second turn')
          },
        })
      `,
    })

    // Run multi-ref only -> passes!
    const ok = await runCli(p.dir, ['run', '--oracle', 'multi-ref'])
    assert.equal(ok.code, 0, `expected exit 0:\n${ok.stdout}\n${ok.stderr}`)
    const okRec = latestRecord(p.dir)
    assert.deepEqual(okRec.invocation?.oracle, ['multi-ref'])
    assert.equal(okRec.evals[0]?.outcome, 'pass')
    assert.deepEqual(
      okRec.evals[0]?.trials[0]?.turns.map((t) => t.text),
      ['step 1 (First turn)', 'step 2 done'],
    )

    // Non-string return from untyped JS fails cleanly (non-infra error).
    const nonStr = await runCli(p.dir, ['run', '--oracle', 'non-string'])
    assert.equal(nonStr.code, 1, `expected exit 1:\n${nonStr.stdout}\n${nonStr.stderr}`)
    const nonStrTrial = latestRecord(p.dir).evals[0]!.trials[0]!
    assert.equal(nonStrTrial.outcome, 'fail')
    assert.notEqual(nonStrTrial.error?.kind, 'infra')
    assert.match(nonStrTrial.error?.message ?? '', /onTurn must return a string/i)

    // Escaping path in c.writeFile fails cleanly (non-infra error).
    const badPath = await runCli(p.dir, ['run', '--oracle', 'bad-path'])
    assert.equal(badPath.code, 1, `expected exit 1:\n${badPath.stdout}\n${badPath.stderr}`)
    const badPathTrial = latestRecord(p.dir).evals[0]!.trials[0]!
    assert.equal(badPathTrial.outcome, 'fail')
    assert.notEqual(badPathTrial.error?.kind, 'infra')
    assert.match(badPathTrial.error?.message ?? '', /relative to the workspace/i)

    // Timed-out oracle fails with timeout kind (not infra_error).
    const slow = await runCli(p.dir, ['run', '--oracle', 'slow-oracle'])
    assert.equal(slow.code, 1, `expected exit 1:\n${slow.stdout}\n${slow.stderr}`)
    const slowRec = latestRecord(p.dir)
    const slowTrial = slowRec.evals[0]!.trials[0]!
    assert.equal(slowTrial.outcome, 'fail')
    assert.equal(slowTrial.error?.kind, 'timeout')
    assert.match(slowTrial.error?.message ?? '', /timed out/i)
  })

  test('reference oracle passes below-1 minScore and warns when judge grader scores < 1', async () => {
    const p = await project('oracle-judge-warn', {
      'reeval.config.ts': fakeConfig({
        judge: "{ model: fakeJudge({ answer: 'good' }) }",
      }),
      'evals/rubric.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const quality = defineGrader('quality', {
          judge: {
            question: 'Is it good?',
            answers: ['great', 'good', 'bad'],
            inputs: { diff: true },
          },
          score: { great: 1, good: 0.85, bad: 0 },
        })

        export default defineEval({
          minScore: 0.8,
          graders: [quality],
          oracles: [
            defineOracle('reference', {
              async onTurn(c) {
                await c.writeFile('out.txt', 'great')
                return 'Wrote out.txt.'
              },
            }),
          ],
          task: async (c) => { await c.send('write out.txt') },
        })
      `,
    })

    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 0, `expected exit 0:\n${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /judge grader "quality" scored 85%/)

    const rec = latestRecord(p.dir)
    const trial = rec.evals[0]!.trials[0]!
    assert.equal(trial.outcome, 'pass')
    assert.equal(trial.oracleCheck?.passed, true)
    assert.equal(trial.oracleCheck?.warnings?.length, 1)
    assert.match(trial.oracleCheck!.warnings![0]!, /quality.*85%/)
  })

  test('CLI flags (--oracle file.eval.ts, --trials, suite oracle) and compare/questions behavior', async () => {
    const p = await project('oracle-cli-compare', {
      'reeval.config.ts': `
        import { allPass, defineConfig, defineEnvironment, defineSuite } from 'reeval'
        import { fakeAgent } from 'reeval/agent'
        import { fakeSandbox } from 'reeval/sandbox'
        import { fakeJudge } from 'reeval/judge'
        const sandbox = fakeSandbox({ dir: new URL('./sandboxes', import.meta.url) })
        export default defineConfig({
          gate: allPass(),
          agents: fakeAgent({}),
          sandbox,
          environment: defineEnvironment('fake', {}),
          judge: { model: fakeJudge({ score: 0.9 }) },
          suites: [
            defineSuite('verify', { oracle: true }),
            defineSuite('onlyRef', { oracle: ['reference'] }),
          ],
        })
      `,
      'evals/compared.eval.ts': `
        import { defineEnvironment, defineEval, defineGrader, defineOracle } from 'reeval'

        const base = defineEnvironment('base', { files: { 'env.txt': 'base' } })
        const variant = defineEnvironment('variant', { files: { 'env.txt': 'variant' } })

        export default defineEval({
          compare: { baseline: base, variants: [variant] },
          trials: 5,
          questions: [
            'How did the agent approach the task?',
            { question: 'Which environment produced cleaner work?', pairwise: true },
          ],
          graders: [
            defineGrader('ok', {
              files: ['done.txt'],
              async grade(c) {
                return (await c.readFile('done.txt')) === 'yes'
              },
            }),
          ],
          oracles: [
            defineOracle('reference', {
              async onTurn(c) {
                await c.writeFile('done.txt', 'yes')
                return 'Done.'
              },
            }),
            defineOracle('empty', {
              expect: { fail: ['ok'] },
              onTurn: () => 'Skipped.',
            }),
          ],
          task: async (c) => { await c.send('do work') },
        })
      `,
      'evals/other.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [defineGrader('ok', { grade: () => true })],
          oracles: [defineOracle('reference', { onTurn: () => 'ok' })],
          task: async (c) => { await c.send('hi') },
        })
      `,
    })

    // `--oracle evals/compared.eval.ts` treats the file path as a positional filter, not an oracle name!
    const fileArg = await runCli(p.dir, ['run', '--oracle', 'evals/compared.eval.ts'])
    assert.equal(fileArg.code, 0, `expected exit 0:\n${fileArg.stdout}\n${fileArg.stderr}`)
    const fileRec = latestRecord(p.dir)
    assert.equal(fileRec.evals.length, 1)
    assert.equal(fileRec.evals[0]!.id, 'compared')
    // 2 oracles × 2 environments (base + variant) = 4 cells, 1 trial each by default (not 5!), no compare variants.
    assert.equal(fileRec.evals[0]!.cells.length, 4)
    assert.equal(
      fileRec.evals[0]!.cells.every((c) => c.trials === 1 && c.role !== 'variant'),
      true,
    )
    assert.equal(fileRec.evals[0]!.questions, undefined)

    // `--trials 2` overrides the oracle default of 1.
    const multiTrial = await runCli(p.dir, [
      'run',
      '--oracle',
      'reference',
      '--trials',
      '2',
      'evals/other.eval.ts',
    ])
    assert.equal(multiTrial.code, 0, `expected exit 0:\n${multiTrial.stdout}\n${multiTrial.stderr}`)
    assert.equal(latestRecord(p.dir).evals[0]!.cells[0]!.trials, 2)

    // Suite with `oracle: ['reference']` activates oracle mode.
    const suiteRun = await runCli(p.dir, ['run', '--suite', 'onlyRef', 'evals/other.eval.ts'])
    assert.equal(suiteRun.code, 0, `expected exit 0:\n${suiteRun.stdout}\n${suiteRun.stderr}`)
    const suiteRec = latestRecord(p.dir)
    assert.equal(suiteRec.oracle, true)
    assert.deepEqual(suiteRec.invocation?.oracle, ['reference'])
  })

  test('adding or editing oracles does not change eval fingerprint, and oracle runs stay isolated in history', async () => {
    const baseEval = `
      import { defineEval, defineGrader } from 'reeval'
      export default defineEval({
        graders: [defineGrader('ok', { grade: () => true })],
        task: async (c) => { await c.send('hello') },
      })
    `
    const withOracleEval = `
      import { defineEval, defineGrader, defineOracle } from 'reeval'
      export default defineEval({
        graders: [defineGrader('ok', { grade: () => true })],
        oracles: [
          defineOracle('reference', {
            async onTurn(c) {
              await c.writeFile('a.txt', '1')
              return 'done'
            },
          }),
        ],
        task: async (c) => { await c.send('hello') },
      })
    `
    const p1 = await project('oracle-fp-1', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': baseEval,
    })
    const p2 = await project('oracle-fp-2', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': withOracleEval,
    })

    assert.equal((await runCli(p1.dir, ['run'])).code, 0)
    assert.equal((await runCli(p2.dir, ['run'])).code, 0)
    const r1 = latestRecord(p1.dir)
    const r2 = latestRecord(p2.dir)
    assert.equal(
      r1.evals[0]!.fingerprint,
      r2.evals[0]!.fingerprint,
      'eval fingerprint must not change when adding oracles',
    )
    assert.equal(
      r1.evals[0]!.cells[0]!.fingerprint,
      r2.evals[0]!.cells[0]!.fingerprint,
      'agent cell fingerprint must not change when adding oracles',
    )

    // Run an oracle verification in p2 and verify history DB + baseline picking isolate it.
    assert.equal((await runCli(p2.dir, ['run', '--oracle'])).code, 0)
    const oracleRec = latestRecord(p2.dir)
    assert.equal(oracleRec.oracle, true)

    // Sync history DB and verify derived agent tables exclude the oracle run.
    const db = await openHistoryDb(p2.dir, join(p2.dir, 'evals/.history'))
    try {
      const runRows = db.query('SELECT run_id, oracle FROM runs ORDER BY run_id').rows as Array<{
        run_id: string
        oracle: number
      }>
      assert.equal(runRows.length, 2)
      assert.equal(runRows.find((r) => r.run_id === oracleRec.runId)?.oracle, 1)
      assert.equal(runRows.find((r) => r.run_id === r2.runId)?.oracle, 0)

      const effortRuns = db.query('SELECT DISTINCT run_id FROM effort_m').rows as Array<{
        run_id: string
      }>
      assert.equal(
        effortRuns.some((r) => r.run_id === oracleRec.runId),
        false,
        'oracle run must not appear in agent effort_m',
      )
    } finally {
      db.close()
    }

    // pickBaseline never picks an oracle run as a baseline for an agent run.
    const agentHead = runHeader(r2, false)
    const oracleEntry = runHeader(oracleRec, false)
    const futureAgent = { ...agentHead, runId: '99999999-999999-zzzzzz' }
    const picked = pickBaseline([agentHead, oracleEntry], futureAgent, null)
    assert.equal(picked?.runId, agentHead.runId)
  })

  test('refuses unknown grader name in canary expect.fail and duplicate oracle names', async () => {
    const p1 = await project('oracle-bad-grader', {
      'reeval.config.ts': fakeConfig(),
      'evals/bad.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [defineGrader('real', { grade: () => true })],
          oracles: [defineOracle('bad', { expect: { fail: ['typo'] }, onTurn: () => 'no' })],
          task: async (c) => { await c.send('hi') },
        })
      `,
    })
    const res1 = await runCli(p1.dir, ['run', '--dry-run'])
    assert.equal(res1.code, 2)
    assert.match(res1.stderr + res1.stdout, /typo.*isn't one of this eval's graders/i)

    const p2 = await project('oracle-dup-name', {
      'reeval.config.ts': fakeConfig(),
      'evals/dup.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [defineGrader('real', { grade: () => true })],
          oracles: [
            defineOracle('same', { onTurn: () => 'a' }),
            defineOracle('same', { onTurn: () => 'b' }),
          ],
          task: async (c) => { await c.send('hi') },
        })
      `,
    })
    const res2 = await runCli(p2.dir, ['run', '--dry-run'])
    assert.equal(res2.code, 2)
    assert.match(res2.stderr + res2.stdout, /declares "same" twice/i)
  })

  test('oracle mode needs no agent credentials and supports c.writeFiles(c.directory()) + shell patching', async () => {
    const p = await project('oracle-no-creds', {
      'reeval.config.ts': `
        import { allPass, defineConfig, defineEnvironment } from 'reeval'
        import { cursor } from 'reeval/agent'
        import { fakeSandbox } from 'reeval/sandbox'
        import { fakeJudge } from 'reeval/judge'
        const sandbox = fakeSandbox({ dir: new URL('./sandboxes', import.meta.url) })
        export default defineConfig({
          gate: allPass(),
          agents: cursor({ model: 'composer-2.5' }),
          sandbox,
          environment: defineEnvironment('base', { files: { 'src/app.ts': 'export const n = 1\\n' } }),
          judge: { model: fakeJudge({ score: 1 }) },
        })
      `,
      'solution/src/app.ts': 'export const n = 2\n',
      'evals/patch.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const checksApp = defineGrader('checks-app', {
          files: ['src/app.ts'],
          async grade(c) {
            return (await c.readFile('src/app.ts'))?.includes('n = 2') ?? false
          },
        })

        export default defineEval({
          graders: [checksApp],
          oracles: [
            defineOracle('from-dir', {
              async onTurn(c) {
                await c.writeFiles(c.directory('../solution'))
                return 'Copied solution directory.'
              },
            }),
            defineOracle('via-script', {
              async onTurn(c) {
                const r = await c.exec("sed -i.bak 's/n = 1/n = 2/' src/app.ts && rm -f src/app.ts.bak")
                if (r.exitCode !== 0) throw new Error(r.stderr)
                return 'Patched src/app.ts.'
              },
            }),
          ],
          task: async (c) => { await c.send('Update n to 2') },
        })
      `,
    })

    // No CURSOR_API_KEY in baseEnv: `--oracle` still runs and passes without agent credentials.
    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 0, `expected exit 0:\n${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /oracle:from-dir · passed/)
    assert.match(res.stdout, /oracle:via-script · passed/)
    assert.match(res.stdout, /Oracles: 2 of 2 as expected/)

    // Naming an oracle this eval doesn't declare skips it cleanly.
    const missed = await runCli(p.dir, ['run', '--oracle', 'does-not-exist'])
    assert.equal(missed.code, 0, `expected exit 0:\n${missed.stdout}\n${missed.stderr}`)
    assert.equal(latestRecord(p.dir).evals[0]?.outcome, 'skipped')
  })

  test('checkOraclePath rejects escape variants and c.readFile enforces it', async () => {
    for (const bad of [
      '',
      '~',
      '~/',
      '~root/.ssh/id_rsa',
      '~//etc/passwd',
      '/etc/passwd',
      '../secret',
      '~/../secret',
      'C:secret.txt',
      '~/C:secret.txt',
      'a\\b.txt',
      'a\0b.txt',
    ]) {
      assert.throws(
        () => checkOraclePath(bad, 'test'),
        /must be relative/,
        `expected reject: ${bad}`,
      )
    }
    for (const ok of ['src/index.ts', 'hello.txt', '~/oracle.patch', '~/.config/tool.json']) {
      assert.doesNotThrow(() => checkOraclePath(ok, 'test'), `expected allow: ${ok}`)
    }

    const p = await project('oracle-read-escape', {
      'reeval.config.ts': fakeConfig(),
      'evals/escape.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [defineGrader('ok', { grade: () => true })],
          oracles: [
            defineOracle('escape', {
              async onTurn(c) {
                await c.readFile('../../../../etc/passwd')
                return 'read it'
              },
            }),
          ],
          task: async (c) => { await c.send('hi') },
        })
      `,
    })
    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 1)
    const rec = latestRecord(p.dir)
    const trial = rec.evals[0]?.trials[0]
    assert.equal(trial?.outcome, 'fail')
    assert.match(trial?.error?.message ?? '', /must be relative to the workspace/)
  })

  test('executable oracle files resist shell injection and leading dashes, and directory to file() gives a clear error', async () => {
    const p = await project('oracle-chmod-safe', {
      'reeval.config.ts': fakeConfig(),
      'fixtures/run.sh': '#!/bin/sh\necho ok\n',
      'fixtures/subdir/a.txt': 'hi\n',
      'evals/exec.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [
            defineGrader('no-injection', {
              grade(c) {
                return c.observation('ok') === true
              },
            }),
          ],
          oracles: [
            defineOracle('safe-exec', {
              async onTurn(c) {
                if ('case' in c) throw new Error('unexpected case property on non-case eval')
                await c.writeFile('-dash.sh', c.file('../fixtures/run.sh'))
                await c.writeFile('$(touch pwned).sh', c.file('../fixtures/run.sh'))
                return 'wrote scripts'
              },
            }),
            defineOracle('dir-err', {
              async onTurn(c) {
                await c.writeFile('out.txt', c.file('../fixtures/subdir'))
                return 'unreachable'
              },
            }),
          ],
          task: async (c) => {
            await c.send('write scripts')
            const r = await c.exec(
              "test ! -e pwned && test -x './-dash.sh' && test -x './$(touch pwned).sh'",
            )
            c.observe('ok', r.exitCode === 0)
          },
        })
      `,
    })
    chmodSync(join(p.dir, 'fixtures/run.sh'), 0o755)

    const ok = await runCli(p.dir, ['run', '--oracle', 'safe-exec'])
    assert.equal(ok.code, 0, `expected exit 0:\n${ok.stdout}\n${ok.stderr}`)
    const rec = latestRecord(p.dir)
    assert.equal(rec.stack.harnesses[0]?.kind, 'oracle')

    const dirErr = await runCli(p.dir, ['run', '--oracle', 'dir-err'])
    assert.equal(dirErr.code, 1)
    assert.match(
      latestRecord(p.dir).evals[0]?.trials[0]?.error?.message ?? '',
      /is a directory\. Use c\.directory\(\)/,
    )
  })

  test('oracle.onTurn respects outer eval timeout even when oracle.timeout is unset', async () => {
    const p = await project('oracle-outer-timeout', {
      'reeval.config.ts': fakeConfig(),
      'evals/hang.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          timeout: '250ms',
          graders: [defineGrader('ok', { grade: () => true })],
          oracles: [
            defineOracle('hang', {
              async onTurn() {
                await new Promise(() => {})
                return 'never'
              },
            }),
          ],
          task: async (c) => { await c.send('go') },
        })
      `,
    })
    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 1)
    const trial = latestRecord(p.dir).evals[0]?.trials[0]
    assert.equal(trial?.outcome, 'fail')
    assert.equal(trial?.error?.kind, 'timeout')
    // A harness that ignores the abort is still cut off by the turn's stop grace, with the same
    // timeout kind; only the turn's own error and status show whether the oracle stopped itself.
    const turn = trial?.turns[0]
    assert.equal(turn?.error, null, `the oracle's turn was cut off: ${turn?.error}`)
    assert.notEqual(turn?.status, 'aborted')
  })

  test('readableInvocation preserves oracle and --retry-errors keeps oracle mode', async () => {
    assert.deepEqual(readableInvocation({ filters: [], tags: [], oracle: true }), {
      filters: [],
      tags: [],
      oracle: true,
    })
    assert.deepEqual(readableInvocation({ filters: [], tags: [], oracle: ['ref', 'broken'] }), {
      filters: [],
      tags: [],
      oracle: ['ref', 'broken'],
    })
    assert.equal(readableInvocation({ filters: [], tags: [], oracle: [] }), undefined)
    assert.equal(readableInvocation({ filters: [], tags: [], oracle: [''] }), undefined)
    assert.equal(readableInvocation({ filters: [], tags: [], oracle: false }), undefined)

    const p = await project('oracle-resume', {
      'reeval.config.ts': fakeConfig(),
      'evals/res.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [defineGrader('ok', { grade: () => true })],
          oracles: [
            defineOracle('first', { onTurn: () => 'done 1' }),
            defineOracle('second', { onTurn: () => 'done 2' }),
          ],
          task: async (c) => { await c.send('go') },
        })
      `,
    })
    // Run once in oracle mode, then mark the second oracle trial skipped as a budget stop so we
    // exercise `reeval run --resume <runId>` reading `invocation.oracle` via `readableInvocation`.
    const first = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`)
    const firstRec = latestRecord(p.dir)
    assert.equal(firstRec.oracle, true)
    assert.equal(firstRec.invocation?.oracle, true)
    firstRec.status = 'budget'
    const secondCell = firstRec.evals[0]?.cells.find((c) => c.oracle?.name === 'second')?.key
    assert.ok(secondCell)
    for (const e of firstRec.evals) {
      e.trials = e.trials.map((a) =>
        a.cell === secondCell
          ? {
              ...a,
              outcome: 'skipped',
              error: null,
              finalState: { changedFiles: [], files: {}, artifacts: [] },
            }
          : a,
      )
    }
    writeFileSync(
      join(p.dir, '.reeval', 'runs', `${firstRec.runId}.json`),
      JSON.stringify(firstRec),
    )

    // Resume the budget-stopped oracle run WITHOUT re-passing --oracle: must stay in oracle mode
    // and run the second oracle to completion.
    const resumed = await runCli(p.dir, ['run', '--resume', firstRec.runId])
    assert.equal(resumed.code, 0, `${resumed.stdout}\n${resumed.stderr}`)
    const resumedRec = latestRecord(p.dir)
    assert.equal(resumedRec.oracle, true)
    assert.equal(resumedRec.status, 'complete')
    assert.deepEqual(resumedRec.evals[0]?.cells.map((c) => c.oracle?.name).sort(), [
      'first',
      'second',
    ])
  })

  test('defineSuite oracle respects suite.trials', async () => {
    const p = await project('oracle-suite-trials', {
      'reeval.config.ts': `
        import { allPass, defineConfig, defineSuite } from 'reeval'
        import { fakeAgent } from 'reeval/agent'
        import { fakeSandbox } from 'reeval/sandbox'
        export default defineConfig({
          gate: allPass(),
          agents: fakeAgent({}),
          sandbox: fakeSandbox({ dir: new URL('./sandboxes', import.meta.url) }),
          suites: [defineSuite('verify', { oracle: true, trials: 2 })],
        })
      `,
      'evals/s.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [defineGrader('ok', { grade: () => true })],
          oracles: [defineOracle('ref', { onTurn: () => 'ok' })],
          task: async (c) => { await c.send('hi') },
        })
      `,
    })
    const res = await runCli(p.dir, ['run', '--suite', 'verify', '--dry-run', '--json'])
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`)
    const plan = JSON.parse(res.stdout) as { totals: { trials: number } }
    assert.equal(plan.totals.trials, 2)
  })

  test('history.db SQL views exclude oracle runs', async () => {
    const p = await project('oracle-sql-views', {
      'reeval.config.ts': fakeConfig(),
      'evals/v.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        const g = defineGrader('check', {
          files: ['a.txt'],
          async grade(c) { return (await c.readFile('a.txt')) === 'ok' },
        })
        export default defineEval({
          graders: [g],
          oracles: [
            defineOracle('ref', {
              async onTurn(c) { await c.writeFile('a.txt', 'ok'); return 'ok' },
            }),
            defineOracle('broken-unexpected', {
              async onTurn(c) { await c.writeFile('a.txt', 'bad'); return 'bad' },
            }),
          ],
          task: async (c) => {
            c.observe('tag', 'seen')
            await c.send('write a.txt')
          },
        })
      `,
    })
    const agentRun = await runCli(p.dir, ['run', '--record'])
    assert.ok(agentRun.code === 0 || agentRun.code === 1)
    const agentRunId = latestRecord(p.dir).runId

    const oracleRun = await runCli(p.dir, ['run', '--oracle', '--record'])
    assert.equal(oracleRun.code, 1) // broken-unexpected expects pass and fails
    const oracleRunId = latestRecord(p.dir).runId

    const db = await openHistoryDb(p.dir, join(p.dir, 'evals/.history'))
    try {
      const allRuns = db.query('SELECT run_id, oracle FROM runs ORDER BY run_id').rows as Array<{
        run_id: string
        oracle: number
      }>
      assert.equal(allRuns.find((r) => r.run_id === oracleRunId)?.oracle, 1)
      assert.equal(allRuns.find((r) => r.run_id === agentRunId)?.oracle, 0)

      for (const view of ['eval_trend', 'failing_trials', 'check_rates', 'trial_values']) {
        const rows = db.query(`SELECT run_id FROM ${view} WHERE run_id = ?`, [oracleRunId])
          .rows as Array<{ run_id: string }>
        assert.equal(rows.length, 0, `${view} should exclude oracle run ${oracleRunId}`)
      }
      const trendAgent = db.query('SELECT run_id FROM eval_trend WHERE run_id = ?', [agentRunId])
        .rows as Array<{ run_id: string }>
      assert.equal(trendAgent.length, 1, 'eval_trend should still include the real agent run')
    } finally {
      db.close()
    }
  })

  test('reeval regrade skips oracle runs and applyRegrades preserves canary outcomes', async () => {
    const p = await project('oracle-regrade', {
      'reeval.config.ts': fakeConfig(),
      'evals/c.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        const g = defineGrader('must-exist', {
          files: ['ok.txt'],
          async grade(c) { return (await c.readFile('ok.txt')) === 'yes' },
        })
        export default defineEval({
          graders: [g],
          oracles: [
            defineOracle('canary', {
              expect: { fail: [g] },
              onTurn: () => 'did nothing',
            }),
          ],
          task: async (c) => { await c.send('create ok.txt') },
        })
      `,
    })
    const res = await runCli(p.dir, ['run', '--oracle', '--record'])
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`)
    const rec = latestRecord(p.dir)
    const trial = rec.evals[0]?.trials[0]
    assert.equal(trial?.outcome, 'pass')
    assert.equal(trial?.oracleCheck?.passed, true)

    // `reeval regrade --dry-run` should skip oracle runs cleanly.
    const regradeCli = await runCli(p.dir, ['regrade', '--dry-run'])
    assert.equal(regradeCli.code, 0, `${regradeCli.stdout}\n${regradeCli.stderr}`)
    assert.match(regradeCli.stdout + regradeCli.stderr, /nothing to regrade/i)

    // Applying a synthetic regrade directly to an oracle record must still verify via verifyOracle
    // so a passing canary (score 0 < minScore 1, caught by must-exist) stays outcome: 'pass'.
    assert.ok(trial)
    const regrade: RegradeRecord = {
      schemaVersion: 1,
      kind: 'reeval-regrade',
      id: '20261203T000000Z_abcd',
      at: '2026-12-03T00:00:00.000Z',
      reevalVersion: rec.reevalVersion,
      regradeOf: rec.runId,
      trials: [
        {
          key: trial.key,
          outcome: 'pass',
          score: 0,
          grades: [
            {
              grader: 'must-exist',
              kind: 'code',
              score: 0,
              weight: 1,
              fingerprint: 'fp',
              durationMs: 1,
            },
          ],
          actions: [{ grader: 'must-exist', action: 'recomputed' }],
        },
      ],
    }
    const applied = applyRegrades(structuredClone(rec), [regrade])
    const updated = applied.evals[0]?.trials[0]
    assert.equal(updated?.outcome, 'pass')
    assert.equal(updated?.oracleCheck?.passed, true)
    assert.deepEqual(updated?.oracleCheck?.caughtBy, ['must-exist'])
    assert.equal(updated?.error, null)
  })

  test('imageTargets, imageStages, and imageRecipeKey resolve oracle harness to bare base instead of cursor', async () => {
    const oracleAgent = { harness: 'fake' as const, id: 'oracle:ref' }
    assert.equal(targetHarness(oracleAgent), 'oracle')

    const targets = imageTargets([
      {
        id: 'eval-1',
        harness: oracleAgent,
        sandbox: { kind: 'docker' },
      },
    ])
    assert.equal(targets.length, 1)
    assert.equal(targets[0]?.harness, 'oracle')
    assert.match(targets[0]?.id ?? '', /oracle/)
    assert.doesNotMatch(targets[0]?.id ?? '', /cursor/)

    const p = await project('oracle-image-plan', {
      'Dockerfile.custom': 'FROM ubuntu:24.04\nRUN echo hi\n',
      'Dockerfile.reeval': 'ARG REEVAL_BASE\nFROM ${REEVAL_BASE}\nRUN echo hi\n',
    })
    const digest = async (ref: string) => ({ digest: `sha256:${ref.replace(/[^a-z0-9]/gi, '')}` })

    const defaultKey = await imageRecipeKey({}, 'oracle', { resolve: digest })
    assert.ok('key' in defaultKey)
    assert.equal(defaultKey.key, baseImageKey())
    assert.equal(defaultKey.layers[0]?.ref, BASE_IMAGE)

    const fromKey = await imageRecipeKey({ from: 'python:3.12-slim' }, 'oracle', {
      resolve: digest,
    })
    assert.ok('key' in fromKey)
    assert.equal(fromKey.layers[0]?.ref, baseImageFor('python:3.12-slim'))

    const customDf = join(p.dir, 'Dockerfile.custom')
    const customKey = await imageRecipeKey({ dockerfile: customDf }, 'oracle', { resolve: digest })
    assert.ok('key' in customKey)
    assert.equal(customKey.layers.length, 2)
    assert.ok(customKey.layers[1]?.ref.startsWith('reeval-sandbox-base:'))

    const reevalDf = join(p.dir, 'Dockerfile.reeval')
    const reevalKey = await imageRecipeKey({ dockerfile: reevalDf }, 'oracle', { resolve: digest })
    assert.ok('key' in reevalKey)
    assert.equal(reevalKey.layers[0]?.ref, BASE_IMAGE)
    assert.equal(reevalKey.layers.length, 2)

    // imageStages for default oracle Docker target references BASE_IMAGE, never cursor.
    const stages = await imageStages(targets[0]!, p.dir)
    assert.equal(stages[0]?.ref, BASE_IMAGE)
    assert.ok(!stages.some((s) => s.ref.includes('cursor')))
    // Ensure fixtures exist cleanly (silence unused import check for existsSync if needed).
    assert.equal(existsSync(customDf), true)
    writeFileSync(join(p.dir, '.checked'), 'ok')
  })
})
