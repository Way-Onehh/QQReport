// Session registry: maps Claude session ids to short QQ codes and last-known state.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { ensureDirs, statePath } from '../lib/common.mjs'
import { logErr } from './log.mjs'

const SESSION_STALE_MS = 12 * 60 * 60 * 1000

function normalizeCode(id) {
  return String(id || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase()
}

export class Store {
  constructor() {
    this.sessions = new Map() // session_id -> session
    this.active = new Map() // QQ openid -> session_id (the developer's current session)
    this.saveTimer = null
    this.load()
  }

  load() {
    try {
      if (!existsSync(statePath())) return
      const raw = JSON.parse(readFileSync(statePath(), 'utf8'))
      if (raw.active && typeof raw.active === 'object') {
        for (const [openid, sessionId] of Object.entries(raw.active)) {
          if (openid && sessionId) this.active.set(openid, sessionId)
        }
      }
      for (const s of raw.sessions || []) {
        if (!s?.session_id) continue
        const fresh = Date.now() - (s.last_seen || 0) < SESSION_STALE_MS
        this.sessions.set(s.session_id, {
          ...s,
          // socket + token cannot be carried across a bridge restart
          socket: null,
          token: null,
          injectable: false,
          online: false,
          _stale: !fresh,
        })
      }
    } catch (e) {
      logErr('state load failed', e)
    }
  }

  save() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      try {
        ensureDirs()
        const sessions = [...this.sessions.values()].map((s) => ({
          session_id: s.session_id,
          code: s.code,
          cwd: s.cwd,
          transcript_path: s.transcript_path,
          source: s.source,
          mode: s.mode,
          online: s.online,
          last_seen: s.last_seen,
          started_at: s.started_at,
          chatOpenid: s.chatOpenid || null,
          last_assistant_message: (s.last_assistant_message || '').slice(0, 500),
          _stale: s._stale || false,
        }))
        const p = statePath()
        const active = Object.fromEntries(this.active)
        writeFileSync(p + '.tmp', JSON.stringify({ version: 1, saved_at: Date.now(), active, sessions }, null, 2))
        renameSync(p + '.tmp', p)
      } catch (e) {
        logErr('state save failed', e)
      }
    }, 400)
    this.saveTimer.unref?.()
  }

  codeFor(sessionId) {
    const hex = normalizeCode(sessionId)
    let len = 8
    if (hex.length < 8) len = hex.length
    while (true) {
      const candidate = hex.slice(0, len)
      const clash = [...this.sessions.values()].some(
        (s) => s.session_id !== sessionId && s.code === candidate,
      )
      if (!clash || len >= hex.length) return candidate
      len += 2
    }
  }

  touch(input) {
    const id = input.session_id
    if (!id) return null
    let s = this.sessions.get(id)
    if (!s) {
      s = {
        session_id: id,
        code: this.codeFor(id),
        mode: input.defaultMode || 'watch',
        started_at: Date.now(),
        online: true,
        injectable: false,
        last_seen: Date.now(),
        chatOpenid: null,
        last_assistant_message: '',
        last_stop_at: 0,
        last_notify_at: 0,
        last_notify_hash: '',
      }
      this.sessions.set(id, s)
    }
    if (input.defaultMode && !input.explicitMode) s.mode = s.mode || input.defaultMode
    if (input.cwd) s.cwd = input.cwd
    if (input.transcript_path) s.transcript_path = input.transcript_path
    if (input.source) s.source = input.source
    if (input.claude_pid) s.claude_pid = input.claude_pid
    if (input.entrypoint) s.entrypoint = input.entrypoint
    if (input.attended !== undefined && input.attended !== null) s.attended = input.attended
    if (input.socket) s.socket = input.socket
    if (input.token) s.token = input.token
    s.injectable = !!(s.socket && s.token)
    s.online = true
    s._stale = false
    s.last_seen = Date.now()
    this.save()
    return s
  }

  get(sessionId) {
    return this.sessions.get(sessionId) || null
  }

  findByCode(input) {
    const probe = normalizeCode(input)
    if (!probe) return null
    let exact = null
    let prefix = []
    for (const s of this.sessions.values()) {
      if (s.code === probe) { exact = s; break }
      if (s.code.startsWith(probe) || normalizeCode(s.session_id).startsWith(probe)) prefix.push(s)
    }
    if (exact) return exact
    if (prefix.length === 1) return prefix[0]
    if (prefix.length > 1) return { ambiguous: prefix }
    return null
  }

  list() {
    return [...this.sessions.values()].sort((a, b) => (b.last_seen || 0) - (a.last_seen || 0))
  }

  setMode(session, mode) {
    session.mode = mode
    this.save()
  }

  setChatOpenid(session, openid) {
    session.chatOpenid = openid || null
    this.save()
  }

  getActive(openid) {
    return this.active.get(openid) || null
  }

  setActive(openid, sessionId) {
    if (!openid) return
    if (sessionId) this.active.set(openid, sessionId)
    else this.active.delete(openid)
    this.save()
  }

  updateFromStop(session, lastAssistantMessage) {
    session.last_stop_at = Date.now()
    session.last_seen = Date.now()
    if (typeof lastAssistantMessage === 'string') session.last_assistant_message = lastAssistantMessage
    this.save()
  }

  end(sessionId, reason) {
    const s = this.sessions.get(sessionId)
    if (!s) return
    s.online = false
    s.injectable = false
    s.socket = null
    s.token = null
    s.ended_at = Date.now()
    s.end_reason = reason || null
    this.save()
  }
}
