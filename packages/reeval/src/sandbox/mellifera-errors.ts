// Mellifera failures as reeval sentences: stable codes and fetch causes, no operator internals.

import { MelliferaRequestError } from './mellifera-sdk/index.ts'
import { KeyEnvelopeError } from './mellifera-sdk/key-envelope.ts'

/** Minted `service` keys without an explicit cap store this concurrent-grant default on the core. */
export const MELLIFERA_DEFAULT_SERVICE_MAX_CONCURRENT = 32

/** Roles that may call the global-only pool wait API. */
export const MELLIFERA_POOL_ROLES = new Set(['service', 'ci', 'admin'])

/** Walk `error.cause` for a Node system code (ENOTFOUND, ECONNREFUSED, …). */
export function fetchCauseCode(error: unknown): string | null {
  let current: unknown = error
  for (let i = 0; i < 6 && current; i++) {
    if (current && typeof current === 'object' && 'code' in current) {
      const code = (current as { code?: unknown }).code
      if (typeof code === 'string' && code && code !== 'ERR_INVALID_URL') return code
    }
    current =
      current && typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined
  }
  return null
}

/** One short phrase for a dial/TLS failure, or null when there's nothing useful. */
export function fetchCausePhrase(error: unknown): string | null {
  const code = fetchCauseCode(error)
  if (!code) return null
  if (code === 'ENOTFOUND') return 'ENOTFOUND (DNS lookup failed)'
  if (code === 'ECONNREFUSED') return 'ECONNREFUSED (connection refused)'
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return `${code} (timed out)`
  if (code === 'CERT_HAS_EXPIRED' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    return `${code} (TLS certificate)`
  }
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return `${code} (TLS name mismatch)`
  if (/pin|PIN|certificate|CERT|TLS/i.test(code) || /pin|certificate/i.test(String(error))) {
    return `${code} (TLS pin or certificate)`
  }
  return code
}

/**
 * Map a Mellifera pool/API refusal to one actionable sentence in reeval's voice. Never names
 * operator host env vars (`MELLIFERA_TRUST_*` and kin). "Global wait API" / "global core" are
 * product wording; avoid "the global" as a bare noun for an operator process.
 */
export function melliferaCodeMessage(
  code: string,
  extras?: { maxConcurrentGrants?: number; detail?: string; origin?: string },
): string {
  const origin = extras?.origin
  const at = origin ? ` at ${origin}` : ''
  switch (code) {
    case 'role-denied':
      return "this Mellifera key's role can't reserve from the pool: ask for a service key"
    case 'limit-exceeded': {
      const cap = extras?.maxConcurrentGrants
      if (typeof cap === 'number' && Number.isFinite(cap)) {
        return `this Mellifera key is at its concurrent grant limit (${cap}): wait for a grant to free, or ask for a higher cap`
      }
      return `this Mellifera key is at its concurrent grant limit (minted service keys default to ${MELLIFERA_DEFAULT_SERVICE_MAX_CONCURRENT}): wait for a grant to free, or ask for a higher cap`
    }
    case 'requester-key-required':
      return 'Mellifera needs a requester SSH key fingerprint to bind the bastion: set MELLIFERA_REQUESTER_KEY to a private key, or let mellifera() generate one in the host cache'
    case 'bastion-unavailable':
      return `Mellifera's bastion${at} is unavailable; ask your Mellifera operator, or try again later`
    case 'repo-not-allowed':
      return "this Mellifera key can't reserve for that repository: use a service key, or ask for a ci key that allows the repo"
    case 'admission-deadline':
      return 'Mellifera did not place a grant before the wait deadline; try again, or raise concurrency only after capacity frees'
    case 'unavailable':
      return extras?.detail && /needs? a global/i.test(extras.detail)
        ? 'Mellifera pool waits need the global wait API; point MELLIFERA_BASE_URL (or the mlf1 envelope) at the global core'
        : `Mellifera${at} is unavailable${extras?.detail ? ` (${extras.detail})` : ''}`
    case 'trust-not-configured':
    case 'trust-material-invalid':
      return `Mellifera${at} refused the request (${code}): ask your Mellifera operator`
    default:
      return extras?.detail
        ? `Mellifera refused the request (${code}: ${extras.detail})`
        : `Mellifera refused the request (${code})`
  }
}

/** User-facing sentence for any Mellifera failure a run or doctor can hit. */
export function melliferaErrorMessage(
  error: unknown,
  extras?: { origin?: string; doing?: string },
): string {
  if (error instanceof KeyEnvelopeError) {
    return `mellifera() ${error.message}`
  }
  if (error instanceof MelliferaRequestError) {
    return melliferaCodeMessage(error.code, {
      maxConcurrentGrants: error.maxConcurrentGrants,
      detail: error.message.replace(/^\d+\s+\S+:\s*/, ''),
      origin: extras?.origin,
    })
  }
  const phrase = fetchCausePhrase(error)
  const doing = extras?.doing ?? 'reach Mellifera'
  const origin = extras?.origin
  const where = origin ? ` at ${origin}` : ''
  if (phrase) return `couldn't ${doing}${where} (${phrase})`
  const why = error instanceof Error ? error.message : String(error)
  return `couldn't ${doing}${where} (${why})`
}
