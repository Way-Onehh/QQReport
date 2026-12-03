// Target process for the keyboard-injection test: raw console, waits for one line.
import { writeFileSync } from 'node:fs'

const out = process.argv[2]
if (!out) process.exit(2)
writeFileSync(out + '.pid', String(process.pid))
if (!process.stdin.isTTY) {
  writeFileSync(out + '.notty', '1')
  process.exit(3)
}
process.stdin.setRawMode(true)
process.stdin.resume()
writeFileSync(out + '.ready', '1')

let buf = ''
process.stdin.on('data', (d) => {
  buf += d.toString('utf8')
  if (buf.includes('\r') || buf.includes('\n')) {
    writeFileSync(out, buf.replace(/[\r\n]/g, '').trim(), 'utf8')
    process.exit(0)
  }
})
setTimeout(() => process.exit(4), 12_000)
