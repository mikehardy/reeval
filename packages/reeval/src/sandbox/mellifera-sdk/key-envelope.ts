// mlf1 key envelopes: decode payload (origin, federation id, SPKI pins) and the bearer secret.
// Kept next to the Mellifera client so reeval does not import mellifera-config.
import { createHash, type KeyObject, timingSafeEqual, X509Certificate } from 'node:crypto'

export const KEY_ENVELOPE_VERSION = 'mlf1'

export type KeyEnvelopeErrorCode =
  | 'key-malformed'
  | 'key-check-failed'
  | 'key-version-unsupported'
  | 'key-payload-invalid'

/** Messages name the segment or field; they never contain key material. */
export class KeyEnvelopeError extends Error {
  readonly code: KeyEnvelopeErrorCode

  constructor(code: KeyEnvelopeErrorCode, message: string) {
    super(message)
    this.name = 'KeyEnvelopeError'
    this.code = code
  }
}

/** Payload v1 of `mlf1.<payload>.<secret>.<check>`. */
export interface KeyEnvelopePayload {
  v: 1
  /** Global origin: `https://<host>[:port]`, or `http://` on a loopback host with no pins. */
  u: string
  /** federationId */
  f: string
  /** CA SPKI pins, `sha256//<base64>`. */
  p: string[]
  /** Principal id (display and trust cross-check only). */
  i?: string
}

export interface DecodedKeyEnvelope {
  payload: KeyEnvelopePayload
  /** The bearer. */
  secret: string
}

const VERSION_RE = /^mlf[0-9]+$/
const ENVELOPE_PREFIX_RE = /^mlf[0-9]+\./
const B64URL_RE = /^[A-Za-z0-9_-]+$/
const SECRET_RE = /^[0-9a-f]{64}$/
const CHECK_RE = /^[A-Za-z0-9_-]{8}$/
const SPKI_PIN_RE = /^sha256\/\/[A-Za-z0-9+/]{43}=$/
/** Mellifera federation ids: safe as a single cache-directory name. */
const FEDERATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost'])

function compactKey(raw: string): string {
  return raw.replace(/[ \t\r\n]+/g, '')
}

function timingSafeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

function malformed(message: string): KeyEnvelopeError {
  return new KeyEnvelopeError('key-malformed', message)
}

function payloadInvalid(message: string): KeyEnvelopeError {
  return new KeyEnvelopeError('key-payload-invalid', message)
}

/** First 8 chars of base64url(sha256("<version>.<payload>.<secret>")). Not a MAC. */
export function computeKeyCheck(version: string, payload: string, secret: string): string {
  return createHash('sha256')
    .update(`${version}.${payload}.${secret}`, 'utf8')
    .digest('base64url')
    .slice(0, 8)
}

/** True when the value has an `mlf<N>.` prefix. A raw 64-hex bearer never does. */
export function looksLikeKeyEnvelope(raw: string): boolean {
  return ENVELOPE_PREFIX_RE.test(compactKey(raw))
}

export function isSpkiPin(value: unknown): value is string {
  return typeof value === 'string' && SPKI_PIN_RE.test(value)
}

function validateKeyOrigin(u: unknown): { url: string; https: boolean } {
  if (typeof u !== 'string' || !u) {
    throw payloadInvalid('payload u must be a non-empty string')
  }
  let parsed: URL
  try {
    parsed = new URL(u)
  } catch {
    throw payloadInvalid('payload u is not a URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw payloadInvalid('payload u must be https://host[:port]')
  }
  if (parsed.username || parsed.password) {
    throw payloadInvalid('payload u must not carry userinfo')
  }
  if (parsed.origin !== u) {
    throw payloadInvalid(
      'payload u must be a bare lowercase origin: no path, query, fragment, trailing slash or default port',
    )
  }
  const https = parsed.protocol === 'https:'
  if (!https && !LOOPBACK_HOSTS.has(parsed.hostname.replace(/^\[(.*)\]$/, '$1'))) {
    throw payloadInvalid('payload u may use http:// only on a loopback host')
  }
  return { url: u, https }
}

/** Validate a decoded payload object. Unknown fields are ignored and dropped. */
export function parseKeyPayload(value: unknown): KeyEnvelopePayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw payloadInvalid('payload must be a JSON object')
  }
  const o = value as Record<string, unknown>
  if (o.v !== 1) throw payloadInvalid('payload v must be 1')
  const { url, https } = validateKeyOrigin(o.u)
  if (typeof o.f !== 'string' || !o.f.trim() || o.f !== o.f.trim()) {
    throw payloadInvalid('payload f (federationId) must be a non-empty trimmed string')
  }
  if (!FEDERATION_ID_RE.test(o.f)) {
    throw payloadInvalid('payload f (federationId) must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
  }
  if (!Array.isArray(o.p) || !o.p.every(isSpkiPin)) {
    throw payloadInvalid('payload p must be an array of sha256//<base64> SPKI pins')
  }
  const pins = o.p as string[]
  if (https && pins.length === 0) {
    throw payloadInvalid('payload p needs at least one pin for an https origin')
  }
  if (!https && pins.length > 0) {
    throw payloadInvalid('payload p must be empty for an http loopback origin')
  }
  if (o.i !== undefined && (typeof o.i !== 'string' || !o.i.trim() || o.i !== o.i.trim())) {
    throw payloadInvalid('payload i must be a non-empty trimmed string when present')
  }
  const payload: KeyEnvelopePayload = { v: 1, u: url, f: o.f, p: [...pins] }
  if (o.i !== undefined) payload.i = o.i as string
  return payload
}

/** Full parse: shape, charsets, check, then decode and validate. */
export function decodeKeyEnvelope(raw: string): DecodedKeyEnvelope {
  const parts = compactKey(raw).split('.')
  if (VERSION_RE.test(parts[0] ?? '') && parts[0] !== KEY_ENVELOPE_VERSION) {
    throw new KeyEnvelopeError(
      'key-version-unsupported',
      `key version ${parts[0]} is not supported (expected ${KEY_ENVELOPE_VERSION})`,
    )
  }
  if (parts.length !== 4) {
    throw malformed(`key must have 4 dot-separated segments, got ${parts.length}`)
  }
  const [version, payload, secret, check] = parts as [string, string, string, string]
  if (version !== KEY_ENVELOPE_VERSION) {
    throw malformed(`key must start with ${KEY_ENVELOPE_VERSION}.`)
  }
  if (!B64URL_RE.test(payload)) throw malformed('key payload segment must be base64url')
  if (!SECRET_RE.test(secret)) throw malformed('key secret segment must be 64 lowercase hex')
  if (!CHECK_RE.test(check)) throw malformed('key check segment must be 8 base64url characters')
  if (!timingSafeEqualString(computeKeyCheck(version, payload, secret), check)) {
    throw new KeyEnvelopeError('key-check-failed', 'key check does not match: copy the key again')
  }
  let json: unknown
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(payload, 'base64url'))
    json = JSON.parse(text)
  } catch {
    throw payloadInvalid('payload is not base64url-encoded UTF-8 JSON')
  }
  return { payload: parseKeyPayload(json), secret }
}

/**
 * Build `mlf1.<payload>.<secret>.<check>`. The payload is compact `JSON.stringify` output
 * in field order v, u, f, i, p.
 */
export function encodeKeyEnvelope(input: {
  url: string
  federationId: string
  pins: readonly string[]
  id?: string
  secret: string
}): string {
  if (!SECRET_RE.test(input.secret)) throw malformed('secret must be 64 lowercase hex')
  const candidate: Record<string, unknown> = { v: 1, u: input.url, f: input.federationId }
  if (input.id !== undefined) candidate.i = input.id
  candidate.p = [...input.pins]
  parseKeyPayload(candidate)
  const payload = Buffer.from(JSON.stringify(candidate), 'utf8').toString('base64url')
  return `${KEY_ENVELOPE_VERSION}.${payload}.${input.secret}.${computeKeyCheck(KEY_ENVELOPE_VERSION, payload, input.secret)}`
}

/** `sha256//<base64>` of a public key's DER SubjectPublicKeyInfo. */
export function spkiPinFromPublicKey(key: KeyObject): string {
  const der = key.export({ type: 'spki', format: 'der' })
  return `sha256//${createHash('sha256').update(der).digest('base64')}`
}

/** SPKI pin of a certificate given as PEM text, DER bytes, or a parsed `X509Certificate`. */
export function spkiPinFromCertificate(cert: string | Buffer | X509Certificate): string {
  const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert)
  return spkiPinFromPublicKey(x509.publicKey)
}
