// End-to-end test with mock QQ:
//   nested Claude Code session -> plugin hooks -> bridge -> simulated QQ inbound -> pipe injection -> stop notification
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN = join(ROOT, 'plugin')
const BRIDGE = join(PLUGIN, 'bridge', 'bridge.mjs')
const TMP = join(ROOT, '.tmp-test', 'e2e')
const CFG_DIR = join(TMP, 'cfg')
const PROJ = join(TMP, 'proj')
const PORT = 47711

function log(...a) { console.log('[e2e]', ...a) }
function fail(msg) { console.error('[e2e] FAIL:', msg); cleanup(1) }

let child = null
let bridge = null
let exited = false

function cleanup(code) {
  if (exited) return
  exited = true
  try { child?.stdin?.end() } catch {}
  try { child?.kill() } catch {}
  try { bridge?.kill() } catch {}
  setTimeout(() => process.exit(code), 300)
}

async function api(path, { method = 'GET', body, key } = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { 'x-qqreport-key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  return res.json().catch(() => ({}))
}

async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn()
      if (v) return v
    } catch {}
    await sleep(1000)
  }
  fail(`timeout waiting for ${what}`)
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(join(CFG_DIR, 'qqreport'), { recursive: true })
  mkdirSync(PROJ, { recursive: true })
  writeFileSync(join(CFG_DIR, 'qqreport', 'config.json'), JSON.stringify({
    appId: '',
    clientSecret: '',
    defaultMode: 'dev',
    allowedUsers: ['dev-user'],
    bridgePort: PORT,
    screenshot: 'off',
    injectProvenance: true,
    qq: { mock: true },
  }, null, 2))

  const env = { ...process.env, CLAUDE_CONFIG_DIR: CFG_DIR }
  for (const k of ['CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_PID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ATTENDED',
    'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_MESSAGING_TOKEN']) {
    delete env[k]
  }

  log('starting bridge…')
  bridge = spawn(process.execPath, [BRIDGE], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
  bridge.stderr.on('data', (d) => log('[bridge stderr]', d.toString().trim().slice(0, 300)))
  await waitFor(async () => (await api('/api/health')).ok, 15_000, 'bridge health')
  const key = readFileSync(join(CFG_DIR, 'qqreport', 'bridge.key'), 'utf8').trim()
  log('bridge up, key loaded')

  log('starting nested claude session…')
  child = spawn('claude', [
    '--plugin-dir', PLUGIN,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--debug-file', join(TMP, 'debug.log'),
  ], { cwd: PROJ, env, stdio: ['pipe', 'pipe', 'pipe'], shell: true })

  let sawResult = 0
  child.stdout.on('data', (d) => {
    for (const line of d.toString().split('\n')) {
      if (!line.trim()) continue
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (ev.type === 'result') {
        sawResult++
        log(`claude result #${sawResult}:`, String(ev.result || '').slice(0, 200))
      }
    }
  })
  child.stderr.on('data', (d) => {
    const s = d.toString().trim()
    if (s && !s.includes('unrecognized_model') && !s.includes('DeprecationWarning')) log('[claude stderr]', s.slice(0, 300))
  })
  child.on('exit', (c) => log('claude exited', c))

  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'Reply with exactly: READY' } }) + '\n')

  log('waiting for plugin SessionStart hook to register the session…')
  const session = await waitFor(async () => {
    const st = await api('/api/status', { key })
    return st.sessions?.length ? st.sessions[0] : null
  }, 120_000, 'session registration')
  log(`session registered #${session.code} injectable=${session.injectable}`)
  if (!session.injectable) fail('session is not injectable (hook did not receive messaging socket/token)')

  log('waiting for Stop notification in mock outbox…')
  await waitFor(async () => {
    const out = await api('/api/dev/outbox', { key })
    return out.outbox.some((m) => String(m.body?.content || '').includes('【开发】'))
  }, 150_000, 'stop notification')
  log('stop notification received')

  const content = `#${session.code} Reply with exactly: PONG`
  log('simulating QQ inbound:', content)
  const inbound = await api('/api/dev/inbound', { method: 'POST', key, body: { content } })
  const ack = inbound.outbox?.find((m) => String(m.body?.content || '').includes('已收到'))
  if (!ack) fail('no plugin-side ack was sent')
  log('ack received:', String(ack.body.content).split('\n')[0])

  log('waiting for injected turn to finish and be reported…')
  await waitFor(async () => {
    const out = await api('/api/dev/outbox', { key })
    return out.outbox.some((m) => String(m.body?.content || '').includes('PONG'))
  }, 180_000, 'PONG result notification')

  const out = await api('/api/dev/outbox', { key })
  const last = out.outbox.slice(-3).map((m) => String(m.body?.content || '').replace(/\n/g, ' | ').slice(0, 200))
  log('last mock messages:', last)

  console.log('\n[e2e] PASS — session registered, QQ reply acked and injected, result notified')
  cleanup(0)
}

process.on('uncaughtException', (e) => { console.error(e); cleanup(1) })
main().catch((e) => { console.error(e); cleanup(1) })
setTimeout(() => fail('global timeout after 8 minutes'), 8 * 60 * 1000)
