// Unit test for QQReport's router: routing, acks, command interception, injection content.
import net from 'node:net'
import { mkdirSync, rmSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = join(ROOT, '.tmp-test', 'unit')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(join(TMP, 'qqreport'), { recursive: true })
process.env.CLAUDE_CONFIG_DIR = TMP

const { Store } = await import('../plugin/bridge/store.mjs')
const { Router } = await import('../plugin/bridge/router.mjs')

const pipeName = `\\\\.\\pipe\\qqreport-unit-${randomBytes(4).toString('hex')}`
const received = []
const server = net.createServer((sock) => {
  let buf = ''
  sock.on('data', (d) => {
    buf += d.toString('utf8')
    received.push(buf)
  })
  // keep the connection open so the injector sees a healthy pipe
})
await new Promise((r) => server.listen(pipeName, r))

const sent = []
const qq = {
  rememberInbound() {},
  async sendText(openid, text) { sent.push(text) },
  async sendImage() {},
  outbox: [],
}

const cfg = {
  defaultMode: 'dev',
  allowedUsers: ['u1'],
  injectProvenance: true,
}

const store = new Store()
const router = new Router({ cfg, store, qq })

const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const session = store.touch({
  session_id: SESSION,
  socket: pipeName,
  token: 'test-token',
  cwd: 'C:\\Users\\zwsoft\\QQReport',
  defaultMode: 'dev',
})
const code = session.code

let msgCounter = 0
function inbound(content, extra = {}) {
  return router.handleInbound({
    userOpenid: 'u1', msgId: `m-${++msgCounter}`, content, ts: Date.now(), ...extra,
  })
}

function expect(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    console.error('sent:', sent)
    console.error('received:', received)
    server.close()
    process.exit(1)
  }
  console.log('ok -', msg)
}

// 1. normal message: ack + provenance injection
sent.length = 0
await inbound(`#${code} 请继续修复登录问题`)
await sleep(900)
expect(sent.some((t) => t.includes('已收到')), 'sends plugin-side ack')
const injected = received.join('\n')
expect(injected.includes('【QQReport】'), 'injected content carries provenance')
expect(injected.includes('请继续修复登录问题'), 'injected content carries user text')

// 1b. after an explicit #id message, plain text goes to the same (active) session
sent.length = 0
const beforePlain = received.length
await inbound('请补充测试')
await sleep(900)
expect(sent.some((t) => t.includes('已收到')), 'plain message uses the active session')
expect(received.slice(beforePlain).join('\n').includes('请补充测试'), 'plain message injected into the active session')

// 2. TUI-only command is intercepted, not injected
sent.length = 0
const before = received.length
await inbound(`#${code} /model opus`)
await sleep(300)
expect(sent.some((t) => t.includes('终端命令')), 'intercepts /model with an explanation')
expect(received.length === before, '/model is not injected')

// 3. /btw becomes a side question
sent.length = 0
await inbound(`#${code} /btw 这段代码为什么慢`)
await sleep(900)
expect(received.join('\n').includes('旁路问题'), '/btw is injected as a side question')

// 4. full session id with hyphens
sent.length = 0
await inbound(`#${SESSION} ok`)
await sleep(900)
expect(sent.some((t) => t.includes('已收到')), 'accepts full UUID with hyphens')

// 5. invalid id
sent.length = 0
await inbound('#deadbeef hello')
expect(sent.some((t) => t.includes('无效的会话 id')), 'rejects unknown id')

// 6. unauthorized user
sent.length = 0
await inbound(`#${code} hi`, { userOpenid: 'stranger' })
expect(sent.some((t) => t.includes('未授权')), 'rejects unpaired sender')

// 7. sessions list marks the active session
sent.length = 0
await inbound('!sessions')
expect(sent.some((t) => t.includes(`* #${code}`)), 'lists sessions and marks the active one')

// 8. mode switch
sent.length = 0
await inbound(`#${code} !mode watch`)
expect(store.get(SESSION).mode === 'watch', 'switches session mode')
expect(sent.some((t) => t.includes('模式')), 'confirms mode switch')

// 8b. !use switches the current session
sent.length = 0
await inbound(`!use #${code}`)
expect(sent.some((t) => t.includes('已切换')), '!use switches the active session')
sent.length = 0
await inbound('!use')
expect(sent.some((t) => t.includes('当前会话')), '!use without args shows the active session')

// 8c. !mode applies to the current session
sent.length = 0
await inbound('!mode dev')
expect(store.get(SESSION).mode === 'dev', '!mode applies to the current session')
expect(sent.some((t) => t.includes(`#${code}`)), 'confirms current-session mode')

// 9. offline session is not injectable
store.end(SESSION, 'test')
sent.length = 0
await inbound(`#${code} hi`)
expect(sent.some((t) => t.includes('不可注入')), 'refuses offline session')

// 9b. no online session -> plain message asks to pick one
sent.length = 0
await inbound('在吗')
expect(sent.some((t) => t.includes('没有活动会话')), 'plain message without an online session asks to pick one')

// 9b2. keys mode guards interactive commands
cfg.injectMode = 'keys'
sent.length = 0
await inbound(`#${code} /rewind`)
expect(sent.some((t) => t.includes('交互式命令')), 'guards /rewind in keys mode')
sent.length = 0
await inbound(`#${code} /model`)
expect(sent.some((t) => t.includes('带参数')), 'explains bare /model needs an argument')
cfg.injectMode = 'pipe'

// 9c. SessionStart announces the id and auto-activates when none is online
const NEW_SESSION = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
sent.length = 0
await router.handleHookEvent({
  event: 'SessionStart', session_id: NEW_SESSION, socket: null, token: null,
  cwd: 'C:\\Users\\zwsoft\\QQReport', defaultMode: 'dev',
})
expect(sent.some((t) => t.includes('【上线】')), 'announces a session online with its id')
expect(store.getActive('u1') === NEW_SESSION, 'auto-activates the new session when none is online')

// 10. auto-bind the first private sender (default behaviour)
const cfg2 = { defaultMode: 'dev', allowedUsers: [], injectProvenance: true, autoPairFirstUser: true }
const router2 = new Router({ cfg: cfg2, store: new Store(), qq })
sent.length = 0
await router2.handleInbound({ userOpenid: 'boss', msgId: 'auto-1', content: '!help', ts: Date.now() })
expect(cfg2.allowedUsers.includes('boss'), 'auto-binds the first private sender')
expect(sent.some((t) => t.includes('自动绑定')), 'welcomes the auto-bound developer')
sent.length = 0
await router2.handleInbound({ userOpenid: 'intruder', msgId: 'auto-2', content: '!help', ts: Date.now() })
expect(sent.some((t) => t.includes('未授权')), 'rejects strangers after binding')

// 11. auto-bind can be disabled for strict pairing
const cfg3 = { defaultMode: 'dev', allowedUsers: [], injectProvenance: true, autoPairFirstUser: false }
const router3 = new Router({ cfg: cfg3, store: new Store(), qq })
sent.length = 0
await router3.handleInbound({ userOpenid: 'nobody', msgId: 'auto-3', content: '!help', ts: Date.now() })
expect(cfg3.allowedUsers.length === 0, 'auto-bind disabled keeps the whitelist empty')
expect(sent.some((t) => t.includes('未授权')), 'auto-bind disabled rejects unpaired senders')

console.log('\nPASS — router unit tests')
server.close()
process.exit(0)
