// Read local slash-command output from a Claude Code transcript (.jsonl).
import { statSync, openSync, readSync, closeSync } from 'node:fs'

export function transcriptSize(path) {
  try { return statSync(path).size } catch { return -1 }
}

/** Read complete new lines after a byte offset; never splits a JSONL line. */
export function readTranscriptChunk(path, offset) {
  if (!path) return { text: '', offset }
  let size
  try { size = statSync(path).size } catch { return { text: '', offset } }
  if (size <= offset) return { text: '', offset }
  const len = size - offset
  const buf = Buffer.alloc(len)
  let fd
  try {
    fd = openSync(path, 'r')
    readSync(fd, buf, 0, len, offset)
  } catch {
    return { text: '', offset }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  const chunk = buf.toString('utf8')
  const nl = chunk.lastIndexOf('\n')
  if (nl < 0) return { text: '', offset }
  const complete = chunk.slice(0, nl)
  return { text: complete, offset: offset + Buffer.byteLength(complete, 'utf8') + 1 }
}

export function stripAnsi(s) {
  return String(s)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
}

/** Drop decorative block bars and collapse blank lines so the text reads on a phone. */
export function cleanLocalOutput(text) {
  const lines = stripAnsi(text).replace(/\r/g, '').split('\n')
  const kept = lines.filter((line) => {
    const t = line.trim()
    if (!t) return true
    const blocks = (t.match(/[⛀⛁]/g) || []).length
    return blocks / t.length < 0.35
  })
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** Extract <local-command-stdout> text from new transcript lines. */
export function extractLocalCommand(text) {
  let found = ''
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type === 'system' && ev.subtype === 'local_command' && typeof ev.content === 'string') {
      const m = ev.content.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/)
      if (m) found += (found ? '\n' : '') + m[1]
    }
  }
  return cleanLocalOutput(found)
}
