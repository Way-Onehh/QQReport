#!/usr/bin/env node
// QQReport hook entry point.
// Never blocks Claude Code and never writes to stdout (stdout is parsed by the harness).
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  PLUGIN_ROOT, VERSION, configExists, ensureBridge, ensureDirs, getBridgeKey, httpJson,
  inboxDir, loadConfig, logPlugin, readStdinJson,
} from '../lib/common.mjs'

const event = process.argv[2] || 'Unknown'

function runCapture(mode) {
  return new Promise((resolve) => {
    if (!mode || mode === 'off') return resolve(null)
    ensureDirs()
    const out = join(inboxDir(), `shot-${Date.now()}.png`)
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        join(PLUGIN_ROOT, 'hooks', 'capture.ps1'), '-Mode', mode, '-Out', out],
      { timeout: 8000, windowsHide: true },
      (err) => {
        if (err) logPlugin(`screenshot failed: ${err.message}`)
        resolve(!err && existsSync(out) ? out : null)
      },
    )
  })
}

async function main() {
  const input = await readStdinJson().catch(() => ({}))
  if (!configExists()) return
  const cfg = loadConfig()
  if (!cfg || (!cfg.qq?.mock && !(cfg.appId && cfg.clientSecret))) return

  const sessionId = input.session_id || process.env.CLAUDE_CODE_SESSION_ID || ''
  const base = {
    event,
    plugin_version: VERSION,
    session_id: sessionId,
    cwd: input.cwd || process.cwd(),
    transcript_path: input.transcript_path || null,
    socket: process.env.CLAUDE_CODE_MESSAGING_SOCKET || null,
    token: process.env.CLAUDE_CODE_MESSAGING_TOKEN || null,
    claude_pid: process.env.CLAUDE_PID || null,
    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT || null,
    attended: process.env.CLAUDE_CODE_SESSION_ATTENDED || null,
  }

  if (event === 'SessionEnd') {
    // SessionEnd hooks are killed quickly: best-effort only, never start a bridge here.
    await httpJson('/api/session/end', {
      method: 'POST', body: { ...base, reason: input.reason || null }, timeoutMs: 800,
      key: getBridgeKey(), cfg,
    }).catch(() => {})
    return
  }

  const up = await ensureBridge(cfg)
  if (!up) {
    logPlugin(`bridge unavailable for ${event} (session ${sessionId})`)
    return
  }

  const payload = { ...base }
  if (event === 'SessionStart') {
    payload.source = input.source || null
  } else if (event === 'Stop') {
    payload.last_assistant_message = input.last_assistant_message || null
    payload.stop_hook_active = input.stop_hook_active === true
    payload.screenshot_path = await runCapture(cfg.screenshot)
  } else if (event === 'Notification') {
    payload.title = input.title || null
    payload.message = input.message || null
    payload.notification_type = input.notification_type || null
  }

  await httpJson('/api/event', {
    method: 'POST', body: payload, timeoutMs: 5000, key: getBridgeKey(), cfg,
  }).catch((e) => logPlugin(`event ${event} failed: ${e.message}`))
}

const guard = setTimeout(() => process.exit(0), 18000)
guard.unref?.()
main()
  .catch((e) => logPlugin(`hook crashed: ${e?.stack || e}`))
  .finally(() => process.exit(0))
