// Each turn, trial, judge call, cell and run's cost in a record. A cost the harness or gateway
// reported wins, unless it's $0, which a harness says for a model it has no price for; else reeval
// estimates the tokens at list prices (prices.ts) and says so. A model
// with no price gets no cost, never $0, and a sum counts what it left out in `unpriced`.
import { type Pricer, pricerOf, tieredUsd } from '../cost.ts'
import { loadPrices, type Prices } from '../prices.ts'
import type { CostTotal, CostUsd, TokenUsage } from '../types.ts'
import { totalTokens } from '../usage.ts'
import { sumCosts } from '../view/cost.ts'
import { cellMetrics } from '../view/gate.ts'
import type { JudgmentRecord, RunRecord, TrialRecord } from './types.ts'

const used = (u: TokenUsage | null | undefined): u is TokenUsage => !!u && totalTokens(u) > 0
const micro = (usd: number) => Math.round(usd * 1e6) / 1e6

/**
 * The tokens at the model's price, plus what each of `calls` (its requests' own tokens, where
 * they're known) costs over that at the long-prompt tier its prompt reaches.
 */
function estimate(
  usage: TokenUsage | null | undefined,
  model: string | null | undefined,
  pricer: Pricer | null,
  calls: readonly TokenUsage[] = [],
): CostUsd | undefined {
  if (!used(usage) || !model || !pricer) return undefined
  const priced = pricer(model)
  if (!priced) return undefined
  const usd = tieredUsd(usage, priced.price, priced.tiers, calls)
  return { usd: micro(usd), basis: 'estimated', source: priced.source }
}

/** A turn's cost: the one reported, else its tokens estimated at `model`'s price. */
export const turnCost = (
  t: Pick<TrialRecord['turns'][number], 'cost' | 'usage' | 'model' | 'callUsage'>,
  model: string | null | undefined,
  pricer: Pricer | null,
): CostUsd | undefined => t.cost ?? estimate(t.usage, t.model ?? model, pricer, t.callUsage)

/** Whether some turn used tokens and has no cost. */
export const unpricedTurns = (
  turns: readonly Pick<TrialRecord['turns'][number], 'cost' | 'usage'>[],
) => turns.some((t) => !t.cost && used(t.usage))

/** The turns' costs as the trial's, unless some turn that used tokens has none. */
function trialCost(a: TrialRecord): CostUsd | undefined {
  if (a.cost) return a.cost
  if (a.reportedCostUsd) {
    return { usd: a.reportedCostUsd, basis: 'reported', source: 'openrouter' }
  }
  const total = sumCosts(a.turns.map((t) => ({ cost: t.cost, used: used(t.usage) })))
  if (!total || total.unpriced) return undefined
  return total
}

type JudgeCall = Pick<JudgmentRecord, 'cost' | 'costUsd' | 'usage' | 'model' | 'resolvedModel'>

/** A judge grader's calls, which count toward the trial's judge cost. */
const graderCalls = (a: TrialRecord): JudgeCall[] =>
  (a.grades ?? []).flatMap((g) => g.judge?.calls ?? [])

const judgeCalls = (a: TrialRecord): JudgeCall[] => [...a.judgements, ...graderCalls(a)]

function judgmentCost(j: JudgeCall, pricer: Pricer | null): CostUsd | undefined {
  if (j.cost) return j.cost
  if (j.costUsd) return { usd: j.costUsd, basis: 'reported', source: 'openrouter' }
  return estimate(j.usage, j.resolvedModel ?? j.model, pricer, j.usage ? [j.usage] : [])
}

/** Whether pricing the record needs prices: some turn or judge call used tokens with no cost. */
export function needsPricing(record: RunRecord): boolean {
  return record.evals.some((e) =>
    e.trials.some(
      (a) =>
        unpricedTurns(a.turns) || judgeCalls(a).some((j) => !j.cost && !j.costUsd && used(j.usage)),
    ),
  )
}

/** The record with every cost it can have. */
export function priceRecord(record: RunRecord, pricer: Pricer | null): RunRecord {
  const trials: TrialRecord[] = []
  const evals = record.evals.map((e) => {
    const models = new Map(e.cells.map((c) => [c.key, c.agent.model]))
    const priced = e.trials.map((a) => {
      const turns = a.turns.map((t) => {
        const cost = turnCost(t, models.get(a.cell), pricer)
        return cost ? { ...t, cost } : t
      })
      const judgments = a.judgements.map((j) => {
        const cost = judgmentCost(j, pricer)
        return cost ? { ...j, cost } : j
      })
      const grades = a.grades?.map((g) => {
        if (!g.judge?.calls) return g
        const calls = g.judge.calls.map((c) => {
          const cost = judgmentCost(c, pricer)
          return cost ? { ...c, cost } : c
        })
        return { ...g, judge: { ...g.judge, calls } }
      })
      const withTurns = { ...a, turns, judgements: judgments, ...(grades ? { grades } : {}) }
      const cost = trialCost(withTurns)
      const out = cost ? { ...withTurns, cost } : withTurns
      trials.push(out)
      return out
    })
    const cells = e.cells.map((c) => {
      const mine = priced.filter((a) => a.cell === c.key)
      const cost = totals(mine)
      const metrics = cellMetrics(mine, cost)
      return { ...c, ...(cost ? { cost } : {}), metrics }
    })
    return { ...e, trials: priced, cells }
  })
  const run = totals(trials)
  return {
    ...record,
    evals,
    cost: {
      ...record.cost,
      ...(run?.agent ? { agentUsd: run.agent } : {}),
      ...(run?.judge ? { judgeUsd: run.judge } : {}),
    },
  }
}

function totals(trials: TrialRecord[]): { agent?: CostTotal; judge?: CostTotal } | undefined {
  const agent = sumCosts(trials.map((a) => ({ cost: a.cost, used: used(a.usage) })))
  const judge = sumCosts(
    trials.flatMap((a) => judgeCalls(a).map((j) => ({ cost: j.cost, used: used(j.usage) }))),
  )
  if (!agent && !judge) return undefined
  return { ...(agent ? { agent } : {}), ...(judge ? { judge } : {}) }
}

/**
 * The record priced at the prices loaded now, which it loads only when some part has tokens and
 * no reported cost. Prices that can't be loaded leave those parts without a cost.
 */
export async function withCosts(record: RunRecord, env = process.env): Promise<RunRecord> {
  if (!needsPricing(record)) return priceRecord(record, null)
  let prices: Prices
  try {
    prices = await loadPrices(env)
  } catch (error) {
    process.stderr.write(`warning: no cost estimates: ${(error as Error).message}\n`)
    return priceRecord(record, null)
  }
  return priceRecord(record, pricerOf(prices))
}
