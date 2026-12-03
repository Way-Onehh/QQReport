import { appendLog } from '../lib/common.mjs'

export function log(...parts) {
  const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')
  appendLog('bridge.log', line)
}

export function logErr(prefix, err) {
  const msg = err instanceof Error ? err.stack || err.message : String(err)
  appendLog('bridge.log', `${prefix}: ${msg}`)
}
