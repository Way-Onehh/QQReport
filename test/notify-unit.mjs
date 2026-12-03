// Unit test for notification formatting, modes, dedupe and chunking.
import { setTimeout as sleep } from 'node:timers/promises'

const { sendStopNotification, sendNotificationEvent, sendSessionOnline } = await import('../plugin/bridge/notify.mjs')
const { chunkText } = await import('../plugin/bridge/qq.mjs')

const sent = []
const images = []
const qq = {
  async sendText(openid, text) { sent.push(text) },
  async sendImage(openid, path) { images.push(path) },
}

const cfg = { allowedUsers: ['u1'] }

function session(overrides = {}) {
  return {
    code: 'abcd1234',
    cwd: 'C:\\Users\\zwsoft\\demo',
    mode: 'watch',
    online: true,
    injectable: true,
    chatOpenid: 'u1',
    last_assistant_message: '第一行摘要\n第二行细节',
    last_notify_at: 0,
    last_notify_hash: '',
    ...overrides,
  }
}

function expect(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    console.error(sent)
    process.exit(1)
  }
  console.log('ok -', msg)
}

// watch mode: short summary only
sent.length = 0
const w = session()
await sendStopNotification({ cfg, qq, session: w, screenshotPath: null })
expect(sent.length === 1, 'watch mode sends one message')
expect(sent[0].includes('【值守】#abcd1234'), 'watch header with code')
expect(sent[0].includes('第一行摘要'), 'watch includes first line')
expect(sent[0].includes('第二行细节'), 'watch forwards the full reply')

// dedupe: identical stop within 6s is skipped
const beforeDedupe = sent.length
await sendStopNotification({ cfg, qq, session: w, screenshotPath: null })
expect(sent.length === beforeDedupe, 'duplicate stop notification suppressed')

// active session: plain replies are enough
sent.length = 0
const a = session({ mode: 'watch', last_notify_at: 0, last_notify_hash: '' })
await sendStopNotification({ cfg, qq, session: a, screenshotPath: null, active: true })
expect(sent[0].includes('直接回复即可'), 'active session invites plain replies')

// session online announcement carries the id
sent.length = 0
await sendSessionOnline({ cfg, qq, session: session({ mode: 'watch' }), active: true })
expect(sent[0].includes('【上线】#abcd1234'), 'online announcement includes the id')
expect(sent[0].includes('直接发消息即可'), 'online announcement says plain replies work')

// dev mode: full text + optional image
sent.length = 0
images.length = 0
const d = session({ mode: 'dev', last_notify_at: 0, last_notify_hash: '' })
await sendStopNotification({ cfg, qq, session: d, screenshotPath: 'C:/tmp/shot.png' })
expect(sent[0].includes('【开发】#abcd1234'), 'dev header with code')
expect(sent.join('\n').includes('第二行细节'), 'dev includes full message')
expect(images.length === 1, 'dev attaches screenshot')

// markdown is flattened for QQ plain text
sent.length = 0
const md = session({
  mode: 'dev', last_notify_at: 0, last_notify_hash: '',
  last_assistant_message: '## 标题\n**重点**\n```js\nconst a = 1\n```\n- 条目\n| a | b |\n|---|---|\n| 1 | 2 |',
})
await sendStopNotification({ cfg, qq, session: md, screenshotPath: null })
const flat = sent.join('\n')
expect(!flat.includes('##'), 'strips markdown headings')
expect(!flat.includes('**'), 'strips bold markers')
expect(!flat.includes('```'), 'strips code fences')
expect(flat.includes('const a = 1'), 'keeps code content')
expect(flat.includes('· 条目'), 'normalizes bullets')
expect(flat.includes('a · b'), 'flattens tables')

// permission notification
sent.length = 0
const p = session({ last_notify_at: 0 })
await sendNotificationEvent({
  cfg, qq, session: p, title: 'Permission needed',
  message: 'Claude needs your permission to use Bash', type: 'permission_request',
})
expect(sent[0].includes('【需要授权】#abcd1234'), 'permission header')
expect(sent[0].includes('请在电脑终端确认'), 'permission explains terminal-only approval')

// idle prompt right after a stop is suppressed
sent.length = 0
const i = session({ last_notify_at: Date.now() })
await sendNotificationEvent({ cfg, qq, session: i, message: 'idle', type: 'idle_prompt' })
expect(sent.length === 0, 'idle prompt deduped after stop')

// idle prompt later is sent
const i2 = session({ last_notify_at: Date.now() - 20_000 })
await sendNotificationEvent({ cfg, qq, session: i2, message: 'idle', type: 'idle_prompt' })
expect(sent.length === 1 && sent[0].includes('【等待输入】'), 'idle prompt delivered when not deduped')

// chunking
const chunks = chunkText('a'.repeat(3000), 1400)
expect(chunks.length === 3 && chunks.every((c) => c.length <= 1400), 'long text is chunked')

console.log('\nPASS — notify unit tests')
