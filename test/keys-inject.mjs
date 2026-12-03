// Verify keyboard injection into an isolated hidden console (never the user's terminal).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = join(ROOT, '.tmp-test', 'keys')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
const out = join(TMP, 'out.txt')
const target = join(ROOT, 'test', 'keys-target.mjs')
const nodeExe = process.execPath
const TEXT = '注入测试 INJECT_OK'

const ps = `$p = Start-Process -FilePath '${nodeExe.replace(/'/g, "''")}' -ArgumentList '"${target}" "${out}"' -WindowStyle Hidden -PassThru; $p.Id`
const pid = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' }).trim())
console.log('target pid', pid, 'text', TEXT)
if (!pid) process.exit(1)

let ready = false
for (let i = 0; i < 60; i++) {
  if (existsSync(out + '.ready')) { ready = true; break }
  await sleep(100)
}
if (!ready) {
  console.error('target console not ready', existsSync(out + '.notty') ? '(not a tty)' : '')
  try { execFileSync('taskkill', ['/PID', String(pid), '/F']) } catch {}
  process.exit(1)
}

const { injectKeys } = await import('../plugin/bridge/inject.mjs')
const result = await injectKeys({ claude_pid: pid }, TEXT)
console.log('inject result', result)

let got = null
for (let i = 0; i < 60; i++) {
  if (existsSync(out)) { got = readFileSync(out, 'utf8'); break }
  await sleep(100)
}
try { execFileSync('taskkill', ['/PID', String(pid), '/F']) } catch {}
console.log('captured:', JSON.stringify(got))

if (!result.ok) process.exit(1)
if (got !== TEXT) {
  console.error('FAIL — injected text not received')
  process.exit(1)
}
console.log('PASS — keyboard injection works in an isolated console')
