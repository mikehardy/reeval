import { defineEnvironment, defineEval, defineService } from 'reeval'
import { observed, succeeded } from 'reeval/graders'

const payments = defineService('payments', {
  dockerfile: './payments/Dockerfile',
  port: 8080,
  ready: { path: '/health' },
})

const shop = defineEnvironment('shop', ({ directory }) => ({
  files: directory('./project'),
  env: { PAYMENTS_URL: payments.url },
}))

const pay = `node -e "import('./src/checkout.js').then((m) => m.checkout(4200)).then(console.log)"`

// The agent integrates the payments API at svc.url, from the sandbox. The task then calls the
// agent's code and asks the service itself, at svc.hostUrl, which charges it holds.
export default defineEval({
  environment: shop,
  services: [payments],
  graders: [succeeded(pay), observed('charges', (amounts) => JSON.stringify(amounts) === '[4200]')],
  task: async (c) => {
    const svc = await c.service(payments)
    await c.send(
      `Implement checkout(amount) in src/checkout.js. Integrate the payments API at ${svc.url} ` +
        '(also in $PAYMENTS_URL): POST /v1/charges with the JSON body { amount, currency: "usd" } ' +
        'creates a charge and answers it as JSON with its id. Return that id.',
    )

    await c.exec(pay)
    const charges = (await (await fetch(`${svc.hostUrl}/v1/charges`)).json()) as {
      amount: number
    }[]
    c.observe(
      'charges',
      charges.map((charge) => charge.amount),
    )
  },
})
