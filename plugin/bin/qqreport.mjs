#!/usr/bin/env node
// QQReport CLI: setup, pairing, bridge management, status and mock-QQ testing.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import readline from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  PLUGIN_ROOT, VERSION, configExists, configPath, ensureBridge, bridgeHealthy, getBridgeKey,
  httpJson, isConfigured, loadConfig, logsDir, saveConfig, shortTime, stateDir,
} from '../lib/common.mjs'

const argv = process.argv.slice(2)
const cmd = argv[0] || 'help'
const rest = argv.slice(1)

function flag(name, fallback) {
  const i = rest.indexOf(`--${name}`)
  if (i < 0) return fallback
  const v = rest[i + 1]
  return v && !v.startsWith('--') ? v : true
}

function hasFlag(name) {
  return rest.includes(`--${name}`)
}

function positional() {
  const out = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a.startsWith('--')) { i++; continue }
    out.push(a)
  }
  return out
}

async function prompt(question, { defaultValue = '', hidden = false } = {}) {
  const suffix = defaultValue ? ` [${defaultValue}]` : ''
  if (!hidden || !process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    const ans = await new Promise((resolve) => rl.question(`${question}${suffix}: `, resolve))
    rl.close()
    return String(ans).trim() || defaultValue
  }
  return new Promise((resolve) => {
    process.stdout.write(`${question}${suffix}: `)
    const stdin = process.stdin
    stdin.resume()
    stdin.setRawMode(true)
    let buf = ''
    const cleanup = () => {
      try { stdin.setRawMode(false) } catch {}
      stdin.pause()
      stdin.off('data', onData)
    }
    const done = () => {
      cleanup()
      process.stdout.write('\n')
      resolve(buf.trim() || defaultValue)
    }
    const onData = (chunk) => {
      for (const c of chunk.toString('utf8')) {
        if (c === '\r' || c === '\n') return done()
        if (c === '\u0003') { cleanup(); process.stdout.write('\n'); process.exit(1) }
        if (c === '\u007f' || c === '\b') {
          if (buf.length) { buf = buf.slice(0, -1); process.stdout.write('\b \b') }
          continue
        }
        if (c === '\u001b') continue
        buf += c
        process.stdout.write('*')
      }
    }
    stdin.on('data', onData)
  })
}

function printJson(obj) {
  console.log(JSON.stringify(obj, null, 2))
}

async function requireBridge({ start = true } = {}) {
  const cfg = loadConfig()
  if (!configExists() || !isConfigured(cfg)) {
    console.error('尚未配置。先运行：qqreport setup')
    process.exit(1)
  }
  if (!start) return cfg
  const up = await ensureBridge(cfg)
  if (!up) {
    console.error('桥接进程未运行。运行：qqreport bridge')
    process.exit(1)
  }
  return cfg
}

function sessionLines(sessions) {
  if (!sessions.length) return ['  （暂无会话）']
  return sessions.map((s) => {
    const state = !s.online ? '离线' : s.injectable ? '在线/可注入' : '在线/不可注入'
    const name = (s.cwd || '').split(/[\\/]/).filter(Boolean).pop() || '?'
    const when = s.last_seen ? shortTime(new Date(s.last_seen)) : '?'
    return `${s.active ? '*' : ' '} #${s.code}  ${name}  ${s.mode}  ${state}  ${when}`
  })
}

async function cmdSetup() {
  const cfg = loadConfig()
  console.log(`QQReport v${VERSION} 配置`)
  console.log(`配置文件：${configPath()}`)
  console.log('在 https://q.qq.com 的机器人管理后台获取 AppID / AppSecret。\n')

  const appId = String(flag('appid', '') || (await prompt('AppID', { defaultValue: cfg.appId }))).trim()
  const secretFlag = flag('secret', '')
  const secret = secretFlag
    ? String(secretFlag).trim()
    : await prompt('AppSecret（留空保持原值）', { defaultValue: '', hidden: true }) || cfg.clientSecret
  const mode = String(flag('mode', '') || (await prompt('默认模式 watch|dev', { defaultValue: cfg.defaultMode }))).toLowerCase()
  const shot = String(flag('screenshot', '') || (await prompt('截图通知 off|console|screen', { defaultValue: cfg.screenshot }))).toLowerCase()

  cfg.appId = appId
  cfg.clientSecret = secret
  if (mode === 'watch' || mode === 'dev') cfg.defaultMode = mode
  if (['off', 'console', 'screen'].includes(shot)) cfg.screenshot = shot
  saveConfig(cfg)

  console.log('\n✅ 已保存。')
  if (await bridgeHealthy(cfg, 500)) {
    console.log('检测到桥接正在运行，重启以加载新配置…')
    await httpJson('/api/shutdown', { method: 'POST', key: getBridgeKey(), cfg }).catch(() => {})
    await sleep(400)
    await ensureBridge(cfg)
  }
  console.log([
    '',
    '下一步（只私聊开发者本人）：',
    '  1) 在 QQ 里加机器人为好友并打开私聊',
    '  2) 随便发一条消息：机器人会自动把你绑定为唯一开发者（无需配对码）',
    '  3) 在终端启动 Claude Code：qqreport run',
    '     （或正常 claude 启动，但需先安装插件：/plugin marketplace add <本目录> 后 /plugin install qqreport@qqreport-local）',
  ].join('\n'))
}

async function cmdPair() {
  const cfg = await requireBridge()
  const before = (await httpJson('/api/status', { method: 'GET', key: getBridgeKey(), cfg })).allowedUsers
  const p = await httpJson('/api/pair/start', { method: 'POST', key: getBridgeKey(), cfg })
  console.log(`配对码：${p.code}（10 分钟内有效）`)
  console.log(`请用 QQ 私聊机器人发送：!pair ${p.code}`)
  if (hasFlag('no-wait') || !process.stdin.isTTY) {
    console.log('已生成配对码，等待你在 QQ 中完成配对。')
    return
  }
  console.log('等待配对…（Ctrl+C 退出）')
  const deadline = Date.now() + 10 * 60 * 1000
  while (Date.now() < deadline) {
    await sleep(2000)
    try {
      const st = await httpJson('/api/status', { method: 'GET', key: getBridgeKey(), cfg })
      if (st.allowedUsers > before) {
        console.log(`✅ 配对成功（已授权用户数：${st.allowedUsers}）`)
        console.log('现在可以在 QQ 里发送 !sessions 查看会话。')
        return
      }
      if (!st.pairing) {
        console.log('配对码已被使用或已失效。')
        return
      }
    } catch {
      // keep waiting
    }
  }
  console.log('配对码已过期。请重新运行 qqreport pair。')
}

async function cmdStatus() {
  const cfg = await requireBridge()
  const st = await httpJson('/api/status', { method: 'GET', key: getBridgeKey(), cfg })
  console.log(`QQReport v${st.version}  ${st.mock ? '[mock 模式]' : '[真实 QQ]'}  默认模式：${st.defaultMode}  注入方式：${st.injectMode || 'pipe'}`)
  console.log(`已授权用户：${st.allowedUsers}  运行时长：${Math.round(st.uptime_ms / 1000)}s`)
  console.log(`配置：${configPath()}`)
  console.log(`会话（${st.sessions.length}）：`)
  console.log(sessionLines(st.sessions).join('\n'))
}

async function cmdSessions() {
  const cfg = await requireBridge()
  const st = await httpJson('/api/status', { method: 'GET', key: getBridgeKey(), cfg })
  console.log(sessionLines(st.sessions).join('\n'))
}

async function cmdBridge() {
  const cfg = loadConfig()
  if (hasFlag('stop')) {
    if (!(await bridgeHealthy(cfg, 500))) { console.log('桥接未运行。'); return }
    await httpJson('/api/shutdown', { method: 'POST', key: getBridgeKey(), cfg })
    console.log('已停止桥接。')
    return
  }
  if (hasFlag('detach')) {
    const up = await ensureBridge(cfg)
    console.log(up ? `桥接已在后台运行（127.0.0.1:${cfg.bridgePort}）` : '启动失败，请查看日志。')
    return
  }
  const child = spawn(process.execPath, [join(PLUGIN_ROOT, 'bridge', 'bridge.mjs')], { stdio: 'inherit', env: { ...process.env } })
  child.on('exit', (code) => process.exit(code ?? 0))
  process.on('SIGINT', () => { try { child.kill('SIGINT') } catch {} })
}

async function cmdRun() {
  const cfg = loadConfig()
  if (!configExists() || !isConfigured(cfg)) {
    console.error('尚未配置。先运行：qqreport setup')
    process.exit(1)
  }
  await ensureBridge(cfg)
  const pluginDir = process.platform === 'win32' && /\s/.test(PLUGIN_ROOT) ? `"${PLUGIN_ROOT}"` : PLUGIN_ROOT
  const args = ['--plugin-dir', pluginDir, ...rest.filter((a) => a !== '--')]
  const child = spawn('claude', args, { stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env } })
  child.on('exit', (code) => process.exit(code ?? 0))
}

async function cmdSim() {
  const cfg = await requireBridge()
  const st = await httpJson('/api/status', { method: 'GET', key: getBridgeKey(), cfg })
  if (!st.mock && !hasFlag('force')) {
    console.error('当前不是 mock 模式；模拟消息会当作真实 QQ 用户处理。加 --force 强制。')
    process.exit(1)
  }
  const content = positional().join(' ')
  if (!content) {
    console.error('用法：qqreport sim "内容" [--user <openid>]')
    process.exit(1)
  }
  const user = flag('user', undefined)
  const body = {
    content,
    userOpenid: typeof user === 'string' ? user : undefined,
  }
  const out = await httpJson('/api/dev/inbound', { method: 'POST', body, key: getBridgeKey(), cfg })
  console.log(`已模拟入站消息。桥接回复 ${out.outbox.length} 条：`)
  for (const m of out.outbox) {
    const text = typeof m.body?.content === 'string' ? m.body.content : JSON.stringify(m.body)
    console.log(`  ${text}`)
  }
}

async function cmdOutbox() {
  const cfg = await requireBridge()
  const out = await httpJson('/api/dev/outbox', { method: 'GET', key: getBridgeKey(), cfg })
  for (const m of out.outbox) {
    const text = typeof m.body?.content === 'string' ? m.body.content : JSON.stringify(m.body)
    console.log(`[${new Date(m.at).toLocaleTimeString()}] ${m.userOpenid}: ${text}`)
  }
  if (!out.outbox.length) console.log('（空）')
}

async function cmdLogs() {
  const p = join(logsDir(), 'bridge.log')
  if (!existsSync(p)) { console.log('暂无日志。'); return }
  const lines = readFileSync(p, 'utf8').trim().split(/\r?\n/)
  console.log(lines.slice(-80).join('\n'))
}

async function cmdMode() {
  const mode = String(positional()[0] || '').toLowerCase()
  if (mode !== 'watch' && mode !== 'dev') { console.error('用法：qqreport mode watch|dev'); process.exit(1) }
  const cfg = loadConfig()
  cfg.defaultMode = mode
  saveConfig(cfg)
  if (await bridgeHealthy(cfg, 500)) {
    await httpJson('/api/config', { method: 'POST', body: { defaultMode: mode }, key: getBridgeKey(), cfg }).catch(() => {})
  }
  console.log(`默认模式已设为 ${mode}（只影响新会话；已有会话用 QQ 指令 #id !mode 切换）。`)
}

function cmdHelp() {
  console.log([
    `QQReport v${VERSION}`,
    '',
    '用法：qqreport <命令>',
    '',
    '  setup        交互式配置 AppID / AppSecret / 默认模式',
    '  pair         手动配对（autoPairFirstUser=false 时使用）',
    '  status       查看桥接与会话状态',
    '  sessions     列出会话',
    '  bridge       前台运行桥接（--detach 后台，--stop 停止）',
    '  run          以插件方式启动 Claude Code',
    '  mode         设置新会话默认模式（watch|dev）',
    '  sim          模拟一条 QQ 入站消息（mock 模式，用于本地测试）',
    '  outbox       查看 mock 模式发出的消息',
    '  logs         查看桥接日志',
    '',
    `状态目录：${stateDir()}`,
  ].join('\n'))
}

const commands = {
  setup: cmdSetup,
  pair: cmdPair,
  status: cmdStatus,
  sessions: cmdSessions,
  bridge: cmdBridge,
  run: cmdRun,
  mode: cmdMode,
  sim: cmdSim,
  outbox: cmdOutbox,
  logs: cmdLogs,
  help: cmdHelp,
  '-h': cmdHelp,
  '--help': cmdHelp,
  version: () => console.log(VERSION),
  '-v': () => console.log(VERSION),
  '--version': () => console.log(VERSION),
}

const fn = commands[cmd]
if (!fn) {
  console.error(`未知命令：${cmd}\n`)
  cmdHelp()
  process.exit(1)
}
Promise.resolve(fn()).catch((e) => {
  console.error('错误：', e?.message || e)
  process.exit(1)
})
