// QQ official bot WebSocket gateway client (Identify / Heartbeat / Resume).
import { EventEmitter } from 'node:events'

const MAX_BACKOFF_MS = 60_000

export class QQGateway extends EventEmitter {
  constructor({ intents, getToken, getGatewayUrl, log }) {
    super()
    this.intents = intents
    this.getToken = getToken
    this.getGatewayUrl = getGatewayUrl
    this.log = log || (() => {})
    this.running = false
    this.ws = null
    this.resume = null
    this.backoff = 1000
    this.closed = false
    this.loopPromise = null
  }

  start() {
    if (this.running) return
    this.running = true
    this.loopPromise = this.loop()
  }

  stop() {
    this.running = false
    try { this.ws?.close() } catch {}
  }

  async loop() {
    while (this.running) {
      try {
        await this.runOnce()
      } catch (e) {
        this.log(`gateway error: ${e?.message || e}`)
      }
      if (!this.running) break
      const wait = this.backoff
      this.backoff = Math.min(MAX_BACKOFF_MS, Math.round(this.backoff * 1.8))
      await new Promise((r) => setTimeout(r, wait))
    }
  }

  async runOnce() {
    const token = await this.getToken(false)
    const url = await this.getGatewayUrl()
    await this.connect(url, token)
  }

  connect(url, token) {
    return new Promise((resolve) => {
      let finished = false
      let heartbeat = null
      let seq = this.resume?.seq ?? null
      const finish = () => {
        if (finished) return
        finished = true
        if (heartbeat) clearInterval(heartbeat)
        try { this.ws?.close() } catch {}
        resolve()
      }

      let ws
      try {
        ws = new WebSocket(url)
      } catch (e) {
        this.log(`websocket open failed: ${e.message}`)
        return resolve()
      }
      this.ws = ws

      ws.onopen = () => this.log('gateway socket open')

      ws.onmessage = (event) => {
        let msg
        try { msg = JSON.parse(typeof event.data === 'string' ? event.data : '') } catch { return }
        if (typeof msg.s === 'number') {
          seq = msg.s
          if (this.resume) this.resume.seq = seq
        }
        switch (msg.op) {
          case 10: {
            const interval = Number(msg.d?.heartbeat_interval) || 30_000
            const payload = this.resume
              ? { op: 6, d: { token: `QQBot ${token}`, session_id: this.resume.sessionId, seq: this.resume.seq } }
              : {
                  op: 2,
                  d: {
                    token: `QQBot ${token}`,
                    intents: this.intents,
                    shard: [0, 1],
                    properties: { $os: 'windows', $browser: 'qqreport', $device: 'qqreport' },
                  },
                }
            try { ws.send(JSON.stringify(payload)) } catch (e) { this.log(`identify failed: ${e.message}`) }
            if (heartbeat) clearInterval(heartbeat)
            heartbeat = setInterval(() => {
              try { ws.send(JSON.stringify({ op: 1, d: seq })) } catch {}
            }, interval)
            break
          }
          case 0: {
            if (msg.t === 'READY') {
              this.backoff = 1000
              this.resume = { sessionId: msg.d?.session_id, seq }
              this.emit('ready', msg.d)
            } else if (msg.t === 'RESUMED') {
              this.backoff = 1000
              this.emit('resumed')
            } else if (msg.t) {
              this.emit('dispatch', msg)
            }
            break
          }
          case 7: {
            this.log('gateway asked to reconnect')
            finish()
            break
          }
          case 9: {
            this.log('gateway invalid session, clearing resume state')
            this.resume = null
            finish()
            break
          }
          case 11:
          default:
            break
        }
      }

      ws.onclose = () => {
        this.log('gateway socket closed')
        finish()
      }
      ws.onerror = () => {
        try { ws.close() } catch {}
      }
    })
  }
}
