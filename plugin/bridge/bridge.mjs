#!/usr/bin/env node
// QQReport bridge daemon: local HTTP API for hooks/CLI + QQ bot gateway + session router.
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import {
  VERSION, ensureDirs, keyPath, loadConfig, saveConfig,
} from '../lib/common.mjs'
import { Store } from './store.mjs'
import { QQClient } from './qq.mjs'
import { Router } from './router.mjs'
import { log, logErr } from './log.mjs'

const startedAt = Date.now()

function ensureKey() {
  ensureDirs()
  try {
    const existing = readFileSync(keyPath(), 'utf8').trim()
    if (existing) return existing
  } catch {}
  const key = randomBytes(16).toString('hex')
  writeFileSync(keyPath(), key, { encoding: 'utf8', mode: 0o600 })
  return key
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try { resolve(JSON.parse(text)) } catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function safeSession(s, activeIds) {
  return {
    code: s.code,
    session_id: s.session_id,
    cwd: s.cwd,
    mode: s.mode,
    online: s.online,
    injectable: s.injectable,
    active: !!(activeIds && activeIds.has(s.session_id)),
    source: s.source,
    started_at: s.started_at,
    last_seen: s.last_seen,
    last_assistant_message: (s.last_assistant_message || '').slice(0, 200),
    chatOpenid: s.chatOpenid || null,
  }
}

const cfg = loadConfig()
const key = ensureKey()
const store = new Store()
const qq = new QQClient({ cfg })
const router = new Router({ cfg, store, qq })

qq.on('inbound', (evt) => {
  router.handleInbound(evt).catch((e) => logErr('inbound failed', e))
})

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const path = url.pathname

  if (path === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      version: VERSION,
      mock: !!cfg.qq?.mock,
      sessions: store.list().length,
      uptime_ms: Date.now() - startedAt,
    })
  }

  if (!path.startsWith('/api/')) {
    return sendJson(res, 404, { error: 'not found' })
  }

  const provided = req.headers['x-qqreport-key'] || url.searchParams.get('key')
  if (provided !== key) {
    return sendJson(res, 401, { error: 'unauthorized' })
  }

  try {
    if (path === '/api/event' && req.method === 'POST') {
      const body = await readBody(req)
      sendJson(res, 202, { ok: true })
      void router.handleHookEvent(body)
      return
    }

    if (path === '/api/session/end' && req.method === 'POST') {
      const body = await readBody(req)
      sendJson(res, 202, { ok: true })
      void router.handleHookEvent({ ...body, event: 'SessionEnd' })
      return
    }

    if (path === '/api/pair/start' && req.method === 'POST') {
      const p = router.startPairing()
      return sendJson(res, 200, { ok: true, code: p.code, expires_at: p.expiresAt })
    }

    if (path === '/api/status' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        version: VERSION,
        mock: !!cfg.qq?.mock,
        uptime_ms: Date.now() - startedAt,
        defaultMode: cfg.defaultMode,
        injectMode: cfg.injectMode || 'pipe',
        configured: !!(cfg.qq?.mock || (cfg.appId && cfg.clientSecret)),
        allowedUsers: cfg.allowedUsers.length,
        pairing: router.pairing && Date.now() < router.pairing.expiresAt,
        sessions: store.list().map((s) => safeSession(s, new Set(store.active.values()))),
      })
    }

    if (path === '/api/dev/inbound' && req.method === 'POST') {
      const body = await readBody(req)
      const before = qq.outbox.length
      const evt = {
        userOpenid: body.userOpenid || body.user_openid || cfg.allowedUsers[0] || 'dev-user',
        msgId: body.msgId || `dev-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        content: String(body.content || ''),
        ts: Date.now(),
      }
      await router.handleInbound(evt)
      return sendJson(res, 200, { ok: true, outbox: qq.outbox.slice(before) })
    }

    if (path === '/api/dev/outbox' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, outbox: qq.outbox.slice(-200) })
    }

    if (path === '/api/config' && req.method === 'POST') {
      const body = await readBody(req)
      if (body.defaultMode === 'watch' || body.defaultMode === 'dev') {
        cfg.defaultMode = body.defaultMode
        saveConfig(cfg)
      }
      return sendJson(res, 200, { ok: true, defaultMode: cfg.defaultMode })
    }

    if (path === '/api/shutdown' && req.method === 'POST') {
      sendJson(res, 200, { ok: true })
      setTimeout(() => shutdown('api'), 50)
      return
    }

    return sendJson(res, 404, { error: 'not found' })
  } catch (e) {
    logErr(`http ${path} failed`, e)
    return sendJson(res, 500, { error: e?.message || String(e) })
  }
})

server.on('error', (e) => {
  logErr('bridge server error', e)
  if (e.code === 'EADDRINUSE') {
    log('another bridge instance is already listening; exiting')
    process.exit(0)
  }
})

server.listen(Number(cfg.bridgePort) || 47653, '127.0.0.1', () => {
  log(`bridge listening on 127.0.0.1:${cfg.bridgePort || 47653} version=${VERSION} mock=${!!cfg.qq?.mock} pairUsers=${cfg.allowedUsers.length}`)
})

qq.start().catch((e) => logErr('QQ start failed', e))

process.on('uncaughtException', (e) => logErr('uncaughtException', e))
process.on('unhandledRejection', (e) => logErr('unhandledRejection', e))

function shutdown(sig) {
  log(`shutting down (${sig})`)
  try { store.save() } catch {}
  try { qq.stop() } catch {}
  try { server.close() } catch {}
  setTimeout(() => process.exit(0), 200)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
