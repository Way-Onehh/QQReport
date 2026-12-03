// Format and deliver session events to the developer's QQ private chat.
// Everything here is plugin-driven (no AI round-trip).
import { basename } from 'node:path'
import { logErr } from './log.mjs'

const MAX_TEXT_CHARS = 6000
const MAX_TEXT_CHUNKS = 4
const CHUNK_LIMIT = 1300

/** Notifications always go to the developer: the chat that last messaged, else the first paired user. */
export function targetOpenid(cfg, session) {
  return session?.chatOpenid || cfg.allowedUsers?.[0] || null
}

function projectName(cwd) {
  if (!cwd) return '未知项目'
  return basename(cwd) || cwd
}

/** Remove the markdown that QQ renders as literal noise, keeping code blocks verbatim. */
function plainText(text) {
  let s = text
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '[图片] $1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, '———')
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, '')
    .replace(/^\s*\|(.+)\|\s*$/gm, (_, inner) => inner.split('|').map((x) => x.trim()).filter(Boolean).join(' · '))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
  return s.trim()
}

export function toPlain(input) {
  const s = String(input || '').replace(/\r\n/g, '\n')
  const parts = s.split(/(```[^\n]*\n[\s\S]*?```)/g)
  return parts
    .map((part) => {
      const fenced = part.match(/^```[^\n]*\n([\s\S]*?)```$/)
      if (fenced) return fenced[1].trimEnd()
      return plainText(part)
    })
    .filter((x) => x !== '')
    .join('\n')
    .trim()
}

function chunkForQQ(text, limit = CHUNK_LIMIT) {
  const out = []
  let s = String(text ?? '')
  while (s.length > limit) {
    let cut = s.lastIndexOf('\n', limit)
    if (cut < limit * 0.4) cut = s.lastIndexOf(' ', limit)
    if (cut < limit * 0.4) cut = limit
    out.push(s.slice(0, cut))
    s = s.slice(cut).replace(/^\n+/, '')
  }
  if (s) out.push(s)
  return out.length ? out : ['']
}

async function deliver({ qq, openid, text }) {
  if (!openid) return false
  try {
    await qq.sendText(openid, text)
    return true
  } catch (e) {
    logErr('QQ send failed', e)
    return false
  }
}

function replyHint(code, active) {
  return active ? '直接回复即可' : `回复 #${code} 内容，或 !use #${code} 切换`
}

export async function sendSessionOnline({ cfg, qq, session, active, activeCode }) {
  const openid = targetOpenid(cfg, session)
  if (!openid) return false
  const code = session.code
  const parts = [`【上线】#${code}`, projectName(session.cwd)]
  if (active) parts.push('已是当前会话，直接发消息即可')
  else parts.push(`当前 #${activeCode || '?'}，切换 !use #${code}`)
  return deliver({ qq, openid, text: parts.join(' · ') })
}

export async function sendStopNotification({ cfg, qq, session, screenshotPath, active }) {
  const openid = targetOpenid(cfg, session)
  if (!openid) return false
  const last = session.last_assistant_message || ''
  const hash = `${last.length}:${last.slice(0, 64)}`
  const now = Date.now()
  if (session.last_notify_hash === hash && now - (session.last_notify_at || 0) < 6000) return false
  session.last_notify_hash = hash
  session.last_notify_at = now

  const code = session.code
  const proj = projectName(session.cwd)
  const mode = session.mode === 'dev' ? 'dev' : 'watch'
  const hint = replyHint(code, active)
  // Full reply in both modes; QQ wraps to the bubble width itself.
  const header = mode === 'dev'
    ? `【开发】#${code} 已完成 · ${proj}`
    : `【值守】#${code} 已完成 · ${proj}`

  const body = toPlain(last) || '（本轮没有文本输出）'
  const trimmed = body.length > MAX_TEXT_CHARS ? body.slice(0, MAX_TEXT_CHARS) + '\n…（已截断）' : body
  const chunks = chunkForQQ(trimmed).slice(0, MAX_TEXT_CHUNKS)
  let ok = false
  for (let i = 0; i < chunks.length; i++) {
    const head = i === 0
      ? `${header}\n\n`
      : `#${code}（${i + 1}/${chunks.length}）\n`
    const tail = i === chunks.length - 1 ? `\n\n${hint}` : ''
    const sent = await deliver({ qq, openid, text: head + chunks[i] + tail })
    ok = sent || ok
    if (!sent) break
  }

  if (ok && screenshotPath && mode === 'dev') {
    try {
      await qq.sendImage(openid, screenshotPath)
    } catch (e) {
      logErr('screenshot send failed', e)
      await deliver({ qq, openid, text: `（截图发送失败，本机路径：${screenshotPath}）` })
    }
  }
  return ok
}

export async function sendNotificationEvent({ cfg, qq, session, title, message, type, active }) {
  const openid = targetOpenid(cfg, session)
  if (!openid) return false
  const code = session.code
  const proj = projectName(session.cwd)

  // idle_prompt usually follows a Stop notification; avoid double pings.
  if (type !== 'permission_request' && Date.now() - (session.last_notify_at || 0) < 8000) return false

  const text = type === 'permission_request'
    ? [
        `【需要授权】#${code} · ${proj}`,
        `Claude 请求：${message || title || '（未提供详情）'}`,
        '请在电脑终端确认；QQ 回复不能代替。',
      ].join('\n')
    : type === 'idle_prompt'
      ? [
          `【等待输入】#${code} · ${proj}`,
          message ? `Claude：${message}` : 'Claude 正在等待你的指令。',
          replyHint(code, active),
        ].join('\n')
      : [
          `【通知】#${code} · ${proj}`,
          `${title || ''}${title && message ? '：' : ''}${message || ''}`.trim() || '(无内容)',
        ].join('\n')

  session.last_notify_at = Date.now()
  return deliver({ qq, openid, text })
}
