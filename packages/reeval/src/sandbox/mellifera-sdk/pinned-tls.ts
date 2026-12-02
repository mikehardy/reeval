// TLS against a Mellifera global using envelope SPKI pins (no CA file on disk).
import { X509Certificate } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import tls from 'node:tls'
import { spkiPinFromCertificate } from './key-envelope.ts'

/** Short socket timeout for dials and requests that return immediately. */
export const DIAL_TIMEOUT_MS = 15_000
/**
 * Slack past the caller's admission deadline before a held wait request gives up.
 * Matches Mellifera's CLI (`HELD_REQUEST_MARGIN_MS`).
 */
export const HELD_REQUEST_MARGIN_MS = 120_000
const CHAIN_MAX_STEPS = 8

/**
 * Socket idle timeout for a request the global may hold open (enqueue, check-in, claim):
 * the caller's remaining deadline plus {@link HELD_REQUEST_MARGIN_MS}, or `0` (no client
 * timeout) when there is no deadline. Matches Mellifera's `heldRequestTimeoutMs`.
 */
export function heldRequestTimeoutMs(deadlineMs: number | undefined): number {
  if (deadlineMs === undefined || !Number.isFinite(deadlineMs) || deadlineMs < 0) {
    return 0
  }
  return Math.floor(deadlineMs) + HELD_REQUEST_MARGIN_MS
}

/** `fetch` init that can override the socket idle timeout for one Mellifera call. */
export type MelliferaRequestInit = RequestInit & {
  /**
   * Socket idle timeout in ms. `0` means none. When omitted, {@link pinnedFetch} uses the
   * short dial timeout.
   */
  melliferaTimeoutMs?: number
}

export type PinnedCa = {
  /** PEM of the pinned CA and any intermediates above it, leaf-side first among the kept chain. */
  caPem: string
  /** Matched pin from the envelope. */
  pin: string
  /** SNI; omit for an IP literal. */
  servername?: string
}

function hostOf(u: URL): string {
  return u.hostname.replace(/^\[(.*)\]$/, '$1')
}

/**
 * Verified issuer path from the leaf: each step must be issued and signed by the next.
 * Ends at a self-issued cert or a repeated fingerprint.
 */
export function verifiedIssuerPath(leaf: tls.DetailedPeerCertificate): {
  path: X509Certificate[]
  leafSelfSigned: boolean
} {
  const out: X509Certificate[] = [new X509Certificate(leaf.raw)]
  const seen = new Set<string>([leaf.fingerprint256])
  let cur = leaf
  let steps = 0
  for (;;) {
    const issuer = cur.issuerCertificate
    if (
      !issuer?.raw ||
      issuer.fingerprint256 === cur.fingerprint256 ||
      seen.has(issuer.fingerprint256)
    ) {
      break
    }
    steps += 1
    if (steps > CHAIN_MAX_STEPS) {
      throw new Error(`the presented chain is longer than ${CHAIN_MAX_STEPS} issuer steps`)
    }
    const child = out.at(-1)
    if (!child) break
    const next = new X509Certificate(issuer.raw)
    if (!child.checkIssued(next) || !child.verify(next.publicKey)) break
    out.push(next)
    seen.add(issuer.fingerprint256)
    cur = issuer
  }
  const leafX = out[0]
  if (!leafX) throw new Error('the Mellifera global presented an empty certificate chain')
  return { path: out, leafSelfSigned: leafX.checkIssued(leafX) && leafX.verify(leafX.publicKey) }
}

function presentedChain(
  host: string,
  port: number,
  servername: string | undefined,
): Promise<tls.DetailedPeerCertificate> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername, rejectUnauthorized: false })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`TLS dial to the Mellifera global timed out`))
    }, DIAL_TIMEOUT_MS)
    socket.once('secureConnect', () => {
      clearTimeout(timer)
      const cert = socket.getPeerCertificate(true)
      socket.destroy()
      if (!cert?.raw) {
        reject(new Error('the Mellifera global presented no certificate'))
        return
      }
      resolve(cert)
    })
    socket.once('error', (err) => {
      clearTimeout(timer)
      socket.destroy()
      reject(
        new Error(
          `TLS dial to the Mellifera global failed (${(err as NodeJS.ErrnoException).code ?? err.message})`,
        ),
      )
    })
  })
}

/**
 * Phase A: dial with verification off, walk the verified issuer path, and keep the CA PEMs
 * from the first pin match upward. Certificate checks stay on for later requests.
 */
export async function resolvePinnedCa(origin: string, pins: readonly string[]): Promise<PinnedCa> {
  if (!pins.length) throw new Error('resolvePinnedCa needs at least one SPKI pin')
  const u = new URL(origin)
  if (u.protocol !== 'https:') {
    throw new Error('resolvePinnedCa is only for https origins')
  }
  const host = hostOf(u)
  const port = u.port ? Number(u.port) : 443
  const servername = isIP(host) ? undefined : host
  const leaf = await presentedChain(host, port, servername)
  const { path: chain, leafSelfSigned } = verifiedIssuerPath(leaf)
  const candidates = leafSelfSigned ? chain : chain.slice(1)
  for (const cert of candidates) {
    const pin = spkiPinFromCertificate(cert)
    if (pins.includes(pin)) {
      const from = chain.indexOf(cert)
      return {
        caPem: `${chain
          .slice(from)
          .map((c) => c.toString().trim())
          .join('\n')}\n`,
        pin,
        ...(servername ? { servername } : {}),
      }
    }
  }
  throw new Error(
    "no certificate on the Mellifera global's chain matches the key's CA pin; check that the key is for this global",
  )
}

/** A `fetch` that trusts only `caPem` (no system roots). */
export function pinnedFetch(
  caPem: string,
  servername?: string,
  options?: { dialTimeoutMs?: number },
): typeof fetch {
  const dialTimeoutMs = options?.dialTimeoutMs ?? DIAL_TIMEOUT_MS
  const agent = new https.Agent({
    ca: [caPem],
    ...(servername ? { servername } : {}),
    rejectUnauthorized: true,
  })
  return async (input, init: MelliferaRequestInit = {}) => {
    const signal = init.signal
    if (signal?.aborted) {
      throw abortError(signal)
    }
    const url =
      typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`unsupported URL protocol ${url.protocol}`)
    }
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = new Headers(init.headers)
    const body =
      init.body === undefined || init.body === null
        ? undefined
        : typeof init.body === 'string' || Buffer.isBuffer(init.body)
          ? init.body
          : Buffer.from(await new Response(init.body).arrayBuffer())
    const timeoutMs =
      typeof init.melliferaTimeoutMs === 'number' ? init.melliferaTimeoutMs : dialTimeoutMs

    return await new Promise<Response>((resolve, reject) => {
      let settled = false
      let onAbort: (() => void) | undefined
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        if (onAbort) signal?.removeEventListener('abort', onAbort)
        fn()
      }
      const lib = url.protocol === 'http:' ? http : https
      const req = lib.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || undefined,
          path: `${url.pathname}${url.search}`,
          method,
          headers: Object.fromEntries(headers.entries()),
          ...(url.protocol === 'https:'
            ? { agent, servername: servername ?? (isIP(hostOf(url)) ? undefined : url.hostname) }
            : {}),
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c) => chunks.push(c as Buffer))
          res.on('end', () => {
            const status = res.statusCode ?? 0
            const out = new Headers()
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined) continue
              if (Array.isArray(v)) for (const item of v) out.append(k, item)
              else out.set(k, v)
            }
            finish(() => resolve(new Response(Buffer.concat(chunks), { status, headers: out })))
          })
        },
      )
      onAbort = () => {
        const err = abortError(signal)
        req.destroy(err)
        finish(() => reject(err))
      }
      // `0` disables the idle timeout so a held wait can stay open for the schedule pass.
      if (timeoutMs > 0) {
        req.setTimeout(timeoutMs, () => {
          req.destroy(new Error('Mellifera request timed out'))
        })
      }
      req.on('error', (error) => finish(() => reject(error)))
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) {
          onAbort()
          return
        }
      }
      if (body !== undefined) req.write(body)
      req.end()
    })
  }
}

function abortError(signal: AbortSignal | null | undefined): Error {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException('This operation was aborted', 'AbortError')
}
