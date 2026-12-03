// Checks a model's analysis against its digest: citations must name something in it, quotes must be
// in the cited evidence, numbers should be in the cited facts (anomalies included), a cited judge
// score must match the recorded one or the line is dropped, and verify commands must parse as
// reeval's own CLI and, for `reeval run`, select an eval of the run. A rejected verify is dropped.
// What fails is dropped (or, for other numbers, flagged), and counted in `validation`.
import { checkCommand, type SelectableEval } from '../cli-spec.ts'
import type {
  Confidence,
  ExplainAction,
  ExplainAnomaly,
  ExplainBody,
  ExplainClaim,
  ExplainClaimRole,
  ExplainValidation,
} from '../view/explain.ts'
import { citable, type Digest } from './digest.ts'
import type { AnalysisOutput } from './schema.ts'

const EXEC = /^(.+):exec(\d+)$/
const LINE = /^(E\d+):L(\d+)$/
const TRAJECTORY = /^trajectory:(.+)#L(\d+)$/

const normal = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()
const NUMBER = /(?<![\w.#/:-])[−-]?\d+(?:\.\d+)?(?![\w/])/g

/**
 * Resolves trial cites on a claim into trial ids, paths, and a shared eval tag when every
 * cite points at one eval.
 */
function claimKeys(
  cites: string[],
  digest: Digest,
): { evalId?: string; trials?: Array<{ trialId: string; path: string }> } {
  const trials: Array<{ trialId: string; path: string }> = []
  const seen = new Set<string>()
  const evalIds = new Set<string>()
  for (const cite of cites) {
    const c = cite.trim().replace(/^\[|\]$/g, '')
    const id = c.replace(/:exec\d+$/, '')
    const row = digest.trials[id]
    if (!row || seen.has(id)) continue
    seen.add(id)
    trials.push({ trialId: row.trial, path: id })
    if (row.eval) evalIds.add(row.eval)
  }
  return {
    ...(evalIds.size === 1 ? { evalId: [...evalIds][0] } : {}),
    ...(trials.length ? { trials } : {}),
  }
}

/** A digest's citation checker: whether an id is valid, and the text it names. */
export function citations(digest: Digest) {
  const { ids, lines } = citable(digest)
  const factText = new Map(digest.facts.map((f) => [f.id, JSON.stringify(f)]))
  const evidenceText = new Map(digest.evidence.map((e) => [e.id, e.lines.join('\n')]))
  const evidenceOf = (trial: string) =>
    digest.evidence.filter((e) => e.ref.endsWith(`:${trial}`)).map((e) => e.id)
  /** The text a citation names, or null when it names nothing in the digest. */
  const resolve = (cite: string): string | null => {
    const c = cite.trim().replace(/^\[|\]$/g, '')
    if (ids.has(c)) {
      return factText.get(c) ?? evidenceText.get(c) ?? JSON.stringify(digest.trials[c])
    }
    const line = LINE.exec(c)
    if (line) {
      const [, id = '', n = ''] = line
      if (!lines.get(id)?.has(Number(n))) return null
      return (
        digest.evidence.find((e) => e.id === id)?.lines.find((l) => l.startsWith(`L${n} `)) ?? null
      )
    }
    const trajectory = TRAJECTORY.exec(c)
    if (trajectory) {
      const [, trial = '', n = ''] = trajectory
      for (const id of evidenceOf(trial)) {
        if (lines.get(id)?.has(Number(n))) return resolve(`${id}:L${n}`)
      }
      return null
    }
    const exec = EXEC.exec(c)
    if (exec) {
      const [, trial = '', n = ''] = exec
      const a = digest.trials[trial]
      return a && Number(n) >= 1 && Number(n) <= a.execs ? JSON.stringify(a) : null
    }
    return null
  }
  return { resolve }
}

const ANY_NUMBER = /[−-]?\d+(?:\.\d+)?/g
const FRACTION = /(\d+)\/(\d+)/g
const TRIAL_CITE = /:exec\d+$|:L\d+$/

/** A decimal in [0, 1]: the form a judge score or threshold takes in the digest. */
const looksLikeScore = (raw: string) => {
  if (!raw.includes('.')) return false
  const n = Number(raw.replace('−', '-'))
  return n >= 0 && n <= 1
}

const addScore = (scores: number[], n: unknown) => {
  if (typeof n === 'number' && Number.isFinite(n)) scores.push(n)
}

/**
 * Recorded judge scores (and thresholds) on the cited trial, fact or evidence. The digest stores
 * them as a trial's `judges`, a failure's `judges: [{ score, threshold }]`, a criteria row's mean
 * scores, and `judge score:` lines.
 */
function citedJudgeScores(cites: string[], digest: Digest): number[] {
  const scores: number[] = []
  for (const cite of cites) {
    const id = cite
      .trim()
      .replace(/^\[|\]$/g, '')
      .replace(TRIAL_CITE, '')
    for (const s of Object.values(digest.trials[id]?.judges ?? {})) addScore(scores, s)
    const fact = digest.facts.find((f) => f.id === id)
    if (fact) {
      if (Array.isArray(fact.judges)) {
        for (const row of fact.judges) {
          if (!row || typeof row !== 'object') continue
          addScore(scores, (row as { score?: unknown }).score)
          addScore(scores, (row as { threshold?: unknown }).threshold)
        }
      }
      if (Array.isArray(fact.rows)) {
        for (const row of fact.rows as Array<{ cells?: Record<string, unknown> }>) {
          for (const v of Object.values(row?.cells ?? {})) {
            const mean = / · (\d+(?:\.\d+)?)$/.exec(String(v))
            if (mean) addScore(scores, Number(mean[1]))
          }
        }
      }
      if (Array.isArray(fact.threshold)) for (const t of fact.threshold) addScore(scores, t)
    }
    const evidence = digest.evidence.find((e) => e.id === id)
    if (evidence) {
      for (const line of evidence.lines) {
        const score = /judge score:\s*([−-]?\d+(?:\.\d+)?)/i.exec(line)
        if (score) addScore(scores, Number((score[1] as string).replace('−', '-')))
        const threshold = /threshold\s+([−-]?\d+(?:\.\d+)?)/i.exec(line)
        if (threshold) addScore(scores, Number((threshold[1] as string).replace('−', '-')))
      }
    }
  }
  return scores
}

/**
 * Numbers in `text` that none of `sources` contains: within rounding, as a percentage, or as the
 * percentage of a `pass/counted` fraction there.
 */
export function unverifiedNumbers(text: string, sources: string[]): string[] {
  const known = sources.flatMap((s) => [
    ...[...s.matchAll(ANY_NUMBER)].map((m) => Number(m[0].replace('−', '-'))),
    ...[...s.matchAll(FRACTION)].flatMap((m) =>
      Number(m[2]) ? [(100 * Number(m[1])) / Number(m[2]), Number(m[2]) - Number(m[1])] : [],
    ),
  ])
  const close = (n: number) =>
    known.some((k) =>
      [k, k * 100, k / 100, -k].some(
        (v) =>
          Math.abs(v - n) <= Math.max(0.01, Math.abs(v) * 0.01) ||
          Math.round(v) === n ||
          Math.round(v * 10) / 10 === n,
      ),
    )
  return [...new Set([...text.matchAll(NUMBER)].map((m) => m[0]))].filter((raw) => {
    const n = Number(raw.replace('−', '-'))
    if (Number.isInteger(n) && Math.abs(n) <= 5) return false
    return !close(n)
  })
}

/**
 * After citation and command checks, the model's overall rating cannot stay `high` when any
 * check failed, and a dropped claim or rejected command is `low`. The model never sees these
 * counts, so it cannot self-rate them.
 */
export function capConfidence(
  overall: Confidence,
  validation: Pick<ExplainValidation, 'invalid' | 'dropped' | 'invalidCommands'>,
): Confidence {
  if (validation.dropped > 0 || validation.invalidCommands.length > 0) return 'low'
  if (validation.invalid.length > 0 && overall === 'high') return 'medium'
  return overall
}

export function validateAnalysis(
  output: AnalysisOutput,
  digest: Digest,
  tables: readonly string[],
  evals?: readonly SelectableEval[],
): { body: ExplainBody; validation: ExplainValidation } {
  const { resolve } = citations(digest)
  const validation: ExplainValidation = {
    citations: 0,
    invalid: [],
    dropped: 0,
    commands: 0,
    invalidCommands: [],
    unverifiedNumbers: 0,
  }
  /** The item's valid citations and their texts; null (and counted) when none is valid. */
  const cited = (where: string, cites: string[]) => {
    const good: string[] = []
    const texts: string[] = []
    for (const c of cites) {
      validation.citations++
      const text = resolve(c)
      if (text === null) validation.invalid.push(`${where}: ${c}`)
      else {
        good.push(c.trim().replace(/^\[|\]$/g, ''))
        texts.push(text)
      }
    }
    if (good.length === 0) {
      validation.dropped++
      return null
    }
    return { good, texts }
  }
  /**
   * Unverified numbers, or null when a cited judge score disagrees: that line cannot keep a
   * wrong score in the written explanation.
   */
  const numbersOrDrop = (where: string, text: string, cites: string[], texts: string[]) => {
    const numbers = unverifiedNumbers(text, [...texts, ...digest.rules])
    validation.unverifiedNumbers += numbers.length
    const recorded = citedJudgeScores(cites, digest)
    const wrong = recorded.length ? numbers.filter(looksLikeScore) : []
    if (!wrong.length) return numbers
    const shown = [...new Set(recorded.map(String))].join(', ')
    validation.invalid.push(`${where}: ${wrong.join(', ')} isn't the cited judge score (${shown})`)
    validation.dropped++
    return null
  }
  const claims = (
    where: string,
    items: AnalysisOutput['whatHappened'],
    role: ExplainClaimRole,
  ): ExplainClaim[] =>
    items.flatMap((item, i) => {
      const c = cited(`${where}[${i}]`, item.cites)
      if (!c) return []
      const haystack = normal(c.texts.join('\n'))
      const invented = (item.quotes ?? []).find((quote) => !haystack.includes(normal(quote)))
      if (invented !== undefined) {
        validation.invalid.push(
          `${where}[${i}]: "${invented.slice(0, 120)}" isn't in the cited evidence`,
        )
        validation.dropped++
        return []
      }
      const numbers = numbersOrDrop(`${where}[${i}]`, item.text, c.good, c.texts)
      if (!numbers) return []
      const keys = claimKeys(c.good, digest)
      return [
        {
          text: item.text,
          cites: c.good,
          confidence: item.confidence,
          role,
          ...(item.quotes?.length ? { quotes: item.quotes } : {}),
          ...(numbers.length ? { unverifiedNumbers: numbers } : {}),
          ...keys,
        },
      ]
    })
  const whatHappened = claims('whatHappened', output.whatHappened, 'finding')
  const results = claims('results', output.results, 'finding')
  const why = claims('why', output.why, 'finding')
  const anomalies: ExplainAnomaly[] = output.anomalies.flatMap((a, i) => {
    const c = cited(`anomalies[${i}]`, a.cites)
    if (!c) return []
    const numbers = numbersOrDrop(`anomalies[${i}]`, a.text, c.good, c.texts)
    if (!numbers) return []
    const keys = claimKeys(c.good, digest)
    return [
      {
        text: a.text,
        kind: a.kind,
        cites: c.good,
        role: 'caveat',
        ...(numbers.length ? { unverifiedNumbers: numbers } : {}),
        ...keys,
      },
    ]
  })
  const actions: ExplainAction[] = output.actions.flatMap((a, i) => {
    const c = cited(`actions[${i}]`, a.cites)
    if (!c) return []
    const verify = a.verify.trim().replace(/^`+|`+$/g, '')
    validation.commands++
    const problem = verify ? checkCommand(verify, tables, evals) : 'no command'
    if (problem) {
      validation.invalidCommands.push(`${verify}: ${problem}`)
      validation.dropped++
      return []
    }
    const keys = claimKeys(c.good, digest)
    return [
      {
        title: a.title,
        target: a.target,
        kind: a.kind,
        change: a.change,
        expectedEffect: a.expectedEffect,
        verify,
        impact: a.impact,
        effort: a.effort,
        cites: c.good,
        role: 'action',
        ...keys,
      },
    ]
  })
  return {
    body: {
      tldr: output.tldr,
      whatHappened,
      results,
      why,
      anomalies,
      actions,
      confidence: {
        overall: capConfidence(output.confidence.overall, validation),
        why: output.confidence.why,
      },
    },
    validation,
  }
}
