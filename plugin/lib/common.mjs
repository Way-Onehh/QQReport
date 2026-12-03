// Shared helpers for the QQReport plugin hooks, CLI and bridge.
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, statSync, renameSync,
} from 'node:fs'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const VERSION = '0.1.0'
export const DEFAULT_PORT = 47653

export const DEFAULT_CONFIG = {
  version: 1,
  appId: '',
  clientSecret: '',
  defaultMode: 'watch', // watch | dev
  autoPairFirstUser: true, // first private message binds the developer automatically
  notifyOnSessionStart: true, // announce a session's id in QQ when it comes online
  injectMode: 'pipe', // pipe = session message pipe (cross-session wrapper) | keys = type into the terminal
  injectFallback: true, // in keys mode, fall back to the pipe if typing fails
  allowedUsers: [], // QQ openids allowed to talk to the bot (private chat only)
  bridgePort: DEFAULT_PORT,
  screenshot: 'off', // off | console | screen
  injectProvenance: true,
  qq: {
    apiBase: 'https://api.sgroup.qq.com',
    tokenUrl: 'https://bots.qq.com/app/getAppAccessToken',
    intents: 33554432, // GROUP_AND_C2C_EVENT (1 << 25)
    mock: false,
  },
}

export function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

export function stateDir() {
  return join(claudeConfigDir(), 'qqreport')
}

export function logsDir() {
  return join(stateDir(), 'logs')
}

export function inboxDir() {
  return join(stateDir(), 'inbox')
}

export function configPath() {
  return join(stateDir(), 'config.json')
}

export function keyPath() {
  return join(stateDir(), 'bridge.key')
}

export function statePath() {
  return join(stateDir(), 'state.json')
}

export function ensureDirs() {
  mkdirSync(logsDir(), { recursive: true })
  mkdirSync(inboxDir(), { recursive: true })
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function mergeConfig(base, extra) {
  if (!isPlainObject(extra)) return extra === undefined ? base : extra
  const out = { ...base }
  for (const [k, v] of Object.entries(extra)) {
    out[k] = isPlainObject(v) && isPlainObject(base?.[k]) ? mergeConfig(base[k], v) : v
  }
  return out
}

export function loadConfig() {
  try {
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'))
    return mergeConfig(structuredClone(DEFAULT_CONFIG), raw)
  } catch {
    return structuredClone(DEFAULT_CONFIG)
  }
}

export function saveConfig(cfg) {
  ensureDirs()
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2), { encoding: 'utf8' })
}

export function configExists() {
  return existsSync(configPath())
}

export function isConfigured(cfg) {
  return !!(cfg && (cfg.qq?.mock || (cfg.appId && cfg.clientSecret)))
}

export function getBridgeKey() {
  try {
    return readFileSync(keyPath(), 'utf8').trim()
  } catch {
    return ''
  }
}

export function bridgeBase(cfg) {
  return `http://127.0.0.1:${cfg?.bridgePort || DEFAULT_PORT}`
}

export function appendLog(file, line) {
  try {
    ensureDirs()
    const p = join(logsDir(), file)
    if (existsSync(p) && statSync(p).size > 1024 * 1024) renameSync(p, p + '.1')
    appendFileSync(p, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // logging must never break a hook
  }
}

export function logPlugin(line) {
  appendLog('plugin.log', line)
}

export async function httpJson(urlPath, { method = 'POST', body, timeoutMs = 2500, key, cfg } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (key) headers['x-qqreport-key'] = key
  const res = await fetch(`${bridgeBase(cfg)}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let data
  try { data = text ? JSON.parse(text) : {} } catch { data = { raw: text } }
  if (!res.ok) {
    const err = new Error(`bridge ${res.status}: ${data.error || data.raw || res.statusText}`)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

export async function bridgeHealthy(cfg, timeoutMs = 300) {
  try {
    const res = await fetch(`${bridgeBase(cfg)}/api/health`, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok
  } catch {
    return false
  }
}

let spawnPromise = null

function spawnBridge() {
  try {
    ensureDirs()
    const child = spawn(process.execPath, [join(PLUGIN_ROOT, 'bridge', 'bridge.mjs')], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    })
    child.unref()
    logPlugin('spawned bridge')
  } catch (e) {
    logPlugin(`failed to spawn bridge: ${e.message}`)
  }
}

/**
 * Make sure the bridge daemon is running, starting it detached when needed.
 * Returns true when /api/health answers.
 */
export async function ensureBridge(cfg, { waitMs = 3000 } = {}) {
  if (!isConfigured(cfg) || !configExists()) return false
  if (await bridgeHealthy(cfg, 250)) return true
  if (!spawnPromise) {
    spawnPromise = Promise.resolve(spawnBridge())
    setTimeout(() => { spawnPromise = null }, 5000).unref?.()
  }
  await spawnPromise
  const t0 = Date.now()
  while (Date.now() - t0 < waitMs) {
    if (await bridgeHealthy(cfg, 200)) return true
    await sleep(80)
  }
  return false
}

/** Short, human-typable code derived from a Claude session id. */
export function sessionCode(sessionId) {
  return String(sessionId || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase().slice(0, 8) || 'unknown'
}

export function readStdinJson() {
  return new Promise((resolve) => {
    const chunks = []
    const timer = setTimeout(() => resolve({}), 1500)
    process.stdin.on('data', (c) => chunks.push(c))
    process.stdin.on('end', () => {
      clearTimeout(timer)
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try { resolve(JSON.parse(text)) } catch { resolve({}) }
    })
    process.stdin.on('error', () => { clearTimeout(timer); resolve({}) })
  })
}

export function shortTime(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function dateTime(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
