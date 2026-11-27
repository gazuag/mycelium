import { readFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:https'
import { isIP } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(process.env.POC_UI_ROOT ?? path.join(here, '..', 'dist'))
const host = process.env.POC_UI_BIND_HOST ?? '0.0.0.0'
const port = Number(process.env.POC_UI_PORT ?? '9444')
const certPath = process.env.POC_UI_TLS_CERT
const keyPath = process.env.POC_UI_TLS_KEY

if (isIP(host) !== 4) throw new Error('POC_UI_BIND_HOST must be an IPv4 address')
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('POC_UI_PORT must be between 1 and 65535')
if (certPath == null || keyPath == null) throw new Error('POC_UI_TLS_CERT and POC_UI_TLS_KEY are required')

const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)])
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon']
])

const server = createServer({ cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 10_000 }, async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' })
    res.end('Method not allowed')
    return
  }

  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url, 'https://localhost').pathname)
  } catch {
    res.writeHead(400, { 'Cache-Control': 'no-store' })
    res.end('Bad request')
    return
  }

  if (pathname.includes('\0') || pathname.includes('\\')) {
    res.writeHead(400, { 'Cache-Control': 'no-store' })
    res.end('Bad request')
    return
  }
  if (pathname === '/') pathname = '/index.html'
  const filename = path.resolve(root, `.${pathname}`)
  if (!filename.startsWith(`${root}${path.sep}`)) {
    res.writeHead(404, { 'Cache-Control': 'no-store' })
    res.end('Not found')
    return
  }

  try {
    const info = await stat(filename)
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('Not a permitted static file')
    res.writeHead(200, {
      'Content-Type': contentTypes.get(path.extname(filename)) ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss://webrtc-poc.unfilter.ing:9443; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    })
    if (req.method === 'HEAD') res.end()
    else createReadStream(filename).pipe(res)
  } catch {
    res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.end('Not found')
  }
})

server.headersTimeout = 10_000
server.requestTimeout = 10_000
server.keepAliveTimeout = 5_000
server.maxHeadersCount = 32
server.listen(port, host, () => {
  console.log(`POC_UI_HTTPS_LISTENING=https://${host}:${port}`)
  console.log(`POC_UI_ROOT=${root}`)
})

let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  server.close(error => {
    if (error != null) {
      console.error('POC_UI_STOP_FAILED', error)
      process.exitCode = 1
    }
  })
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop)
