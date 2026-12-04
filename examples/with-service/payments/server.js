// A fake payments API: charges are kept in memory for the trial's life.
const { createServer } = require('node:http')

const charges = []

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true })
  if (req.method === 'GET' && req.url === '/v1/charges') return send(res, 200, charges)
  if (req.method === 'POST' && req.url === '/v1/charges') {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      let input
      try {
        input = JSON.parse(body)
      } catch {
        return send(res, 400, { error: 'the body must be JSON' })
      }
      if (!Number.isInteger(input.amount) || input.amount <= 0) {
        return send(res, 400, { error: 'amount must be a positive integer, in cents' })
      }
      if (typeof input.currency !== 'string') {
        return send(res, 400, { error: 'currency is required' })
      }
      const charge = {
        id: `ch_${charges.length + 1}`,
        amount: input.amount,
        currency: input.currency,
      }
      charges.push(charge)
      send(res, 201, charge)
    })
    return
  }
  send(res, 404, { error: 'not found' })
}).listen(8080)
