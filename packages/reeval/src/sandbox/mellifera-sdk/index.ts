// Mellifera's pool HTTP API, as its own directory so a provider can import it
// as the `@mellifera/sdk` boundary. This directory imports nothing from reeval.
// The bearer key is an argument to `fromKey` and is never read from the environment.

import { heldRequestTimeoutMs, type MelliferaRequestInit } from './pinned-tls.ts'

const CHECK_IN_MARGIN_MS = 5_000
const CHECK_IN_PAUSE_MS = 200
/** Limit-wait backoff: first retry step, doubling per attempt up to the cap. */
const LIMIT_WAIT_FIRST_STEP_MS = 2_000
const LIMIT_WAIT_MAX_STEP_MS = 30_000
/** A server `Retry-After` replaces the step, clamped to [1 s, the cap]. */
const LIMIT_WAIT_MIN_RETRY_AFTER_MS = 1_000

/**
 * Socket timeout for enqueue / check-in / claim. `deadlineMs` is the absolute
 * admission cutoff (waitMs + check-in margin); the held bound uses the remaining
 * waitMs the way Mellifera's CLI does.
 */
function heldSocketTimeoutMs(deadlineMs: number | null): number {
  if (deadlineMs === null) return heldRequestTimeoutMs(undefined)
  return heldRequestTimeoutMs(Math.max(0, deadlineMs - CHECK_IN_MARGIN_MS - Date.now()))
}

const PLACEMENTS = ['slot', 'host', 'pool'] as const

export type Placement = (typeof PLACEMENTS)[number]

/** A client from `fromKey`. The bearer key is not a field of this object. */
export type MelliferaClient = {
  readonly baseUrl: string
}

export type MelliferaClientOptions = {
  /** Core origin the caller passes in. This module has no default. */
  baseUrl: string
  /** Replaces global `fetch`. Tests pass a mock. */
  fetch?: typeof fetch
  /**
   * Called after each successful renew. A provider writes its debug line from
   * this; this module writes no debug log.
   */
  onRenew?: (renewed: Renewed) => void
}

export type ReserveRequires = {
  arch?: 'arm64' | 'x86_64'
  os?: string
  image?: string
  size?: 'S' | 'M' | 'L'
  xcode?: string[]
}

export type ReserveInput = {
  kinds: readonly string[]
  ttlMs: number
  requesterKeyFingerprint: string
  /** Soft placement filters; sent as `requires` on `POST /v1/pool/waits` when set. */
  requires?: ReserveRequires
  /**
   * Admission deadline, sent as `waitMs` only when set. A short one fail-fasts
   * while admission still expects the default window, so the default omits it.
   * Without one, check-ins continue until the grant is ready, the wait fails, or
   * {@link signal} aborts.
   */
  waitMs?: number
  /** Stops the wait when aborted; the wait is canceled best-effort. */
  signal?: AbortSignal
  /** When false, a claim does not start the renew heartbeat until `resumeHolderHeartbeat`. */
  heartbeat?: boolean
}

export type Reservation = {
  grantId: string
  connectUrl: string | null
  expiresAt?: string
  holderTtlMs: number
  placement?: Placement
  /** Stops the renew heartbeat for this grant without releasing it. */
  stop: () => void
}

export type Extension = {
  grantId: string
  expiresAt: string
  capped: boolean
}

export type Renewed = {
  grantId: string
  renewedAt: string
  renewBy: string
  holderTtlMs: number
  expiresAt?: string
}

export type UsageRelease = {
  grantId?: string
  holder?: string
  reason?: string
  effect?: string
  path?: string
  caller?: { principal?: string; role?: string }
}

export type Usage = {
  releases: UsageRelease[]
}

type ClientState = {
  key: string
  baseUrl: string
  fetch: typeof fetch
  onRenew?: (renewed: Renewed) => void
  claims: Map<string, StoredClaim>
  beats: Map<string, Heartbeat>
}

type StoredClaim = {
  grantId: string
  connectUrl: string | null
  expiresAt?: string
  holderTtlMs: number
  placement?: Placement
}

type Heartbeat = {
  stopped: boolean
  timer?: ReturnType<typeof setInterval>
}

/** A non-2xx Mellifera pool/status response with its stable `error` code. */
export class MelliferaRequestError extends Error {
  readonly status: number
  readonly code: string
  readonly retryAfterMs?: number
  /** Principal grant cap from the error body, when the core sent a finite one. */
  readonly maxConcurrentGrants?: number
  constructor(
    status: number,
    code: string,
    detail: string,
    extras?: { retryAfterMs?: number; maxConcurrentGrants?: number },
  ) {
    super(`${status} ${code}: ${detail}`)
    this.name = 'MelliferaRequestError'
    this.status = status
    this.code = code
    if (extras?.retryAfterMs !== undefined) this.retryAfterMs = extras.retryAfterMs
    if (extras?.maxConcurrentGrants !== undefined) {
      this.maxConcurrentGrants = extras.maxConcurrentGrants
    }
  }
}

const CLIENTS = new WeakMap<MelliferaClient, ClientState>()

/** A client that sends `key` as the bearer on every pool call. */
export function fromKey(key: string, options: MelliferaClientOptions): MelliferaClient {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new Error('a bearer key is required')
  }
  if (options.baseUrl.trim() === '') throw new Error('a base URL is required')
  const client: MelliferaClient = { baseUrl: options.baseUrl }
  CLIENTS.set(client, {
    key,
    baseUrl: options.baseUrl,
    fetch: options.fetch ?? globalThis.fetch,
    onRenew: options.onRenew,
    claims: new Map(),
    beats: new Map(),
  })
  return client
}

/**
 * Socketless pool wait: enqueue, check in, then claim. Starts a renew heartbeat
 * at `holderTtlMs / 3` from the claim response.
 */
export async function reserve(client: MelliferaClient, input: ReserveInput): Promise<Reservation> {
  const state = stateOf(client)
  input.signal?.throwIfAborted()
  const body: Record<string, unknown> = {
    kinds: [...input.kinds],
    ttlMs: input.ttlMs,
    requesterKeyFingerprint: input.requesterKeyFingerprint,
  }
  if (input.requires && Object.keys(input.requires).length > 0) {
    body.requires = { ...input.requires }
  }
  if (typeof input.waitMs === 'number') body.waitMs = input.waitMs
  // Shared with check-in and claim so a waitMs deadline covers the limit wait too.
  const deadlineMs =
    typeof input.waitMs === 'number' ? Date.now() + input.waitMs + CHECK_IN_MARGIN_MS : null
  const enqueued = await enqueueUntilAdmitted(state, body, deadlineMs, input.signal)
  const waitId = stringField(enqueued, 'waitId')
  if (!waitId) throw new Error('enqueue returned no wait id')
  let claimed: unknown
  try {
    await checkInUntilReady(state, waitId, deadlineMs, input.signal)
    claimed = await claimWhenReady(state, waitId, deadlineMs, input.signal)
  } catch (error) {
    await cancelWait(state, waitId)
    throw error
  }
  return acceptClaim(state, claimed, input.heartbeat !== false)
}

/** `POST /v1/pool/grants/:grantId/extend`. */
export async function extend(
  client: MelliferaClient,
  grantId: string,
  input: { ttlMs: number },
): Promise<Extension> {
  const body = asRecord(
    await send(stateOf(client), 'POST', grantPath(grantId, 'extend'), { ttlMs: input.ttlMs }),
  )
  const expiresAt = stringField(body, 'expiresAt')
  if (!expiresAt || typeof body.capped !== 'boolean') {
    throw new Error(`extend ${grantId} returned no expiry`)
  }
  return {
    grantId: stringField(body, 'grantId') ?? grantId,
    expiresAt,
    capped: body.capped,
  }
}

/** `POST /v1/pool/grants/:grantId/release`, then stops that grant's heartbeat. */
export async function release(client: MelliferaClient, grantId: string): Promise<{ ok: boolean }> {
  const state = stateOf(client)
  const body = asRecord(await send(state, 'POST', grantPath(grantId, 'release')))
  stopBeat(state, grantId)
  state.claims.delete(grantId)
  return { ok: body.ok === true }
}

/** The claim's SSH `connectUrl` and grant id. Opens no socket. */
export function connect(
  client: MelliferaClient,
  grantId: string,
): { grantId: string; connectUrl: string | null } {
  const claim = stateOf(client).claims.get(grantId)
  if (!claim) throw new Error(`unknown grant ${grantId}`)
  return { grantId: claim.grantId, connectUrl: claim.connectUrl }
}

/** `GET /v1/status/releases` for this key. The core scopes the rows. */
export async function usage(client: MelliferaClient): Promise<Usage> {
  const body = asRecord(await send(stateOf(client), 'GET', '/v1/status/releases'))
  if (!Array.isArray(body.releases)) throw new Error('usage response has no releases')
  return { releases: body.releases as UsageRelease[] }
}

/** Registers a claim this process did not reserve, so the worker can renew it. */
export function adoptClaim(
  client: MelliferaClient,
  claim: {
    grantId: string
    connectUrl: string | null
    holderTtlMs: number
    expiresAt?: string
    placement?: Placement
  },
): void {
  stateOf(client).claims.set(claim.grantId, { ...claim })
}

/**
 * Starts the renew heartbeat for a grant this client already claimed. The pool
 * may claim with `{ heartbeat: false }` and the attempt's worker resumes it.
 */
export function resumeHolderHeartbeat(client: MelliferaClient, grantId: string): void {
  const claim = stateOf(client).claims.get(grantId)
  if (!claim) throw new Error(`unknown grant ${grantId}`)
  startHeartbeat(stateOf(client), grantId, claim.holderTtlMs)
}

/** Stops this process's renew heartbeat without releasing the grant. */
export function stopHolderHeartbeat(client: MelliferaClient, grantId: string): void {
  stopBeat(stateOf(client), grantId)
}

function stateOf(client: MelliferaClient): ClientState {
  const state = CLIENTS.get(client)
  if (!state) throw new Error('unknown client')
  return state
}

function acceptClaim(state: ClientState, claimed: unknown, heartbeat = true): Reservation {
  const body = asRecord(claimed)
  const grantId = stringField(body, 'grantId')
  if (!grantId) throw new Error('claim returned no grant id')
  const holderTtlMs = body.holderTtlMs
  // The claim response carries the window the global is using.
  if (typeof holderTtlMs !== 'number' || !Number.isFinite(holderTtlMs) || holderTtlMs <= 0) {
    throw new Error(`claim ${grantId} omitted holderTtlMs`)
  }
  const connectUrl =
    body.connectUrl === null || typeof body.connectUrl === 'string' ? body.connectUrl : null
  const placement = PLACEMENTS.find((item) => item === body.placement)
  const stored: StoredClaim = {
    grantId,
    connectUrl,
    holderTtlMs,
    ...(typeof body.expiresAt === 'string' ? { expiresAt: body.expiresAt } : {}),
    ...(placement ? { placement } : {}),
  }
  state.claims.set(grantId, stored)
  if (heartbeat) startHeartbeat(state, grantId, holderTtlMs)
  return {
    ...stored,
    stop: () => stopBeat(state, grantId),
  }
}

function startHeartbeat(state: ClientState, grantId: string, holderTtlMs: number): void {
  stopBeat(state, grantId)
  // A third of the claim's holder window, so a running heartbeat refreshes the
  // grant three times before the global would release a silent holder.
  const intervalMs = holderTtlMs / 3
  const beat: Heartbeat = { stopped: false }
  const timer = setInterval(() => {
    if (beat.stopped) return
    void renewOnce(state, beat, grantId)
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  beat.timer = timer
  state.beats.set(grantId, beat)
}

async function renewOnce(state: ClientState, beat: Heartbeat, grantId: string): Promise<void> {
  if (beat.stopped) return
  try {
    // An empty body records the heartbeat and leaves expiresAt unchanged.
    const body = await send(state, 'POST', grantPath(grantId, 'renew'))
    if (beat.stopped) return
    state.onRenew?.(readRenewed(grantId, body))
  } catch {
    // The next interval tries the renew again.
  }
}

function readRenewed(grantId: string, body: unknown): Renewed {
  const record = asRecord(body)
  return {
    grantId: stringField(record, 'grantId') ?? grantId,
    renewedAt: stringField(record, 'renewedAt') ?? '',
    renewBy: stringField(record, 'renewBy') ?? '',
    holderTtlMs: typeof record.holderTtlMs === 'number' ? record.holderTtlMs : 0,
    ...(typeof record.expiresAt === 'string' ? { expiresAt: record.expiresAt } : {}),
  }
}

function stopBeat(state: ClientState, grantId: string): void {
  const beat = state.beats.get(grantId)
  if (!beat) return
  beat.stopped = true
  if (beat.timer) clearInterval(beat.timer)
  state.beats.delete(grantId)
}

/**
 * Enqueues a wait. Only HTTP 429 with code `limit-exceeded` is retried: backoff from
 * 2 s doubling to 30 s with half-to-full jitter (or `Retry-After` clamped to 1–30 s).
 * Without {@link deadlineMs}, retries continue until a wait is admitted, another error
 * arrives, or {@link signal} aborts; with one, the same deadline as check-in stops them.
 */
async function enqueueUntilAdmitted(
  state: ClientState,
  body: Record<string, unknown>,
  deadlineMs: number | null,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let attempt = 0
  for (;;) {
    signal?.throwIfAborted()
    if (deadlineMs !== null) {
      body.waitMs = Math.max(0, deadlineMs - CHECK_IN_MARGIN_MS - Date.now())
    }
    try {
      return asRecord(
        await send(state, 'POST', '/v1/pool/waits', body, {
          timeoutMs: heldSocketTimeoutMs(deadlineMs),
          signal,
        }),
      )
    } catch (error) {
      if (
        !(error instanceof MelliferaRequestError) ||
        error.status !== 429 ||
        error.code !== 'limit-exceeded'
      ) {
        throw error
      }
      attempt += 1
      const remainingMs =
        deadlineMs === null ? Number.POSITIVE_INFINITY : Math.max(0, deadlineMs - Date.now())
      if (remainingMs <= 0) throw error
      await pause(limitWaitDelayMs(attempt, remainingMs, Math.random, error.retryAfterMs), signal)
    }
  }
}

/**
 * Sleep before the next enqueue after `attempt` enqueues were refused `limit-exceeded`.
 * The step is `Retry-After` when present, else 2 s doubling per attempt; both are capped at 30 s.
 * Full jitter: uniform in [50 %, 100 %] of the step. Trimmed to `remainingMs` so the last
 * attempt lands at the deadline.
 */
function limitWaitDelayMs(
  attempt: number,
  remainingMs: number,
  random: () => number,
  retryAfterMs?: number,
): number {
  const step =
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
      ? Math.min(LIMIT_WAIT_MAX_STEP_MS, Math.max(LIMIT_WAIT_MIN_RETRY_AFTER_MS, retryAfterMs))
      : Math.min(
          LIMIT_WAIT_MAX_STEP_MS,
          LIMIT_WAIT_FIRST_STEP_MS * 2 ** Math.min(Math.max(attempt, 1) - 1, 16),
        )
  const jittered = Math.round(step * (0.5 + 0.5 * Math.min(1, Math.max(0, random()))))
  return Math.max(0, Math.min(jittered, remainingMs))
}

async function checkInUntilReady(
  state: ClientState,
  waitId: string,
  deadlineMs: number | null,
  signal?: AbortSignal,
): Promise<void> {
  const path = `/v1/pool/waits/${encodeURIComponent(waitId)}/check-in`
  for (;;) {
    signal?.throwIfAborted()
    if (deadlineMs !== null && Date.now() >= deadlineMs) {
      throw new Error(`wait ${waitId} timed out`)
    }
    const body = asRecord(
      await send(state, 'POST', path, undefined, {
        timeoutMs: heldSocketTimeoutMs(deadlineMs),
        signal,
      }),
    )
    if (body.state === 'granted' || body.state === 'placed' || typeof body.grantId === 'string') {
      return
    }
    if (body.state === 'failed' || typeof body.error === 'string') {
      const message = typeof body.message === 'string' ? body.message : `wait ${waitId} failed`
      throw new Error(message)
    }
    await pause(CHECK_IN_PAUSE_MS, signal)
  }
}

/**
 * Claims once the wait is ready. The core answers 409 until the grant is committed; each miss
 * checks in and tries again while the wait is still in progress. Stops when the claim succeeds,
 * the wait fails, {@link signal} aborts, or {@link deadlineMs} is hit — never on a short attempt
 * budget of its own.
 */
async function claimWhenReady(
  state: ClientState,
  waitId: string,
  deadlineMs: number | null,
  signal?: AbortSignal,
): Promise<unknown> {
  const claimPath = `/v1/pool/waits/${encodeURIComponent(waitId)}/claim`
  const checkPath = `/v1/pool/waits/${encodeURIComponent(waitId)}/check-in`
  for (;;) {
    signal?.throwIfAborted()
    if (deadlineMs !== null && Date.now() >= deadlineMs) {
      throw new Error(`wait ${waitId} timed out`)
    }
    const heldOpts = { timeoutMs: heldSocketTimeoutMs(deadlineMs), signal }
    try {
      return await send(state, 'POST', claimPath, undefined, heldOpts)
    } catch (error) {
      if (!(error instanceof MelliferaRequestError) || error.status !== 409) throw error
      await pause(CHECK_IN_PAUSE_MS, signal)
      const body = asRecord(await send(state, 'POST', checkPath, undefined, heldOpts))
      if (body.state === 'failed' || typeof body.error === 'string') {
        const message = typeof body.message === 'string' ? body.message : `wait ${waitId} failed`
        throw new Error(message)
      }
    }
  }
}

async function cancelWait(state: ClientState, waitId: string): Promise<void> {
  try {
    await send(state, 'DELETE', `/v1/pool/waits/${encodeURIComponent(waitId)}`)
  } catch {
    // Canceling the wait is best-effort; the caller sees the original error.
  }
}

async function send(
  state: ClientState,
  method: string,
  path: string,
  body?: unknown,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<unknown> {
  const headers: Record<string, string> = { authorization: `Bearer ${state.key}` }
  let payload: string | undefined
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const init: MelliferaRequestInit = {
    method,
    headers,
    body: payload,
    ...(options?.timeoutMs !== undefined ? { melliferaTimeoutMs: options.timeoutMs } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  }
  const response = await state.fetch(joinUrl(state.baseUrl, path), init)
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    parsed = undefined
  }
  if (!response.ok) {
    const record = asRecord(parsed)
    const code = typeof record.error === 'string' ? record.error : 'request-failed'
    const maxConcurrentGrants =
      typeof record.maxConcurrentGrants === 'number' && Number.isFinite(record.maxConcurrentGrants)
        ? record.maxConcurrentGrants
        : undefined
    // Keep body message (or the error code) as the detail; append a finite
    // maxConcurrentGrants so InfraError(message) wrappers still show the cap.
    let detail = typeof record.message === 'string' ? record.message : code
    if (maxConcurrentGrants !== undefined) {
      detail = `${detail} (maxConcurrentGrants=${maxConcurrentGrants})`
    }
    throw new MelliferaRequestError(response.status, code, detail, {
      retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
      ...(maxConcurrentGrants !== undefined ? { maxConcurrentGrants } : {}),
    })
  }
  return parsed
}

/** `Retry-After` as delay-seconds or an HTTP date, in ms from now; undefined when absent or unreadable. */
function parseRetryAfterMs(raw: string | null): number | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Number(value) * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined
}

function grantPath(grantId: string, action: 'extend' | 'renew' | 'release'): string {
  return `/v1/pool/grants/${encodeURIComponent(grantId)}/${action}`
}

function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
  return `${base}${path}`
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value ? value : undefined
}
