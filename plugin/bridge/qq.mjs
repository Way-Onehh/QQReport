// QQ official bot client (C2C / private chat only): token, REST messaging, image upload, mock mode.
import { EventEmitter } from 'node:events'
import { readFileSync, statSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDirs, logsDir } from '../lib/common.mjs'
import { log, logErr } from './log.mjs'
import { QQGateway } from './gateway.mjs'

const PASSIVE_WINDOW_MS = 4 * 60 * 1000 // QQ passive replies must follow a user message
const TEXT_LIMIT = 1400

export function chunkText(text, limit = TEXT_LIMIT) {
  const out = []
  let s = String(text ?? '')
  while (s.length > limit) {
    let cut = s.lastIndexOf('\n', limit)
    if (cut < limit * 0.4) cut = s.lastIndexOf(' ', limit)
    if (cut < limit * 0.4) cut = limit
    out.push(s.slice(0, cut))
    s = s.slice(cut).replace(/^\n+/, '')
  }
  if (s) out.push(s)
  return out.length ? out : ['']
}

/** Only private (C2C) messages are supported; other event types are ignored. */
export function normalizeEvent(t, d) {
  if (t !== 'C2C_MESSAGE_CREATE' || !d) return null
  const userOpenid = d.author?.user_openid || d.author?.id
  if (!userOpenid) return null
  return {
    userOpenid,
    msgId: d.id || null,
    content: d.content || '',
    ts: Number(d.timestamp) || Date.now(),
    raw: d,
  }
}

export class QQClient extends EventEmitter {
  constructor({ cfg }) {
    super()
    this.cfg = cfg
    this.mock = !!cfg.qq?.mock
    this.token = null
    this.expiresAt = 0
    this.lastInbound = new Map() // userOpenid -> { msgId, at }
    this.seq = new Map() // `${openid}:${msgId}` -> counter
    this.outbox = [] // mock mode
    this.gateway = null
    this.started = false
  }

  get apiBase() {
    return (this.cfg.qq?.apiBase || 'https://api.sgroup.qq.com').replace(/\/+$/, '')
  }

  get tokenUrl() {
    return this.cfg.qq?.tokenUrl || 'https://bots.qq.com/app/getAppAccessToken'
  }

  async start() {
    if (this.started) return
    this.started = true
    if (this.mock) {
      log('QQ client in mock mode')
      return
    }
    this.gateway = new QQGateway({
      intents: Number(this.cfg.qq?.intents) || 1 << 25,
      getToken: (force) => this.getToken(force),
      getGatewayUrl: async () => {
        const data = await this.api('GET', '/gateway')
        if (!data?.url) throw new Error('gateway url missing')
        return data.url
      },
      log,
    })
    this.gateway.on('dispatch', (msg) => {
      const evt = normalizeEvent(msg.t, msg.d)
      if (evt) this.emit('inbound', evt)
    })
    this.gateway.on('ready', (d) => log(`QQ gateway ready, session=${d?.session_id || '?'}`))
    this.gateway.on('resumed', () => log('QQ gateway resumed'))
    this.gateway.start()
  }

  stop() {
    this.gateway?.stop()
  }

  async getToken(force = false) {
    if (!force && this.token && Date.now() < this.expiresAt - 60_000) return this.token
    const res = await fetch(this.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: this.cfg.appId, clientSecret: this.cfg.clientSecret }),
      signal: AbortSignal.timeout(15_000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.access_token) {
      throw new Error(`QQ token request failed: ${res.status} ${data.code || ''} ${data.message || ''}`.trim())
    }
    this.token = data.access_token
    this.expiresAt = Date.now() + (Number(data.expires_in) || 7200) * 1000
    return this.token
  }

  async api(method, path, body) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getToken(attempt > 0)
      const res = await fetch(`${this.apiBase}${path}`, {
        method,
        headers: {
          authorization: `QQBot ${token}`,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      })
      const text = await res.text()
      let data
      try { data = text ? JSON.parse(text) : {} } catch { data = { raw: text.slice(0, 500) } }
      if (res.status === 401 && attempt === 0) {
        this.token = null
        continue
      }
      // QQ sometimes answers HTTP 200 with an error envelope (code/message).
      if (!res.ok || (typeof data.code === 'number' && data.code !== 0)) {
        const err = new Error(`QQ api ${method} ${path} -> ${res.status} ${data.code || ''} ${data.message || data.raw || ''}`.trim())
        err.status = res.status
        err.data = data
        throw err
      }
      return data
    }
    throw new Error('QQ api failed after token refresh')
  }

  rememberInbound(evt) {
    if (!evt?.userOpenid || !evt?.msgId) return
    this.lastInbound.set(evt.userOpenid, { msgId: evt.msgId, at: Date.now() })
  }

  nextSeq(openid, msgId) {
    const k = `${openid}:${msgId}`
    const n = (this.seq.get(k) || 0) + 1
    this.seq.set(k, n)
    return n
  }

  async postMessage(openid, body) {
    if (!openid) throw new Error('missing QQ openid')
    if (this.mock) {
      this.outbox.push({ at: Date.now(), userOpenid: openid, body })
      if (this.outbox.length > 500) this.outbox.splice(0, this.outbox.length - 500)
      try {
        ensureDirs()
        appendFileSync(join(logsDir(), 'outbox.jsonl'), JSON.stringify({ at: Date.now(), userOpenid: openid, body }) + '\n')
      } catch {}
      return { id: `mock-${Date.now()}`, mock: true }
    }
    return this.api('POST', `/v2/users/${encodeURIComponent(openid)}/messages`, body)
  }

  /** Send text; uses a passive reply when the user wrote within the QQ window, else a proactive message. */
  async sendText(openid, text) {
    if (!openid) throw new Error('no QQ openid')
    const recent = this.lastInbound.get(openid)
    const passive = recent && Date.now() - recent.at < PASSIVE_WINDOW_MS ? recent : null

    const chunks = chunkText(text)
    const results = []
    for (let i = 0; i < chunks.length; i++) {
      const body = { content: chunks[i], msg_type: 0 }
      if (passive) {
        body.msg_id = passive.msgId
        body.msg_seq = this.nextSeq(openid, passive.msgId)
      }
      try {
        results.push(await this.postMessage(openid, body))
      } catch (e) {
        logErr('sendText failed', e)
        if (passive && i === 0) {
          // Retry once as a proactive message; QQ quotas may still reject it.
          const retry = { content: chunks[i], msg_type: 0 }
          results.push(await this.postMessage(openid, retry))
        } else {
          throw e
        }
      }
      if (i < chunks.length - 1) await new Promise((r) => setTimeout(r, 120))
    }
    return results
  }

  async sendImage(openid, filePath) {
    if (!openid) throw new Error('no QQ openid')
    if (!filePath) throw new Error('no image path')
    if (this.mock) {
      this.outbox.push({ at: Date.now(), userOpenid: openid, body: { image: filePath } })
      return { mock: true }
    }
    let size = 0
    try { size = statSync(filePath).size } catch { throw new Error(`image not found: ${filePath}`) }
    if (size > 8 * 1024 * 1024) throw new Error(`image too large: ${size} bytes`)
    const data = readFileSync(filePath).toString('base64')
    const up = await this.api('POST', `/v2/users/${encodeURIComponent(openid)}/files`, {
      file_type: 1, file_data: data, srv_send_msg: false,
    })
    const fileInfo = up?.file_info
    if (!fileInfo) throw new Error(`image upload returned no file_info: ${JSON.stringify(up).slice(0, 200)}`)

    const body = { content: '', msg_type: 7, media: { file_info: fileInfo } }
    const recent = this.lastInbound.get(openid)
    if (recent && Date.now() - recent.at < PASSIVE_WINDOW_MS) {
      body.msg_id = recent.msgId
      body.msg_seq = this.nextSeq(openid, recent.msgId)
    }
    return this.postMessage(openid, body)
  }
}
