// Inject a user message into a live Claude Code session through its local named-pipe.
// Protocol (Claude Code >= 2.1.x): newline-delimited JSON
//   {"type":"auth","token":"..."}
//   {"type":"user","message":{"role":"user","content":"..."}}
import net from 'node:net'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { PLUGIN_ROOT } from '../lib/common.mjs'

export function injectMessage(session, content, { timeoutMs = 1800 } = {}) {
  return new Promise((resolve) => {
    if (!session?.socket || !session?.token) {
      return resolve({ ok: false, error: '该会话没有可用的消息管道（socket/token 缺失）' })
    }
    let settled = false
    let sock = null
    let wroteAt = 0
    const done = (result) => {
      if (settled) return
      settled = true
      try { sock?.destroy() } catch {}
      resolve(result)
    }
    try {
      sock = net.connect(session.socket)
    } catch (e) {
      return resolve({ ok: false, error: e.message })
    }
    sock.setTimeout(timeoutMs, () => done({ ok: false, error: '会话消息管道无响应（超时）' }))
    sock.on('connect', () => {
      try {
        sock.write(JSON.stringify({ type: 'auth', token: session.token }) + '\n')
        sock.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n')
        wroteAt = Date.now()
      } catch (e) {
        return done({ ok: false, error: e.message })
      }
      // Staying connected past the auth check is our delivery signal.
      setTimeout(() => done({ ok: true }), 450)
    })
    sock.on('error', (e) => done({ ok: false, error: e.message }))
    sock.on('close', () => {
      if (wroteAt && Date.now() - wroteAt > 150) done({ ok: true })
      else done({ ok: false, error: '会话消息管道在写入后立即关闭（token 可能已失效）' })
    })
  })
}

/**
 * Type text into the session's terminal as real keyboard input (no cross-session wrapper).
 * Requires the Claude process to have a Win32 console (Windows Terminal, conhost).
 */
export function injectKeys(session, content, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    const pid = Number(session?.claude_pid)
    if (!pid) return resolve({ ok: false, error: '缺少会话进程 PID' })
    const b64 = Buffer.from(String(content ?? ''), 'utf8').toString('base64')
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        join(PLUGIN_ROOT, 'bridge', 'type-into-console.ps1'),
        '-TargetPid', String(pid), '-TextBase64', b64],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          return resolve({ ok: false, error: String(stderr || err.message).trim().slice(0, 300) })
        }
        const out = String(stdout || '')
        if (!out.includes('OK')) {
          return resolve({ ok: false, error: (out || String(stderr || '')).trim().slice(0, 300) })
        }
        resolve({ ok: true })
      },
    )
  })
}
