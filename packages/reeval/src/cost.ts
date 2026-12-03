// What a planned run should cost: each trial's tokens from the same eval and cell in recent
// history, else a typical coding trial's, plus its judge calls, as a range. Priced at the cost
// a harness or gateway reported for a past trial on the same model, else at the list prices
// loaded for the view (prices.ts) with each model call it recorded at its long-prompt tier, else
// at the cost its record estimated; tokens only without prices. An estimate for deciding whether
// to run, never a bill: it ignores subscriptions, negotiated prices and retries, and leaves out of
// the dollars any model it can't price.
import type { RunRecord } from './history/types.ts'
import type { ModelsDev, Price, Prices, Tier } from './prices.ts'
import { quantile } from './stats.ts'
import { plural } from './text.ts'
import type { Agent, Cell, TokenUsage } from './types.ts'
import { totalTokens } from './usage.ts'

export type Range = { low: number; high: number }
/** Tokens, and USD where every trial in it could be priced; `usd` is null otherwise. */
export type CostPart = { tokens: Range; usd: Range | null }

/** Where a cell's agent tokens came from: its own past trials, a typical trial, or none. */
export type CostBasis = 'history' | 'typical' | 'free'

export type PlanCostCell = {
  eval: string
  cell: string
  /** The model its trials are priced as; null for the fake agent. */
  model: string | null
  /** The model its judge calls are priced as; null when it makes none, or for the fake judge. */
  judgeModel: string | null
  trials: number
  basis: CostBasis
  /** Past trials whose tokens it's based on, when `basis` is `history`. */
  samples: number
  /** Over all its trials. */
  agent: CostPart
  judge: CostPart
}

export type PlanCost = {
  /** Agent and judge tokens over every trial. */
  tokens: Range
  /** USD over the parts with a price; null when none has one, or there are no prices. */
  usd: Range | null
  agent: CostPart
  judge: CostPart
  /** Tokens left out of `usd` for want of a price. */
  unpricedTokens: Range
  /** Planned trials by where their tokens came from. */
  trials: Record<CostBasis, number>
  /** Recorded runs, and trials in them, whose tokens fed the estimate. */
  pastRuns: number
  pastTrials: number
  /** Those past trials priced at the cost their record holds rather than at list prices. */
  recordedTrials: number
  /** Models it couldn't price, and their tokens, which `usd` leaves out. */
  unpriced: { model: string; tokens: Range }[]
  /**
   * Where the prices came from: models.dev (or why not), under the `REEVAL_PRICES` file's; or why
   * there are none. Never stored in a record.
   */
  prices: { modelsDev: ModelsDev; file: string | null } | { why: string }
  cells: PlanCostCell[]
}

type Tokens = Pick<TokenUsage, 'input' | 'cacheRead' | 'cacheWrite' | 'output'> & {
  reasoning?: number | null
}

/**
 * A medium coding trial re-sends its context on every step, mostly from cache: about 300k
 * prompt tokens at the low end and 2M at the high, against a median of about 1M over real ones.
 * The cache is written at least once with the agent's system prompt and tools (about 30k on
 * Claude Code) and then with each step's new context, which where the cache write has its own
 * price (Anthropic's, OpenAI's newer models) is most of a short trial's cost.
 */
export const TYPICAL_TRIAL: { low: Tokens; high: Tokens } = {
  low: { input: 15_000, cacheRead: 255_000, cacheWrite: 30_000, output: 3_000 },
  high: { input: 100_000, cacheRead: 1_750_000, cacheWrite: 150_000, output: 20_000 },
}

/** One judge call: 5–60k tokens of task, output, diff and files in, a short verdict out. */
export const TYPICAL_JUDGE_CALL: { low: Tokens; high: Tokens } = {
  low: { input: 5_000, cacheRead: 0, cacheWrite: 0, output: 500 },
  high: { input: 60_000, cacheRead: 0, cacheWrite: 0, output: 2_000 },
}

const EFFORT_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max|thinking)$/

const DATE_SUFFIX = /-(\d{8}|\d{4}-\d{2}-\d{2})$/

/**
 * A model's price by its id, as written (`anthropic/claude-sonnet-5.5`) or without its
 * `provider/` prefix, without `[param=…]` labels, a trailing effort (`gemini-3.8-flash-medium`)
 * or date (`claude-sonnet-5-20261001`), and with its version's dots as dashes
 * (`claude-sonnet-5-5`, as Anthropic's own ids write it); null when `table` has none of those.
 */
export function priceFor(model: string, table: Record<string, Price>): Price | null {
  const key = priceKey(model, table)
  return key === null ? null : (table[key] as Price)
}

/** The id `priceFor` finds the model's price under; null when there's none. */
export function priceKey(model: string, table: Record<string, Price>): string | null {
  let id = model.toLowerCase().replace(/\[.*\]$/, '')
  for (;;) {
    const bare = id.slice(id.lastIndexOf('/') + 1)
    const key = [id, bare, bare.replaceAll('.', '-')].find((k) => Object.hasOwn(table, k))
    if (key !== undefined) return key
    const shorter = id.replace(EFFORT_SUFFIX, '').replace(DATE_SUFFIX, '')
    if (shorter === id) return null
    id = shorter
  }
}

/**
 * The tokens at `price`, plus what each of `calls` (its requests' own tokens, where they're
 * known) costs over that at the largest long-prompt tier its prompt is over.
 */
export function tieredUsd(
  t: Tokens,
  price: Price,
  tiers: readonly Tier[] = [],
  calls: readonly Tokens[] = [],
): number {
  return calls.reduce(
    (sum, c) => {
      const prompt = c.input + c.cacheRead + c.cacheWrite
      const tier = tiers.findLast((tier) => prompt > tier.size)?.price
      return tier ? sum + usdOf(c, tier) - usdOf(c, price) : sum
    },
    usdOf(t, price),
  )
}

/** `output` already counts the reasoning tokens, billed at the output rate unless the price has its own. */
export function usdOf(t: Tokens, [input, cacheRead, cacheWrite, output, reasoning]: Price): number {
  const thought = reasoning === undefined ? 0 : Math.min(t.reasoning ?? 0, t.output)
  const spoken = (t.output - thought) * output + thought * (reasoning ?? output)
  return (t.input * input + t.cacheRead * cacheRead + t.cacheWrite * cacheWrite + spoken) / 1e6
}

/** A model's price, its long-prompt tiers and where they came from; null when there's none. */
export type Pricer = (model: string) => { price: Price; tiers?: Tier[]; source: string } | null

/** The loaded prices as a pricer; null without any. */
export function pricerOf(prices: Prices): Pricer | null {
  if (!prices.table) return null
  const { table, tiers, overlay, file, modelsDev } = prices
  const listed = 'fetchedAt' in modelsDev ? `models.dev ${modelsDev.fetchedAt.slice(0, 10)}` : null
  return (model) => {
    const own = overlay && priceFor(model, overlay)
    if (own) return { price: own, source: file ?? 'REEVAL_PRICES' }
    const key = listed && priceKey(model, table)
    if (!key) return null
    const tiered = tiers && Object.hasOwn(tiers, key) ? { tiers: tiers[key] } : {}
    return { price: table[key] as Price, ...tiered, source: listed }
  }
}

const tokensOf = (t: Tokens) => totalTokens({ reasoning: null, ...t })

/** The model a harness's trials are billed as; null for the fake agent, which costs nothing. */
export function harnessModel(h: Agent): string | null {
  if (h.harness === 'fake') return null
  if (h.harness === 'cursor' && h.params?.fast === 'true') return `${h.model}-fast`
  return h.model
}

/** Whether the plan has anything to price: a real agent, or a judge that isn't the fake one. */
export const needsPrices = (harnesses: Agent[], judgeModel: string | null) =>
  harnesses.some((h) => h.harness !== 'fake') || (judgeModel !== null && judgeModel !== 'fake')

type Sample = {
  usage: TokenUsage
  /** Its turns' main model calls the gateway read, which a long-prompt tier prices. */
  calls: TokenUsage[]
  /** The model its cell ran; undefined in a record from before cells named it. */
  model: string | undefined
  reported: number | undefined
  estimated: number | undefined
  key: string
  runId: string
}
type JudgeSample = { calls: number; models: string[] }

const counted = (outcome: string) => outcome === 'pass' || outcome === 'fail'

/** Past trials' usage by eval and cell, and by eval and harness, and judge calls by eval. */
function indexHistory(records: RunRecord[]) {
  const byCell = new Map<string, Sample[]>()
  const byHarness = new Map<string, Sample[]>()
  const judges = new Map<string, JudgeSample[]>()
  const push = <T>(map: Map<string, T[]>, key: string, value: T) =>
    map.set(key, [...(map.get(key) ?? []), value])
  for (const record of records) {
    for (const e of record.evals ?? []) {
      for (const a of e.trials ?? []) {
        if (!counted(a.outcome)) continue
        push(judges, e.id, {
          calls: a.judgements?.length ?? 0,
          models: (a.judgements ?? []).map((j) => j.model),
        })
        if (!a.usage) continue
        const cell = e.cells?.find((c) => c.key === a.cell)
        const sample: Sample = {
          usage: a.usage,
          calls: a.turns?.flatMap((t) => t.callUsage ?? []) ?? [],
          model: cell?.agent.model ?? undefined,
          reported: a.cost?.basis === 'reported' ? a.cost.usd : a.reportedCostUsd || undefined,
          estimated: a.cost?.basis === 'estimated' ? a.cost.usd : undefined,
          key: a.key,
          runId: record.runId,
        }
        push(byCell, `${e.id}\0${a.cell}`, sample)
        if (cell?.harness) push(byHarness, `${e.id}\0${cell.harness}`, sample)
      }
    }
  }
  return { byCell, byHarness, judges }
}

const ZERO: Range = { low: 0, high: 0 }
const scale = (r: Range, n: number): Range => ({ low: r.low * n, high: r.high * n })
const add = (a: Range, b: Range): Range => ({ low: a.low + b.low, high: a.high + b.high })
const addOrNull = (a: Range | null, b: Range | null): Range | null =>
  a && b ? add(a, b) : (a ?? b)
const scalePart = (p: CostPart, n: number): CostPart => ({
  tokens: scale(p.tokens, n),
  usd: p.usd && scale(p.usd, n),
})
const round = (r: Range | null, digits: number): Range | null =>
  r && {
    low: Math.round(r.low * 10 ** digits) / 10 ** digits,
    high: Math.round(r.high * 10 ** digits) / 10 ** digits,
  }
const roundPart = (p: CostPart): CostPart => ({
  tokens: round(p.tokens, 0) as Range,
  usd: round(p.usd, 4),
})

/** A range around past values: their middle half, never narrower than -20%/+25% of the median. */
function rangeOf(values: number[]): Range {
  const median = quantile(values, 0.5) ?? 0
  return {
    low: Math.min(quantile(values, 0.25) ?? 0, median * 0.8),
    high: Math.max(quantile(values, 0.75) ?? 0, median * 1.25),
  }
}

const mostCommon = (values: string[]) => {
  const counts = new Map<string, number>()
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
}

export type CostedTrial = { id: string; cell: Cell; harness: Agent }

/**
 * The plan's cost. `judgeModel` is the run's judge (`fake` for a fake judge, null for none): an
 * eval with no history is assumed to call it 0 or 1 times a trial; one with history, as many
 * times as its past trials did, on the model they used.
 */
export function planCost(
  trials: CostedTrial[],
  records: RunRecord[],
  judgeModel: string | null,
  prices: Prices,
): PlanCost {
  const history = indexHistory(records)
  const table = prices.table
  const cells = new Map<string, PlanCostCell>()
  const used = new Map<string, string>()
  const recorded = new Set<string>()
  const pricer = pricerOf(prices)
  const priced = (model: string) => pricer?.(model)?.price ?? null
  const judgeOf = (id: string): { part: CostPart; model: string | null } => {
    const past = history.judges.get(id)
    const calls = past?.length
      ? (quantile(
          past.map((j) => j.calls),
          0.5,
        ) ?? 0)
      : null
    const model = past?.length ? mostCommon(past.flatMap((j) => j.models)) : judgeModel
    if (calls === 0 || !model || model === 'fake') {
      return { part: { tokens: ZERO, usd: table && ZERO }, model: null }
    }
    const price = priced(model)
    const { low, high } = TYPICAL_JUDGE_CALL
    const call: CostPart = {
      tokens: { low: tokensOf(low), high: tokensOf(high) },
      usd: price && { low: usdOf(low, price), high: usdOf(high, price) },
    }
    if (calls !== null) return { part: scalePart(call, calls), model }
    return {
      part: {
        tokens: { low: 0, high: call.tokens.high },
        usd: call.usd && { low: 0, high: call.usd.high },
      },
      model,
    }
  }
  for (const { id, cell, harness } of trials) {
    const key = `${id}\0${cell.key}`
    let c = cells.get(key)
    if (!c) {
      const model = harnessModel(harness)
      const samples = history.byCell.get(key) ?? history.byHarness.get(`${id}\0${cell.harness}`)
      const basis: CostBasis = !model ? 'free' : samples?.length ? 'history' : 'typical'
      const listing = model ? pricer?.(model) : null
      const price = listing?.price ?? null
      let agent: CostPart = { tokens: ZERO, usd: table && ZERO }
      if (basis === 'history' && samples) {
        const own: string[] = []
        const usds = samples.map((s) => {
          const id = `${s.runId}\0${s.key}`
          used.set(id, s.runId)
          const same = harness.harness !== 'fake' && s.model === harness.model
          const reported = same ? s.reported : undefined
          const listed = price ? tieredUsd(s.usage, price, listing?.tiers, s.calls) : undefined
          const estimated = same ? s.estimated : undefined
          if (reported !== undefined || (listed === undefined && estimated !== undefined)) {
            own.push(id)
          }
          return reported ?? listed ?? estimated ?? null
        })
        const usd = table && usds.every((n) => n !== null) ? rangeOf(usds) : null
        if (usd) for (const id of own) recorded.add(id)
        agent = { tokens: rangeOf(samples.map((s) => totalTokens(s.usage))), usd }
      } else if (basis === 'typical') {
        const { low, high } = TYPICAL_TRIAL
        agent = {
          tokens: { low: tokensOf(low), high: tokensOf(high) },
          usd: price && { low: usdOf(low, price), high: usdOf(high, price) },
        }
      }
      const judge = judgeOf(id)
      c = {
        eval: id,
        cell: cell.key,
        model,
        judgeModel: judge.model,
        trials: 0,
        basis,
        samples: basis === 'history' ? (samples?.length ?? 0) : 0,
        agent,
        judge: judge.part,
      }
      cells.set(key, c)
    }
    c.trials++
  }
  const list = [...cells.values()].map((c) => ({
    ...c,
    agent: scalePart(c.agent, c.trials),
    judge: scalePart(c.judge, c.trials),
  }))
  const sum = (part: (c: PlanCostCell) => CostPart): CostPart => ({
    tokens: list.reduce((t, c) => add(t, part(c).tokens), ZERO),
    usd: list.reduce<Range | null>((t, c) => addOrNull(t, part(c).usd), null),
  })
  const agent = sum((c) => c.agent)
  const judge = sum((c) => c.judge)
  const unpricedTokens = list.reduce(
    (t, c) => add(add(t, c.agent.usd ? ZERO : c.agent.tokens), c.judge.usd ? ZERO : c.judge.tokens),
    ZERO,
  )
  const unpriced = new Map<string, Range>()
  const leftOut = (model: string | null, part: CostPart) => {
    if (table && model && !part.usd && part.tokens.high > 0) {
      unpriced.set(model, add(unpriced.get(model) ?? ZERO, part.tokens))
    }
  }
  for (const c of list) {
    leftOut(c.model, c.agent)
    leftOut(c.judgeModel, c.judge)
  }
  const tally: Record<CostBasis, number> = { history: 0, typical: 0, free: 0 }
  for (const c of list) tally[c.basis] += c.trials
  const usd = addOrNull(agent.usd, judge.usd)
  return {
    tokens: round(add(agent.tokens, judge.tokens), 0) as Range,
    usd: usd && (usd.high > 0 || unpricedTokens.high === 0) ? round(usd, 4) : null,
    agent: roundPart(agent),
    judge: roundPart(judge),
    unpricedTokens: round(unpricedTokens, 0) as Range,
    trials: tally,
    pastRuns: new Set(used.values()).size,
    pastTrials: used.size,
    recordedTrials: recorded.size,
    unpriced: [...unpriced]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([model, tokens]) => ({ model, tokens: round(tokens, 0) as Range })),
    prices: prices.table ? { modelsDev: prices.modelsDev, file: prices.file } : { why: prices.why },
    cells: list.map((c) => ({ ...c, agent: roundPart(c.agent), judge: roundPart(c.judge) })),
  }
}

/** `$0.40–2.10`, `$12–40`, `up to $0.02`, `under $0.01`: the low end rounded down, the high end up. */
export function formatUsdRange({ low, high }: Range): string {
  if (high < 0.01) return 'under $0.01'
  const digits = high < 10 ? 2 : 0
  const at = (n: number, round: (n: number) => number) => {
    const v = round(n * 10 ** digits) / 10 ** digits
    return digits ? v.toFixed(digits) : v.toLocaleString('en-US')
  }
  const [lo, hi] = [at(low, Math.floor), at(high, Math.ceil)]
  if (Number(lo) === 0) return `up to $${hi}`
  return lo === hi ? `about $${hi}` : `$${lo}–${hi}`
}

/** `0.6–4.2M tokens`, `120–900k tokens`, `up to 62k tokens`. */
export function formatTokenRange({ low, high }: Range): string {
  const [unit, div] = high >= 1e6 ? ['M', 1e6] : ['k', 1e3]
  const digits = unit === 'M' && high < 10e6 ? 1 : 0
  const at = (n: number, round: (n: number) => number) =>
    (round((n / div) * 10 ** digits) / 10 ** digits).toFixed(digits)
  const [lo, hi] = [at(low, Math.floor), at(high, Math.ceil)]
  if (Number(lo) === 0) return `up to ${hi}${unit} tokens`
  return lo === hi ? `about ${hi}${unit} tokens` : `${lo}–${hi}${unit} tokens`
}

/**
 * `models.dev list prices`, `models.dev list prices of 2026-10-20 (offline)` from an old copy
 * (`(models.dev answered HTTP 500)` when it was reached), `prices.json over models.dev list
 * prices` with a `REEVAL_PRICES` file, or `prices.json (models.dev unreachable, …)` when it's the
 * file alone.
 */
function priceLabel({ modelsDev, file }: { modelsDev: ModelsDev; file: string | null }) {
  if (!('fetchedAt' in modelsDev)) return `${file} (${modelsDev.why})`
  const why =
    modelsDev.stale && (modelsDev.why === 'unreachable' ? 'offline' : `models.dev ${modelsDev.why}`)
  const list = `models.dev list prices${why ? ` of ${modelsDev.fetchedAt.slice(0, 10)} (${why})` : ''}`
  return file ? `${file} over ${list}` : list
}

/** What a partly priced estimate's dollars cover: `judge only`, `claude-sonnet-5, judge`. */
function covered(c: PlanCost): string {
  const agents = [
    ...new Set(
      c.cells.filter((x) => x.model && x.agent.usd && x.agent.tokens.high > 0).map((x) => x.model),
    ),
  ]
  const judged = c.cells.some((x) => x.judge.usd && x.judge.tokens.high > 0)
  if (!agents.length) return 'judge only'
  return judged ? `${agents.join(', ')}, judge` : `${agents.join(', ')} only`
}

/**
 * `cost  estimated $3.10–8.40 at models.dev list prices, judge included · from 4 past runs`; with
 * models it has no price for, `$0.06 priced (judge only) at …; composer-2.5: 0.3–2.1M tokens, no
 * list price`; or tokens alone without prices. Null when every trial is the fake agent's, which
 * costs nothing.
 */
export function costLine(c: PlanCost): string | null {
  if (c.tokens.high === 0 && (c.usd === null || c.usd.high === 0)) return null
  const judged = c.judge.tokens.high > 0 ? ', judge included' : ''
  const parts: string[] = []
  if (c.usd && !('why' in c.prices)) {
    const usd = formatUsdRange(c.usd)
    const label = priceLabel(c.prices)
    if (c.unpricedTokens.high === 0) {
      parts.push(`estimated ${usd} at ${label}${judged}`)
    } else {
      const left = c.unpriced.map((u) => `${u.model}: ${formatTokenRange(u.tokens)}`).join(', ')
      parts.push(`${usd} priced (${covered(c)}) at ${label}; ${left}, no list price`)
    }
  } else {
    parts.push(`estimated ${formatTokenRange(c.tokens)}${judged}`)
    parts.push(
      'why' in c.prices
        ? `no prices: ${c.prices.why}`
        : `no list price for ${c.unpriced.map((u) => u.model).join(', ')}`,
    )
  }
  const { history, typical } = c.trials
  const runs = plural(c.pastRuns, 'past run')
  const own = c.recordedTrials
    ? ` (${plural(c.recordedTrials, 'past trial')} at ${c.recordedTrials === 1 ? 'its' : 'their'} recorded cost)`
    : ''
  if (typical === 0 && history > 0) parts.push(`from ${runs}${own}`)
  else if (history === 0) parts.push('no history, rough')
  else parts.push(`${history} of ${history + typical} trials from ${runs}${own}, the rest rough`)
  return `cost  ${parts.join(' · ')}`
}
