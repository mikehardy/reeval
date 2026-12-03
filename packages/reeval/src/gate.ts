// Eval-level CI gates as plain data, plus resolution and labels. Browser-safe so `src/view/`
// shares the same gate formatting and resolution rules as the planner and history assembler.
import type { Gate, GateOption, LiftGate, NonCompareGate, ResolvedGate } from './types.ts'

/** Every counted trial (of variant cells in a `compare` eval) must pass. */
export const allPass = (): NonCompareGate => ({ kind: 'all-pass' })

/** At least one counted trial (of each variant cell in a `compare` eval) must pass. */
export const anyPass = (): NonCompareGate => ({ kind: 'any-pass' })

/** Pass rate (`pass / counted`) must be at least `rate` (0 to 1). */
export const passRate = (rate: number): NonCompareGate => ({ kind: 'pass-rate', rate })

/**
 * 95% Newcombe-Wilson CI lower bound of lift vs baseline must beat `min` (`low > 0` when `min`
 * is `0`, `low >= min` when `min > 0`). Only valid on `compare` evals.
 */
export const minLift = (min = 0): LiftGate => ({ kind: 'min-lift', min })

/** Normalize a `Gate | readonly Gate[] | false | undefined` option into a flat gate list. */
export function normalizeGateList(gate: GateOption | undefined): Gate[] {
  if (gate === undefined || gate === false) return []
  return Array.isArray(gate) ? [...gate] : [gate as Gate]
}

/** Human-readable helper form: `allPass()`, `anyPass()`, `passRate(0.9)`, `minLift(0.2)`. */
export function gateLabel(gate: Gate): string {
  switch (gate.kind) {
    case 'all-pass':
      return 'allPass()'
    case 'any-pass':
      return 'anyPass()'
    case 'pass-rate':
      return `passRate(${gate.rate})`
    case 'min-lift':
      return gate.min === 0 ? 'minLift()' : `minLift(${gate.min})`
  }
}

/** Join a list of gates with ` · `, or `'report-only'` when empty. */
export function gatesLabel(gates: readonly Gate[]): string {
  return gates.length ? gates.map(gateLabel).join(' · ') : 'report-only'
}

/**
 * Merge eval-level and suite-level gates:
 * - `suiteGate === false`: disables all gating (`gated: false`, `gates: []`).
 * - `suiteGate === undefined`: keeps the eval's gates (`source: 'eval'`).
 * - `suiteGate` set: appends suite gates (`source: 'suite'`) to eval gates (AND semantics).
 * When `compareStripped` is true, any `minLift` gates are dropped and reported in `droppedMinLift`.
 */
export function resolveEvalGates(
  evalGate: GateOption | undefined,
  suiteGate: GateOption | undefined,
  options: { compareStripped?: boolean } = {},
): { gated: boolean; gates: ResolvedGate[]; droppedMinLift: boolean } {
  if (suiteGate === false) {
    return { gated: false, gates: [], droppedMinLift: false }
  }
  const combined: ResolvedGate[] = [
    ...normalizeGateList(evalGate).map((g) => ({ ...g, source: 'eval' as const })),
    ...normalizeGateList(suiteGate).map((g) => ({ ...g, source: 'suite' as const })),
  ]
  if (options.compareStripped) {
    const kept = combined.filter((g) => g.kind !== 'min-lift')
    return {
      gated: kept.length > 0,
      gates: kept,
      droppedMinLift: kept.length < combined.length,
    }
  }
  return { gated: combined.length > 0, gates: combined, droppedMinLift: false }
}
