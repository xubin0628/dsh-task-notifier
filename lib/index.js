/**
 * dsh-task-notifier —— 宿主半区
 * ---------------------------------------------------------------------------
 * 职责：订阅 DSH 的四类"需要你知道"的事件，把结构化通知推给页面半区。
 *
 *   agent/status            running -> idle   ⇒ 一轮任务完成
 *   approval/request        waterfall         ⇒ 需要你批准（沙箱/权限类工具调用）
 *   user-questions/request  waterfall         ⇒ 需要你回答问题
 *   agent/error             emit              ⇒ 出错 / 失败
 *
 * 交付通道（两条并存，各自去重）：
 *   ① webserver/index-inject 的内联 script 行 —— 官方桌面端（Electron）唯一生效的注入通道。
 *      桌面壳的 index.html 从安装包静态 dist 直出，不经过宿主 renderIndex()，tapIndex 到不了。
 *      必须用「内联 script 行」而不是 script-src 行：页面侧解释器对 script-src 是加载失败即
 *      reject 整个 boot，会让应用起不来；内联行自己 createElement + 吞掉 onerror，路由不在也只是静默失败。
 *   ② webServer.tapIndex —— 浏览器形态（dsh web）走 renderIndex()，这条生效。
 *
 * 本插件不改变任何既有语义：两个 waterfall 监听器只做通知，然后原样 next() 交回默认流程。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = '/dsh-notifier'
const CLIENT_SRC = `${BASE}/client.js`
const EVENTS_PATH = `${BASE}/events`
const STATUS_PATH = `${BASE}/status`
const RECENT_PATH = `${BASE}/recent`
const SEEN_PATH = `${BASE}/seen`
const TEST_PATH = `${BASE}/test`

const CLIENT_FILE = fileURLToPath(new URL('../assets/notifier-client.js', import.meta.url))

/** 版本号只有一个来源：package.json。避免 /status 里手写的版本号跟实际发版跑偏。 */
const PKG = (() => {
  try {
    return JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
  } catch {
    return { version: 'unknown' }
  }
})()

const DEFAULTS = {
  notifyOnDone: true,
  notifyOnApproval: true,
  notifyOnQuestion: true,
  notifyOnError: true,
  includeSubagents: true,
  suppressDoneAfterError: true,
  coalesceMs: 1200,
  maxRecent: 80,
  sound: true,
  systemNotification: true,
  toastDurationMs: 8000,
  errorToastDurationMs: 15000,
  volume: 0.35,
}

/** 桌面端注入行：自己建 <script src>，并吞掉 onerror —— 路由不在时静默失败，绝不影响应用启动。 */
const INLINE_BOOT = `(function(){try{
if(window.__DSH_TASK_NOTIFIER_BOOT__)return;window.__DSH_TASK_NOTIFIER_BOOT__=1;
var d=document.body||document.head||document.documentElement;if(!d)return;
var s=document.createElement('script');s.src=${JSON.stringify(CLIENT_SRC)};
s.async=true;s.onerror=function(){};d.appendChild(s)
}catch(e){}})()`

function baseName(p) {
  try {
    if (typeof p !== 'string' || p === '') return ''
    const norm = p.replace(/[\\/]+$/, '')
    const parts = norm.split(/[\\/]/)
    return parts[parts.length - 1] || ''
  } catch {
    return ''
  }
}

function shortId(id) {
  const s = String(id || '')
  const m = /([0-9a-f]{8})-[0-9a-f]{4}/i.exec(s)
  return m ? m[1] : s.slice(-8)
}

function errorText(value) {
  try {
    if (value === null || value === undefined) return ''
    if (typeof value === 'string') return value
    if (typeof value === 'object') {
      const msg = value.message ?? value.error ?? value.reason
      if (typeof msg === 'string' && msg) return msg
    }
    return String(value)
  } catch {
    return 'unknown error'
  }
}

function clampText(s, max = 300) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function pickLocale(displayReason, reason) {
  try {
    if (displayReason && typeof displayReason === 'object') {
      for (const key of ['zh', 'zh-CN', 'zh-Hans', 'en']) {
        const v = displayReason[key]
        if (typeof v === 'string' && v) return v
      }
      const first = Object.values(displayReason).find((v) => typeof v === 'string' && v)
      if (first) return first
    }
  } catch {
    /* ignore */
  }
  return typeof reason === 'string' ? reason : ''
}

export const name = 'dsh-task-notifier'

export function apply(root, pluginConfig) {
    // 注意：**不要**读 root.config —— Cordis 对未声明 inject 的上下文属性会直接抛
    // "cannot get property \"config\" without inject"，整条 entry 会激活失败。
    // 配置一律走 apply 的第二个参数（由 cordis.patch.yml 的 config 段下发）。
    const cfg = { ...DEFAULTS, ...(pluginConfig && typeof pluginConfig === 'object' ? pluginConfig : {}) }

    /** sessionId -> { cwd, parentSessionId, origin } */
    const sessions = new Map()
    /** sessionId -> 'idle' | 'running' */
    const status = new Map()
    /** sessionId -> true  本轮回合内已报错 */
    const errored = new Map()
    /**
     * sessionId -> true  该会话正卡在"等你输入"上（等你批准 / 等你回答）。
     * 这种暂停**不是**任务完成：approval / user-questions 的请求本身已经发过一条通知，
     * 若此时 running→idle 再补一条"任务完成"，同一次暂停会被通知两遍，而且结论是错的。
     */
    const awaitingUser = new Set()
    /** 最近事件环形缓冲，仅用于 /status 与 /recent 自检 */
    const recent = []
    /** 去重：key -> 上次发送时间 */
    const lastSent = new Map()
    /** 已连接的 SSE 客户端 */
    const clients = new Set()

    let seq = 0
    let sentTotal = 0
    let lastEvent = null
    /**
     * 客户端各半区的"报到"记录：`{ [who]: ISO 时间 }`。
     * 设置页模块一加载就会打一次卡 —— 这样 /status 能客观证明"设置页真的进了浏览器"，
     * 不必靠人肉看界面。
     */
    const seen = {}

    // ── 工具 ────────────────────────────────────────────────────────────────
    function describe(sessionId) {
      const id = String(sessionId || '')
      const info = sessions.get(id) || {}
      const subagent = Boolean(info.parentSessionId) || info.origin === 'subagent'
      return {
        sessionId: id,
        label: baseName(info.cwd) || shortId(id),
        cwd: info.cwd || '',
        subagent,
        shortId: shortId(id),
      }
    }

    function isSubagent(sessionId) {
      const info = sessions.get(String(sessionId || '')) || {}
      return Boolean(info.parentSessionId) || info.origin === 'subagent'
    }

    function broadcast(event) {
      const frame = `event: notify\ndata: ${JSON.stringify(event)}\n\n`
      for (const res of [...clients]) {
        try {
          res.write(frame)
        } catch {
          clients.delete(res)
        }
      }
    }

    /**
     * 发送一条通知。kind + dedupeKey 在 coalesceMs 窗口内只发一次。
     * @returns {object|null} 实际发出的事件
     */
    function emit(kind, sessionId, fields, dedupeKey) {
      if (cfg.includeSubagents === false && isSubagent(sessionId)) return null
      const key = `${kind}:${dedupeKey || sessionId}`
      const now = Date.now()
      const prev = lastSent.get(key)
      if (typeof prev === 'number' && now - prev < cfg.coalesceMs) return null
      lastSent.set(key, now)

      const event = {
        id: `${now}-${++seq}`,
        kind,
        at: new Date(now).toISOString(),
        ...describe(sessionId),
        ...fields,
      }
      sentTotal += 1
      lastEvent = event
      recent.push(event)
      if (recent.length > cfg.maxRecent) recent.shift()
      broadcast(event)
      return event
    }

    // ── 事件订阅 ────────────────────────────────────────────────────────────
    const offs = []
    const on = (name, handler) => {
      try {
        offs.push(root.on(name, handler))
      } catch (err) {
        try {
          console.warn(`[task-notifier] 订阅 ${name} 失败：${errorText(err)}`)
        } catch {
          /* ignore */
        }
      }
    }

    on('api-session/added', (summary) => {
      try {
        if (!summary || !summary.sessionId) return
        sessions.set(String(summary.sessionId), {
          cwd: summary.cwd,
          parentSessionId: summary.parentSessionId,
          origin: summary.origin,
        })
      } catch {
        /* ignore */
      }
    })

    // 用户的消息被取进新回合 —— 说明"等你输入"的暂停结束了
    on('agent/inbox/claimed', (payload) => {
      try {
        const id = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : ''
        if (id) awaitingUser.delete(id)
      } catch {
        /* ignore */
      }
    })

    on('agent/status', (payload) => {
      try {
        const id = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : ''
        if (!id || !payload) return
        const prev = status.get(id)
        status.set(id, payload.status)
        if (payload.status === 'running') {
          errored.delete(id)
          awaitingUser.delete(id)
          return
        }
        if (payload.status !== 'idle' || prev !== 'running') return
        // 卡在等你批准 / 等你回答上的 idle 不是"任务完成"：
        // 那条暂停已经由 approval / question 通知过了，这里不能再补一条相反结论。
        if (awaitingUser.delete(id)) return
        const failed = errored.get(id) === true
        errored.delete(id)
        if (failed && cfg.suppressDoneAfterError !== false) return
        if (cfg.notifyOnDone === false) return
        emit('done', id, { ok: !failed, detail: '' })
      } catch {
        /* ignore */
      }
    })

    on('agent/error', (payload) => {
      try {
        const id = payload && payload.agent && payload.agent.id ? String(payload.agent.id) : ''
        if (!id) return
        errored.set(id, true)
        if (cfg.notifyOnError === false) return
        emit('error', id, {
          detail: clampText(errorText(payload && payload.error)) || '未知错误',
          step: payload && payload.step,
          turn: payload && payload.turn,
        })
      } catch {
        /* ignore */
      }
    })

    // waterfall：只通知，然后原样交回默认批准流程（绝不吞掉请求）
    on('approval/request', (req, next) => {
      try {
        const id = req && req.agent && req.agent.id ? String(req.agent.id) : ''
        // 这一回合不再会"正常跑完"，它卡在等你批准上
        if (id) awaitingUser.add(id)
        if (id && cfg.notifyOnApproval !== false) {
          emit(
            'approval',
            id,
            {
              toolName: clampText(req.toolName, 80),
              detail: clampText(pickLocale(req.displayReason, req.reason), 200),
            },
            req.callId ? String(req.callId) : undefined,
          )
        }
      } catch {
        /* ignore */
      }
      return next()
    })

    on('user-questions/request', (request, next) => {
      try {
        const id =
          request && request.agent && request.agent.id
            ? String(request.agent.id)
            : ''
        const first = request && Array.isArray(request.questions) ? request.questions[0] : undefined
        // 同理：等你回答也是暂停，不是完成
        if (id) awaitingUser.add(id)
        if (id && cfg.notifyOnQuestion !== false) {
          emit(
            'question',
            id,
            {
              detail: clampText(first && (first.question || first.header), 200),
              questionCount: request && Array.isArray(request.questions) ? request.questions.length : 0,
            },
            request && request.wait && request.wait.callId ? String(request.wait.callId) : undefined,
          )
        }
      } catch {
        /* ignore */
      }
      return next()
    })

    // ── 页面注入（桌面端唯一通道，必须最早注册） ─────────────────────────────
    try {
      offs.push(
        root.on('webserver/index-inject', (table) => {
          try {
            if (!Array.isArray(table)) return
            for (const row of table) {
              if (!row) continue
              if (row.kind === 'script-src' && row.src === CLIENT_SRC) return
              if (row.kind === 'script' && typeof row.text === 'string' && row.text.includes(CLIENT_SRC)) return
            }
            table.push({ kind: 'script', placement: 'body', text: INLINE_BOOT })
          } catch {
            /* ignore */
          }
        }),
      )
    } catch {
      /* ignore */
    }

    // ── HTTP 路由 ───────────────────────────────────────────────────────────
    /** 极简信任栅栏：只接受回环 Host，且拒绝跨站发起的请求。 */
    function rejectUntrusted(req, res) {
      try {
        const headers = (req && req.headers) || {}
        let ok = false
        try {
          const host = new URL(`http://${String(headers.host || '')}`).hostname.toLowerCase()
          const bare = host.replace(/^\[/, '').replace(/\]$/, '')
          if (bare === 'localhost' || bare.endsWith('.localhost') || bare === '::1') ok = true
          else if (/^\d{1,3}(\.\d{1,3}){3}$/.test(bare)) {
            const octets = bare.split('.').map(Number)
            ok = octets[0] === 127 && octets.every((n) => n <= 255)
          }
        } catch {
          ok = false
        }
        if (String(headers['sec-fetch-site'] || '') === 'cross-site') ok = false
        if (!ok) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('forbidden')
          return true
        }
      } catch {
        /* 栅栏自身异常时不阻断（本地回环场景） */
      }
      return false
    }

    /** 客户端脚本按 mtime 热读取：改 assets 里的文件无需重装。 */
    let cachedJs = null
    let cachedMtime = -1
    function loadClientJs() {
      try {
        const stat = fs.statSync(CLIENT_FILE)
        if (cachedJs !== null && stat.mtimeMs === cachedMtime) return cachedJs
        cachedJs = fs.readFileSync(CLIENT_FILE, 'utf8')
        cachedMtime = stat.mtimeMs
        return cachedJs
      } catch (err) {
        return `console.warn('[task-notifier] 无法读取客户端脚本: ${errorText(err)}')`
      }
    }

    const disposers = []
    try {
      root.inject(['webServer'], (ctx) => {
        const register = (route) =>
          disposers.push(
            ctx.webServer.register({
              ...route,
              handler: async (req, res) => {
                if (rejectUntrusted(req, res)) return
                return route.handler(req, res)
              },
            }),
          )

        disposers.push(
          register({
            kind: 'exact',
            path: CLIENT_SRC,
            handler: (req, res) => {
              res.writeHead(200, {
                'Content-Type': 'application/javascript; charset=utf-8',
                'Cache-Control': 'no-store',
              })
              res.end(loadClientJs())
            },
          }),
        )

        // 事件流：SSE
        disposers.push(
          register({
            kind: 'exact',
            path: EVENTS_PATH,
            handler: (req, res) => {
              res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-store',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
              })
              res.write(`retry: 2000\n`)
              res.write(
                `event: config\ndata: ${JSON.stringify({
                  sound: cfg.sound,
                  systemNotification: cfg.systemNotification,
                  toastDurationMs: cfg.toastDurationMs,
                  errorToastDurationMs: cfg.errorToastDurationMs,
                  volume: cfg.volume,
                })}\n\n`,
              )
              clients.add(res)
              const ping = setInterval(() => {
                try {
                  res.write(': ping\n\n')
                } catch {
                  /* ignore */
                }
              }, 20000)
              if (typeof ping.unref === 'function') ping.unref()
              const cleanup = () => {
                clearInterval(ping)
                clients.delete(res)
              }
              req.on('close', cleanup)
              req.on('error', cleanup)
              res.on('error', cleanup)
            },
          }),
        )

        // 自检：不会弹通知
        disposers.push(
          register({
            kind: 'exact',
            path: STATUS_PATH,
            handler: (req, res) => {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
              res.end(
                JSON.stringify({
                  plugin: 'dsh-task-notifier',
                  version: PKG.version,
                  config: cfg,
                  clients: clients.size,
                  sentTotal,
                  knownSessions: sessions.size,
                  awaitingUser: [...awaitingUser],
                  seen: { ...seen },
                  lastEvent,
                }),
              )
            },
          }),
        )

        // 自检：逐条回看最近发过什么（排查"到底有没有发/发了几条/是不是误报"）
        disposers.push(
          register({
            kind: 'exact',
            path: RECENT_PATH,
            handler: (req, res) => {
              let limit = 20
              try {
                const q = new URL(`http://localhost${req.url || RECENT_PATH}`).searchParams.get('limit')
                if (q !== null) limit = Math.max(1, Math.min(200, Number(q) || 20))
              } catch {
                /* ignore */
              }
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify({ total: sentTotal, events: recent.slice(-limit) }))
            },
          }),
        )

        // 自检：客户端半区的"报到"打卡点
        disposers.push(
          register({
            kind: 'exact',
            path: SEEN_PATH,
            handler: (req, res) => {
              let who = 'unknown'
              try {
                const q = new URL(`http://localhost${req.url || SEEN_PATH}`).searchParams.get('who')
                if (q) who = String(q).slice(0, 40)
              } catch {
                /* ignore */
              }
              seen[who] = new Date().toISOString()
              res.writeHead(204, { 'Cache-Control': 'no-store' })
              res.end()
            },
          }),
        )

        // 自检：真的走一遍通知链路（页面会弹横幅 + 响铃 + 系统通知）
        disposers.push(
          register({
            kind: 'exact',
            path: TEST_PATH,
            handler: (req, res) => {
              let kind = 'done'
              try {
                const u = new URL(`http://localhost${req.url || TEST_PATH}`)
                const q = u.searchParams.get('kind')
                if (q === 'approval' || q === 'question' || q === 'error' || q === 'done') kind = q
              } catch {
                /* ignore */
              }
              const demo = {
                done: { ok: true, detail: '这是一条自检通知' },
                approval: { toolName: 'pwsh', detail: '自检：需要你批准一次命令执行' },
                question: { detail: '自检：需要你回答一个问题', questionCount: 1 },
                error: { detail: '自检：模拟一次失败', step: 1, turn: 1 },
              }[kind]
              const event = {
                id: `${Date.now()}-test`,
                kind,
                at: new Date().toISOString(),
                sessionId: 'self-test',
                label: '自检',
                cwd: '',
                subagent: false,
                shortId: 'test',
                test: true,
                ...demo,
              }
              sentTotal += 1
              lastEvent = event
              recent.push(event)
              broadcast(event)
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify({ ok: true, delivered: clients.size, event }))
            },
          }),
        )

        // 浏览器形态的注入通道
        disposers.push(
          ctx.webServer.tapIndex((html) => {
            try {
              if (typeof html !== 'string' || html.includes(CLIENT_SRC)) return html
              const tag = `<script async src="${CLIENT_SRC}"></script>`
              if (html.includes('</body>')) return html.replace('</body>', `${tag}</body>`)
              return html + tag
            } catch {
              return html
            }
          }),
        )
      })
    } catch (err) {
      try {
        console.warn(`[task-notifier] 路由注册失败：${errorText(err)}`)
      } catch {
        /* ignore */
      }
    }

    root.effect(() => () => {
      for (const off of offs) {
        try {
          if (typeof off === 'function') off()
        } catch {
          /* ignore */
        }
      }
      for (const d of disposers) {
        try {
          if (typeof d === 'function') d()
        } catch {
          /* ignore */
        }
      }
      for (const res of [...clients]) {
        try {
          res.end()
        } catch {
          /* ignore */
        }
      }
      clients.clear()
    })
}
