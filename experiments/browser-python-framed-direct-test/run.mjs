import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const pythonPath = join(root, 'browser-python-webrtc-direct-poc/.venv/bin/python')
const pythonScript = join(root, 'experiments/libp2p-peer-node-handshake.py')
const vitePath = join(root, 'node_modules/.bin/vite')

function waitForLine(child, matcher, timeoutMs, label) {
  const existing = (child.lines ?? []).find(matcher)
  if (existing !== undefined) return Promise.resolve(existing)
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(new Error(`${label} process exited before the expected output`))
  }
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs)
    const handler = (line) => {
      if (!matcher(line)) return
      clearTimeout(timer)
      child.off('line', handler)
      resolvePromise(line)
    }
    child.on('line', handler)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`${label} process exited early with code ${code}`))
    })
  })
}

function attachLineEmitter(child) {
  let pending = ''
  child.lines = []
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    pending += chunk
    const lines = pending.split(/\r?\n/)
    pending = lines.pop() ?? ''
    for (const line of lines) {
      child.lines.push(line)
      child.emit('line', line)
    }
  })
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGINT')
  await Promise.race([once(child, 'exit'), new Promise((resolvePromise) => setTimeout(resolvePromise, 5000))])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

let python
let vite
let browser
try {
  python = spawn(pythonPath, [pythonScript], {
    cwd: root,
    env: { ...process.env, PYTHONPATH: join(root, 'mycelium-peer') },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  attachLineEmitter(python)
  const readyLine = await waitForLine(python, (line) => line.startsWith('READY '), 30000, 'Python PeerNode')
  const ready = JSON.parse(readyLine.slice('READY '.length))
  console.log(`Python PeerNode ready: ${ready.peerId}`)

  vite = spawn(vitePath, ['--host', '127.0.0.1', '--port', '4175', '--strictPort'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  attachLineEmitter(vite)
  await waitForLine(vite, (line) => line.includes('http://127.0.0.1:4175/'), 15000, 'Vite server')

  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
  const page = await browser.newPage()
  page.on('console', (message) => {
    if (message.type() === 'error') console.error(`Browser console: ${message.text()}`)
  })
  page.on('pageerror', (error) => console.error(`Browser page error: ${error.message}`))
  await page.addInitScript(({ address, identity }) => {
    window.TEST_ADDRESS = address
    window.TEST_IDENTITY = identity
  }, { address: ready.addresses[0], identity: ready.browserIdentity })
  await page.goto('http://127.0.0.1:4175/experiments/browser-python-framed-direct-test/', {
    waitUntil: 'networkidle'
  })
  await page.waitForFunction(() => window.__result !== undefined, { timeout: 60000 })
  const result = await page.evaluate(() => window.__result)
  console.log('Browser result:', JSON.stringify(result))
  if (!result.ok) throw new Error(result.error)

  const authLine = await waitForLine(python, (line) => line.startsWith('AUTHENTICATED '), 15000, 'Python packet authentication')
  console.log(`Python confirmed: ${authLine}`)
  if (python.exitCode === null && python.signalCode === null) {
    const [code] = await once(python, 'exit')
    if (code !== 0) throw new Error(`Python PeerNode exited with code ${code}`)
  } else if (python.exitCode !== 0) {
    throw new Error(`Python PeerNode exited with code ${python.exitCode}`)
  }
} finally {
  await browser?.close()
  await stop(vite)
  await stop(python)
}
