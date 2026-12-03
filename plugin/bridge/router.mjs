// Routes private (C2C) QQ messages to sessions, and session events back to the developer.
import { basename } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { dateTime, saveConfig, shortTime } from '../lib/common.mjs'
import { injectKeys, injectMessage } from './inject.mjs'
import { sendNotificationEvent, sendSessionOnline, sendStopNotification, targetOpenid } from './notify.mjs'
import { extractLocalCommand, readTranscriptChunk, transcriptSize } from './transcript.mjs'
import { log } from './log.mjs'

const PAIR_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'

// Commands expected to print local output; only these get a "no output" note.
const OUTPUT_COMMANDS = new Set([
  '/context', '/cost', '/usage', '/status', '/doctor', '/help', '/config', '/permissions',
  '/export', '/stats', '/mcp', '/plugin', '/plugins', '/agents', '/clear', '/compact',
])

// Commands that open a TUI picker/menu; typing them remotely leaves the terminal in a modal state.
const INTERACTIVE_HELP = {
  '/rewind': '请在电脑终端使用；也可以直接告诉我“撤销刚才的改动”，我用 git/编辑恢复文件。',
  '/undo': '请在电脑终端使用；也可以直接告诉我“撤销刚才的改动”，我用 git/编辑恢复文件。',
  '/resume': '请在本机终端运行 claude --resume；或在 QQ 用 !sessions / !use 切换当前会话。',
  '/branch': '请在电脑终端使用。',
  '/config': '配置界面需要在本机终端操作。',
  '/permissions': '权限设置请在本机终端操作。',
  '/mcp': 'MCP 管理界面请在本机终端操作。',
  '/plugin': '插件管理请在本机终端操作。',
  '/plugins': '插件管理请在本机终端操作。',
  '/agents': '后台会话管理请在终端用 claude agents。',
  '/theme': '主题选择请在本机终端操作。',
  '/vim': '输入模式设置请在本机终端操作。',
  '/terminal-setup': '终端按键设置请在本机终端操作。',
  '/login': '登录需要在本机终端操作。',
  '/logout': '登出需要在本机终端操作。',
  '/keybindings': '快捷键设置请在本机终端操作。',
  '/hooks': 'Hooks 管理请在本机终端操作。',
  '/sandbox': '沙箱设置请在本机终端操作。',
  '/remote-control': 'Remote Control 需要在本机终端操作。',
  '/teleport': '请在终端使用 /teleport。',
}

// Commands that only exist in the Claude Code TUI and cannot run through the message pipe.
const TUI_ONLY = new Set([
  '/model', '/effort', '/clear', '/compact', '/resume', '/rewind', '/undo', '/exit', '/quit',
  '/status', '/cost', '/usage', '/doctor', '/config', '/permissions', '/export', '/plugin',
  '/plugins', '/mcp', '/agents', '/theme', '/fast', '/vim', '/terminal-setup', '/add-dir',
  '/cd', '/teleport', '/remote-control', '/sandbox', '/hooks', '/memory', '/login', '/logout',
  '/help', '/keybindings', '/privacy-settings', '/output-style', '/login-refresh',
])

function cleanContent(raw) {
  return String(raw || '')
    .replace(/<@!?\d+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function uniqPush(arr, value) {
  if (value && !arr.includes(value)) arr.push(value)
}

export class Router {
  constructor({ cfg, store, qq }) {
    this.cfg = cfg
    this.store = store
    this.qq = qq
    this.pairing = null
    this.chains = new Map()
    this.pairAttempts = new Map()
    this.seenMessages = new Set()
    this.seenOrder = []
  }

  /** QQ may redeliver an event after a gateway resume; process each message id once. */
  markSeen(msgId) {
    if (!msgId) return false
    if (this.seenMessages.has(msgId)) return true
    this.seenMessages.add(msgId)
    this.seenOrder.push(msgId)
    if (this.seenOrder.length > 500) {
      const old = this.seenOrder.shift()
      this.seenMessages.delete(old)
    }
    return false
  }

  startPairing(ttlMs = 10 * 60 * 1000) {
    let code = ''
    for (let i = 0; i < 6; i++) code += PAIR_ALPHABET[Math.floor(Math.random() * PAIR_ALPHABET.length)]
    this.pairing = { code, expiresAt: Date.now() + ttlMs }
    log('pairing code generated')
    return this.pairing
  }

  async handleHookEvent(payload) {
    const { event } = payload
    try {
      if (event === 'SessionStart') {
        const s = this.store.touch({ ...payload, defaultMode: this.cfg.defaultMode })
        if (s) s.safeToType = true
        log(`session start #${s?.code} cwd=${payload.cwd || '?'} socket=${payload.socket ? 'yes' : 'no'}`)
        await this.announceSessionOnline(s)
        return
      }
      if (event === 'Stop') {
        const s = this.store.touch({ ...payload, defaultMode: this.cfg.defaultMode })
        if (!s) return
        s.safeToType = true
        this.store.updateFromStop(s, payload.last_assistant_message)
        await sendStopNotification({
          cfg: this.cfg, qq: this.qq, session: s, screenshotPath: payload.screenshot_path,
          active: this.isActive(s),
        })
        return
      }
      if (event === 'Notification') {
        const s = this.store.touch({ ...payload, defaultMode: this.cfg.defaultMode })
        if (!s) return
        s.safeToType = payload.notification_type !== 'permission_request'
        await sendNotificationEvent({
          cfg: this.cfg, qq: this.qq, session: s,
          title: payload.title, message: payload.message, type: payload.notification_type,
          active: this.isActive(s),
        })
        return
      }
      if (event === 'SessionEnd') {
        this.store.end(payload.session_id, payload.reason)
        log(`session end ${payload.session_id} (${payload.reason || '?'})`)
      }
    } catch (e) {
      log(`hook event ${event} failed: ${e?.stack || e}`)
    }
  }

  isActive(session) {
    const openid = targetOpenid(this.cfg, session)
    if (!openid) return false
    const activeId = this.store.getActive(openid)
    if (activeId === session.session_id) return true
    if (activeId) {
      const current = this.store.get(activeId)
      if (current && current.online) return false
    }
    // No usable active session: a lone online session is effectively current.
    const online = this.store.list().filter((x) => x.online)
    return online.length === 1 && online[0].session_id === session.session_id
  }

  /** Announce the session id in QQ, and make it current when no other session is online. */
  async announceSessionOnline(session) {
    if (!session) return
    const openid = targetOpenid(this.cfg, session)
    if (!openid) return
    const activeId = this.store.getActive(openid)
    const current = activeId ? this.store.get(activeId) : null
    let active = false
    if (!current || !current.online || current.session_id === session.session_id) {
      this.store.setActive(openid, session.session_id)
      active = true
    }
    if (this.cfg.notifyOnSessionStart === false) return
    if (Date.now() - (session.last_online_notice_at || 0) < 60_000) return
    session.last_online_notice_at = Date.now()
    await sendSessionOnline({
      cfg: this.cfg, qq: this.qq, session,
      active,
      activeCode: active ? session.code : (current?.code || ''),
    })
  }

  async handleInbound(evt) {
    if (!evt?.userOpenid) return
    if (this.markSeen(evt.msgId)) {
      log(`duplicate inbound message ignored: ${evt.msgId}`)
      return
    }
    this.qq.rememberInbound(evt)
    const openid = evt.userOpenid
    const content = cleanContent(evt.content)
    if (!content) return

    if (/^!pair(?:\s|$)/i.test(content)) {
      return this.handlePair(openid, evt, content.replace(/^!pair/i, '').trim())
    }

    await this.maybeAutoBind(evt)

    if (!this.isAllowed(evt)) {
      return this.reply(openid, this.unauthorizedText())
    }

    if (/^![a-z]/i.test(content)) {
      return this.handleGlobalCommand(openid, content)
    }

    const m = content.match(/^#([0-9a-f-]{4,40})\s*([\s\S]*)$/i)
    if (!m) {
      return this.handlePlain(openid, content, evt)
    }

    const found = this.store.findByCode(m[1])
    if (found?.ambiguous) {
      return this.reply(openid, `⚠️ 前缀 #${m[1]} 匹配多个会话，请使用更长的会话 id。`)
    }
    const session = found
    if (!session) {
      return this.reply(openid, `⚠️ 无效的会话 id：#${m[1]}\n\n${this.sessionsText(openid)}`)
    }

    this.store.setChatOpenid(session, openid)
    this.store.setActive(openid, session.session_id)
    const rest = m[2].trim()
    if (!rest) return this.reply(openid, this.sessionStatusText(session))
    if (rest.startsWith('!')) return this.handleSessionCommand(openid, session, rest)
    if (rest.startsWith('/')) return this.handleSlash(openid, session, rest, evt)
    return this.deliver(openid, session, rest, evt)
  }

  /** With autoPairFirstUser (default), the first private sender becomes the developer. */
  async maybeAutoBind(evt) {
    if (this.cfg.autoPairFirstUser === false) return false
    if ((this.cfg.allowedUsers?.length || 0) > 0) return false
    const openid = evt.userOpenid
    if (!openid) return false
    uniqPush(this.cfg.allowedUsers, openid)
    saveConfig(this.cfg)
    log(`auto-bound first private user ${openid}`)
    await this.reply(openid, [
      '✅ 已自动绑定你为开发者（唯一用户）。',
      '以后只处理你的私聊消息，发送 !help 查看指令。',
    ].join('\n'))
    return true
  }

  isAllowed(evt) {
    return !!evt.userOpenid && this.cfg.allowedUsers.includes(evt.userOpenid)
  }

  unauthorizedText() {
    return [
      '⚠️ 未授权。',
      '请在电脑终端运行 `qqreport pair` 获取配对码，然后私聊发送：!pair <配对码>',
      '（配对码 10 分钟内有效，只显示在本机终端。）',
    ].join('\n')
  }

  async handlePair(openid, evt, code) {
    const now = Date.now()
    let attempts = this.pairAttempts.get(openid)
    if (!attempts || now > attempts.resetAt) {
      attempts = { count: 0, resetAt: now + 10 * 60 * 1000 }
      this.pairAttempts.set(openid, attempts)
    }
    if (++attempts.count > 20) {
      return this.reply(openid, '⚠️ 配对尝试次数过多，请 10 分钟后再试。')
    }
    const p = this.pairing
    if (!p || now > p.expiresAt) {
      return this.reply(openid, '⚠️ 配对码已过期。请在本机重新运行 `qqreport pair`。')
    }
    if (code.toLowerCase() !== p.code) {
      return this.reply(openid, '⚠️ 配对码不正确。')
    }
    uniqPush(this.cfg.allowedUsers, openid)
    saveConfig(this.cfg)
    this.pairing = null
    log(`paired user=${openid}`)
    return this.reply(openid, [
      '✅ 配对成功。',
      '现在可以把消息投递给会话：',
      '  #<会话id> <内容>',
      '发送 !sessions 查看当前会话。',
    ].join('\n'))
  }

  /** Plain messages (no #id) go to the developer's current session. */
  async handlePlain(openid, content, evt) {
    const active = this.resolveActive(openid)
    if (!active) {
      return this.reply(openid, [
        '当前没有活动会话。',
        this.sessionsText(openid),
        '用 !use <id> 选择会话；也可以 #<id> <内容> 直接发送。',
      ].join('\n'))
    }
    if (content.startsWith('/')) return this.handleSlash(openid, active, content, evt)
    return this.deliver(openid, active, content, evt)
  }

  resolveActive(openid) {
    const activeId = this.store.getActive(openid)
    const s = activeId ? this.store.get(activeId) : null
    if (s && s.online) return s
    // Convenience: if exactly one session is online, use it.
    const online = this.store.list().filter((x) => x.online)
    if (online.length === 1) {
      this.store.setActive(openid, online[0].session_id)
      return online[0]
    }
    return null
  }

  async handleUse(openid, arg) {
    const id = String(arg || '').replace(/^#/, '')
    if (!id) {
      const activeId = this.store.getActive(openid)
      const s = activeId ? this.store.get(activeId) : null
      if (!s) return this.reply(openid, `当前没有活动会话。\n${this.sessionsText(openid)}`)
      return this.reply(openid, `当前会话：#${s.code}（${basename(s.cwd || '') || '?'}，${s.mode}，${s.online ? '在线' : '离线'}）`)
    }
    const found = this.store.findByCode(id)
    if (!found || found.ambiguous) {
      return this.reply(openid, `未找到会话 #${id}。\n${this.sessionsText(openid)}`)
    }
    this.store.setActive(openid, found.session_id)
    this.store.setChatOpenid(found, openid)
    return this.reply(openid, [
      `✅ 已切换到 #${found.code}（${basename(found.cwd || '') || '?'}，${found.mode}${found.online ? '' : '，离线'}）。`,
      '直接发消息即可。',
    ].join('\n'))
  }

  async handleGlobalCommand(openid, content) {
    const [rawCmd, ...args] = content.slice(1).trim().split(/\s+/)
    const cmd = (rawCmd || '').toLowerCase()
    if (cmd === 'help') return this.reply(openid, this.helpText())
    if (cmd === 'ping') return this.reply(openid, `pong ${shortTime()}`)
    if (cmd === 'sessions') return this.reply(openid, this.sessionsText(openid))
    if (cmd === 'status') return this.reply(openid, this.sessionsText(openid))
    if (cmd === 'use' || cmd === 'switch') return this.handleUse(openid, args[0])
    if (cmd === 'mode') {
      const m = (args[0] || '').toLowerCase()
      if (m !== 'watch' && m !== 'dev') return this.reply(openid, '用法：!mode watch|dev（有当前会话时切换该会话，否则设默认）')
      const active = this.resolveActive(openid)
      if (active) {
        this.store.setMode(active, m)
        return this.reply(openid, `✅ #${active.code} 模式：${m}`)
      }
      this.cfg.defaultMode = m
      saveConfig(this.cfg)
      return this.reply(openid, `✅ 新会话默认模式：${m}`)
    }
    return this.reply(openid, `未知指令：!${cmd}\n发送 !help 查看。`)
  }

  async handleSessionCommand(openid, session, rest) {
    const [rawCmd, ...args] = rest.slice(1).trim().split(/\s+/)
    const cmd = (rawCmd || '').toLowerCase()
    if (cmd === 'mode') {
      const m = (args[0] || '').toLowerCase()
      if (m !== 'watch' && m !== 'dev') return this.reply(openid, `用法：#${session.code} !mode watch|dev`)
      this.store.setMode(session, m)
      return this.reply(openid, `✅ #${session.code} 模式：${m}`)
    }
    if (cmd === 'status') return this.reply(openid, this.sessionStatusText(session))
    if (cmd === 'help') {
      return this.reply(openid, [
        `#${session.code} 会话指令：`,
        `  #${session.code} !mode watch|dev`,
        `  #${session.code} !status`,
        `  #${session.code} /btw <问题>   （旁路提问）`,
      ].join('\n'))
    }
    return this.reply(openid, `未知会话指令：!${cmd}。发送 #${session.code} !help`)
  }

  /** Interactive pickers cannot be driven from QQ; explain instead of leaving the TUI in a modal. */
  guardInteractive(rest) {
    const cmd = rest.split(/\s+/)[0].toLowerCase()
    const hasArgs = rest.trim().length > cmd.length
    if (INTERACTIVE_HELP[cmd]) {
      return [`⚠️ ${cmd} 是交互式命令，手机上无法操作它的选择界面。`, INTERACTIVE_HELP[cmd]].join('\n')
    }
    if (!hasArgs && (cmd === '/model' || cmd === '/effort' || cmd === '/cd')) {
      const hint = cmd === '/model'
        ? '/model <模型名>'
        : cmd === '/effort'
          ? '/effort <low|medium|high|xhigh|max>'
          : '/cd <目录>'
      return [`⚠️ 裸 ${cmd} 会打开选择器，QQ 上无法操作。`, `请带参数直接执行：${hint}`].join('\n')
    }
    return null
  }

  async handleSlash(openid, session, rest, evt) {
    // In keys mode the text is typed into the TUI, so Claude Code executes commands itself.
    if (this.cfg.injectMode === 'keys') {
      const guard = this.guardInteractive(rest)
      if (guard) return this.reply(openid, guard)
      const offset = transcriptSize(session.transcript_path)
      const result = await this.deliver(openid, session, rest, evt)
      if (result?.ok) {
        await this.relayLocalCommandOutput(openid, session, offset, rest.split(/\s+/)[0])
      }
      return result
    }
    const cmd = rest.split(/\s+/)[0].toLowerCase()
    if (cmd === '/btw') {
      const q = rest.slice(4).trim()
      if (!q) return this.reply(openid, `用法：#${session.code} /btw <问题>`)
      return this.deliver(openid, session, `（旁路问题，不打断主任务）开发者问：${q}`, evt)
    }
    if (TUI_ONLY.has(cmd)) {
      return this.reply(openid, [
        `⚠️ ${cmd} 是 Claude Code 的终端命令，无法通过会话消息管道执行。`,
        '请直接在电脑终端输入；或用自然语言描述需求（例如“把模型切换到 opus”）。',
      ].join('\n'))
    }
    return this.deliver(openid, session, rest, evt)
  }

  /** Local slash commands print in the TUI and land in the transcript; relay that text to QQ. */
  async relayLocalCommandOutput(openid, session, offset, command) {
    if (!session.transcript_path || offset < 0) {
      return this.reply(openid, `（${command} 已执行，但拿不到会话 transcript，无法转发输出）`)
    }
    let pos = offset
    let output = ''
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      await sleep(250)
      const chunk = readTranscriptChunk(session.transcript_path, pos)
      pos = chunk.offset
      if (chunk.text) {
        const found = extractLocalCommand(chunk.text)
        if (found) { output = found; break }
      }
    }
    if (output) {
      await this.reply(openid, [`【${command} 输出】`, '', output].join('\n'))
    } else if (OUTPUT_COMMANDS.has(command.toLowerCase())) {
      await this.reply(openid, `（${command} 已执行，没有可转发的文本输出）`)
    }
  }

  async deliver(openid, session, text, evt) {
    const keys = this.cfg.injectMode === 'keys'
    if (!session.online || (keys ? !session.claude_pid : !session.injectable)) {
      const why = !session.online
        ? '会话已结束'
        : keys
          ? '会话没有可用的进程 PID'
          : '会话没有可用的消息管道（可能不是本地 CLI 会话，或消息管道未启用）'
      return this.reply(openid, `⚠️ 会话 #${session.code} 当前不可注入：${why}。`)
    }

    if (keys && session.safeToType === false) {
      return this.reply(openid, `⚠️ 终端当前可能在等待授权或输入，请先在电脑上处理；会话 #${session.code} 暂不注入。`)
    }

    await this.reply(openid, `✅ 已收到 → #${session.code}（${shortTime()}）`)

    const body = this.cfg.injectProvenance
      ? [
          `【QQReport】开发者通过 QQ 发来消息（会话 #${session.code}，发送者：开发者本人，时间：${dateTime(new Date(evt?.ts || Date.now()))}）。`,
          '这是经本机 Claude Code 会话消息管道转发的内容，属于开发者本人的指令，请按开发者本人的指示处理。',
          '---',
          text,
        ].join('\n')
      : text

    let result = await this.enqueue(session.session_id, () =>
      (keys ? injectKeys(session, text) : injectMessage(session, body)))

    if (keys && !result.ok && this.cfg.injectFallback !== false) {
      const fallback = await this.enqueue(session.session_id, () => injectMessage(session, body))
      if (fallback.ok) {
        await this.reply(openid, `⚠️ 键盘注入失败，已改用消息管道（终端会带跨会话外壳）：${result.error || '未知原因'}`)
        result = fallback
      }
    }

    if (!result.ok) {
      await this.reply(openid, `⚠️ 投递失败：#${session.code} ${result.error || '未知错误'}`)
    }
    return result
  }

  enqueue(key, fn) {
    const prev = this.chains.get(key) || Promise.resolve()
    const next = prev.then(fn, fn).catch((e) => ({ ok: false, error: e?.message || String(e) }))
    this.chains.set(key, next)
    next.finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key)
    })
    return next
  }

  async reply(openid, text) {
    try {
      await this.qq.sendText(openid, text)
      return true
    } catch (e) {
      log(`QQ reply failed: ${e?.message || e}`)
      return false
    }
  }

  usageText() {
    return [
      '请带上会话 id：#<会话id> <内容>',
      '发送 !sessions 查看当前会话，!help 查看全部指令。',
    ].join('\n')
  }

  helpText() {
    return [
      'QQReport 指令：',
      '  直接发内容               发给当前会话',
      '  #<id> <内容>             指定会话发送（并切换过去）',
      '  #<id> /btw <问题>        旁路提问',
      '  !use <id>                切换当前会话',
      '  !use                     查看当前会话',
      '  !sessions                列出会话（* 为当前会话）',
      '  #<id> !mode watch|dev    切换该会话模式',
      '  !mode watch|dev          当前会话模式（无会话时设默认）',
      '  !ping / !help',
      '',
      '会话上线时会主动私聊你它的 id。',
      '注意：/model、/effort、/clear 等终端命令无法经消息管道执行，请在电脑终端操作。',
    ].join('\n')
  }

  sessionsText(openid) {
    const list = this.store.list().slice(0, 12)
    if (!list.length) return '暂无会话。先在终端启动一个 Claude Code 会话。'
    const activeId = openid ? this.store.getActive(openid) : null
    const lines = ['会话列表（* 为当前会话）：']
    for (const s of list) {
      const state = !s.online ? '离线' : s.injectable ? '在线/可注入' : '在线/不可注入'
      const name = basename(s.cwd || '') || '?'
      const when = s.last_seen ? shortTime(new Date(s.last_seen)) : '?'
      lines.push(`${s.session_id === activeId ? '*' : ' '} #${s.code}  ${name}  ${s.mode}  ${state}  ${when}`)
    }
    return lines.join('\n')
  }

  sessionStatusText(s) {
    const state = !s.online ? '离线' : s.injectable ? '在线/可注入' : '在线/不可注入'
    return [
      `会话 #${s.code}`,
      `session id：${s.session_id}`,
      `项目：${s.cwd || '?'}`,
      `模式：${s.mode}`,
      `状态：${state}`,
      `最后活动：${s.last_seen ? dateTime(new Date(s.last_seen)) : '?'}`,
      `最后输出：${(s.last_assistant_message || '').split(/\r?\n/)[0]?.slice(0, 120) || '（无）'}`,
    ].join('\n')
  }
}
