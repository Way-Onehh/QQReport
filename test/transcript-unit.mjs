// Unit test for reading local slash-command output from a transcript.
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = join(ROOT, '.tmp-test', 'transcript')
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
const file = join(TMP, 'session.jsonl')

function expect(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
  console.log('ok -', msg)
}

const ansi = '\u001b[1mContext usage\u001b[22m\n⛀ ⛁ ⛁ ⛁ ⛁\n\u001b[38;2;153;153;153m486.8k/1m tokens (49%)\u001b[39m'
const line = JSON.stringify({
  type: 'system',
  subtype: 'local_command',
  content: `<local-command-stdout>${ansi}</local-command-stdout>`,
})
writeFileSync(file, line + '\n')

const { readTranscriptChunk, extractLocalCommand, transcriptSize } = await import('../plugin/bridge/transcript.mjs')

const size = transcriptSize(file)
expect(size > 0, 'reads transcript size')

const chunk = readTranscriptChunk(file, 0)
const out = extractLocalCommand(chunk.text)
expect(out.includes('Context usage'), 'extracts local command output')
expect(out.includes('486.8k/1m tokens'), 'keeps useful values')
expect(!out.includes('\u001b'), 'strips ANSI escapes')
expect(!out.includes('⛀'), 'drops decorative block bars')

// Only new lines after an offset
writeFileSync(file, line + '\n' + JSON.stringify({
  type: 'system', subtype: 'local_command', content: '<local-command-stdout>second output</local-command-stdout>',
}) + '\n')
const chunk2 = readTranscriptChunk(file, chunk.offset)
const out2 = extractLocalCommand(chunk2.text)
expect(out2.includes('second output'), 'reads appended output from the offset')
expect(!out2.includes('Context usage'), 'does not re-read earlier lines')

console.log('\nPASS — transcript unit tests')
