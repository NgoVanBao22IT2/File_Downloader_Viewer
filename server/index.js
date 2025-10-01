import express from 'express'
import https from 'node:https'
import http from 'node:http'
import { URL } from 'node:url'
import cors from 'cors'

const app = express()
const PORT = process.env.PORT || 5179

app.use(cors({ origin: true }))

app.get('/health', (req, res) => {
  res.json({ ok: true })
})

app.get('/proxy', async (req, res) => {
  try {
    const target = req.query.url
    if (!target) return res.status(400).send('Missing url')

    const u = new URL(target)
    const client = u.protocol === 'https:' ? https : http

    const request = client.get(target, (upstream) => {
      if (upstream.statusCode && upstream.statusCode >= 400) {
        res.status(upstream.statusCode).end()
        return
      }
      const ct = upstream.headers['content-type'] || 'application/octet-stream'
      res.setHeader('content-type', ct)
      if (upstream.headers['content-length']) {
        res.setHeader('content-length', upstream.headers['content-length'])
      }
      upstream.pipe(res)
    })
    request.on('error', () => res.status(502).send('Bad gateway'))
  } catch (e) {
    res.status(400).send('Invalid URL')
  }
})

app.listen(PORT, () => {
  console.log(`Proxy server listening on http://localhost:${PORT}`)
})


