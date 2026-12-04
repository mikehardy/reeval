const { createServer } = require('node:http')

createServer((req, res) => {
  if (req.url === '/health') return res.end('ok')
  if (req.url === '/v1/charges/ch_1') {
    res.setHeader('content-type', 'application/json')
    return res.end(JSON.stringify({ id: 'ch_1', amount: 4200 }))
  }
  res.statusCode = 404
  res.end()
}).listen(8080)
