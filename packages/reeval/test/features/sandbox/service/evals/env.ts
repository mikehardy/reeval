import { readFileSync } from 'node:fs'
import {
  defineEnvironment,
  defineGrader,
  defineService,
  type TrialContext,
  type Turn,
} from 'reeval'
import { docker } from 'reeval/sandbox'

/** A secret-like value only the service's own environment has. */
export const SECRET = 'sk_fixture_4f1c9e7b2a'

export const payments = defineService('payments', {
  image: 'node:22-slim',
  files: {
    '/srv/server.js': readFileSync(new URL('../service/server.js', import.meta.url), 'utf8'),
  },
  env: { PAYMENTS_SECRET: SECRET },
  command: 'node /srv/server.js',
  port: 8080,
  ready: { path: '/health' },
})

/** Declared nowhere: `c.service` must refuse it. */
const ledger = defineService('ledger', { image: 'node:22-slim', port: 8080 })

const env = { PAYMENTS_URL: payments.url }

export const closed = defineEnvironment('closed', { sandbox: docker(), egress: 'deny-all', env })
export const phased = defineEnvironment('phased', {
  sandbox: docker(),
  egress: { setup: 'allow-all', agent: 'deny-all' },
  env,
  setup: [{ run: 'curl -sS -m 5 "$PAYMENTS_URL/health"' }],
})
export const open = defineEnvironment('open', { sandbox: docker(), egress: 'allow-all', env })

/** What the scripted agent's shell commands printed, one entry each. */
const agentPrinted = (turns: readonly Pick<Turn, 'trajectory'>[]) =>
  turns.flatMap((t) =>
    t.trajectory.flatMap((e) =>
      e.type === 'tool' && e.tool === 'shell' ? [String(e.output ?? '').trim()] : [],
    ),
  )

/** The agent reached the service at `PAYMENTS_URL`. */
export const reached = defineGrader('reached', {
  grade: (c) => agentPrinted(c.turns)[0] ?? null,
  score: (seen) => (seen === 'ok exit=0' ? 1 : 0),
})

/** Nothing but the service and the gateway is in reach of the agent. */
export const isolated = defineGrader('isolated', {
  grade: (c) => agentPrinted(c.turns).slice(1).join(' '),
  score: (seen) => (/^internet=[1-9]\d* host=[1-9]\d* dns=[1-9]\d* 0 socket=1$/.test(seen) ? 1 : 0),
})

/** Task code reaches the service at `hostUrl`, and `c.service` refuses an undeclared one. */
export async function task(c: TrialContext) {
  await c.send('integrate the payments API')
  const svc = await c.service(payments)
  const charge = (await fetch(`${svc.hostUrl}/v1/charges/ch_1`).then((r) => r.json())) as {
    amount: number
  }
  c.observe('charge', charge.amount)
  c.observe(
    'undeclared',
    await c.service(ledger).then(
      () => 'started',
      (error: Error) => error.name,
    ),
  )
}
