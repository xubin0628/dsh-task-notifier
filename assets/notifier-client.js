/**
 * dsh-task-notifier —— 页面半区（由宿主 /dsh-notifier/client.js 提供，按 mtime 热读取）
 * ---------------------------------------------------------------------------
 * 从 /dsh-notifier/events 收 SSE，然后：
 *   ① 应用内横幅（Shadow DOM，样式与页面完全隔离）
 *   ② 提示音（WebAudio 合成，不依赖任何音频资源文件）
 *   ③ 系统通知（页面 Notification API；桌面端 Electron 渲染进程与浏览器都支持，点击切回窗口）
 *
 * 设计约束：这段代码跑在别人页面里，任何情况下都不许抛异常影响应用。
 */
;(function () {
  'use strict'
  try {
    if (window.__DSH_TASK_NOTIFIER__) return
    window.__DSH_TASK_NOTIFIER__ = true
  } catch (e) {
    return
  }

  var EVENTS_URL = '/dsh-notifier/events'
  var MAX_TOASTS = 4

  var cfg = {
    sound: true,
    systemNotification: true,
    toastDurationMs: 8000,
    errorToastDurationMs: 15000,
    volume: 0.35,
  }

  var KIND_STYLE = {
    done: { accent: '#22c55e', title: '任务完成', icon: '✓' },
    approval: { accent: '#f59e0b', title: '需要你的批准', icon: '!' },
    question: { accent: '#3b82f6', title: '需要你的回答', icon: '?' },
    error: { accent: '#ef4444', title: '执行出错', icon: '×' },
  }

  function styleOf(kind) {
    return KIND_STYLE[kind] || KIND_STYLE.done
  }

  function clockText(iso) {
    try {
      var d = iso ? new Date(iso) : new Date()
      var p = function (n) {
        return (n < 10 ? '0' : '') + n
      }
      return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    } catch (e) {
      return ''
    }
  }

  // ── 提示音（WebAudio 合成，无外部资源）────────────────────────────────────
  var audioCtx = null
  var audioUnlocked = false

  function ensureAudio() {
    try {
      if (audioCtx) return audioCtx
      var Ctor = window.AudioContext || window.webkitAudioContext
      if (!Ctor) return null
      audioCtx = new Ctor()
      return audioCtx
    } catch (e) {
      return null
    }
  }

  function unlockAudio() {
    try {
      audioUnlocked = true
      var ctx = ensureAudio()
      if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume()
    } catch (e) {
      /* ignore */
    }
  }

  var NOTES = {
    done: [784, 1046.5],
    approval: [880, 1174.7, 880],
    question: [988, 1318.5],
    error: [311, 233],
  }

  function playChime(kind) {
    if (!cfg.sound) return
    try {
      var ctx = ensureAudio()
      if (!ctx) return
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume()
      var notes = NOTES[kind] || NOTES.done
      var step = kind === 'error' ? 0.16 : 0.11
      var now = ctx.currentTime
      for (var i = 0; i < notes.length; i++) {
        var t0 = now + i * step
        var osc = ctx.createOscillator()
        var gain = ctx.createGain()
        osc.type = kind === 'error' ? 'sawtooth' : 'sine'
        osc.frequency.setValueAtTime(notes[i], t0)
        var peak = Math.max(0.0001, Math.min(1, Number(cfg.volume) || 0.35))
        gain.gain.setValueAtTime(0.0001, t0)
        gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.015)
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + step * 1.6)
        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start(t0)
        osc.stop(t0 + step * 1.8)
      }
    } catch (e) {
      /* ignore */
    }
  }

  // ── 系统通知 ──────────────────────────────────────────────────────────────
  var permissionPrimed = false

  function primePermission() {
    try {
      if (permissionPrimed) return
      if (typeof Notification === 'undefined') return
      permissionPrimed = true
      if (Notification.permission === 'default' && typeof Notification.requestPermission === 'function') {
        var r = Notification.requestPermission()
        if (r && typeof r.catch === 'function') r.catch(function () {})
      }
    } catch (e) {
      /* ignore */
    }
  }

  function systemNotify(ev) {
    if (!cfg.systemNotification) return
    try {
      if (typeof Notification === 'undefined') return
      if (Notification.permission !== 'granted') {
        primePermission()
        return
      }
      var st = styleOf(ev.kind)
      var body = ev.detail || ev.toolName || ''
      var n = new Notification(st.title + (ev.label ? ' · ' + ev.label : ''), {
        body: body,
        tag: 'dsh-task-notifier:' + (ev.id || Date.now()),
        silent: true,
      })
      n.onclick = function () {
        try {
          window.focus()
        } catch (e) {
          /* ignore */
        }
        try {
          n.close()
        } catch (e) {
          /* ignore */
        }
      }
    } catch (e) {
      /* ignore */
    }
  }

  // ── 应用内横幅 ────────────────────────────────────────────────────────────
  var host = null
  var shadow = null
  var stack = null
  var liveToasts = []

  function ensureHost() {
    if (host && host.isConnected) return true
    try {
      host = document.createElement('div')
      host.setAttribute('data-dsh-task-notifier', '')
      host.style.cssText =
        'position:fixed;top:0;right:0;width:0;height:0;z-index:2147483000;pointer-events:none;'
      shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : null
      if (!shadow) return false
      shadow.innerHTML =
        '<style>' +
        ':host{all:initial}' +
        '.stack{position:fixed;top:16px;right:16px;display:flex;flex-direction:column;gap:10px;' +
        'max-width:min(380px,calc(100vw - 32px));pointer-events:none;font-family:system-ui,-apple-system,' +
        '"Segoe UI","Microsoft YaHei",sans-serif}' +
        '.card{pointer-events:auto;display:flex;gap:10px;align-items:flex-start;box-sizing:border-box;' +
        'background:rgba(24,24,27,.94);color:#f4f4f5;border:1px solid rgba(255,255,255,.10);' +
        'border-left:4px solid var(--accent,#22c55e);border-radius:12px;padding:12px 12px 12px 13px;' +
        'box-shadow:0 10px 30px rgba(0,0,0,.38);backdrop-filter:blur(10px);' +
        'transform:translateX(16px);opacity:0;transition:transform .22s ease,opacity .22s ease}' +
        '.card.in{transform:translateX(0);opacity:1}' +
        '.card.out{transform:translateX(16px);opacity:0}' +
        '.ico{flex:0 0 20px;width:20px;height:20px;border-radius:50%;display:flex;align-items:center;' +
        'justify-content:center;font-size:13px;font-weight:700;background:var(--accent,#22c55e);color:#0b0b0d;' +
        'margin-top:1px}' +
        '.body{flex:1 1 auto;min-width:0}' +
        '.title{font-size:13px;font-weight:600;line-height:1.35;word-break:break-word}' +
        '.detail{font-size:12px;line-height:1.5;opacity:.82;margin-top:3px;word-break:break-word;' +
        'white-space:pre-wrap;max-height:4.5em;overflow:hidden}' +
        '.meta{font-size:11px;opacity:.5;margin-top:5px;display:flex;gap:8px;flex-wrap:wrap}' +
        '.x{pointer-events:auto;flex:0 0 auto;cursor:pointer;border:0;background:transparent;color:#f4f4f5;' +
        'opacity:.45;font-size:15px;line-height:1;padding:0 2px}' +
        '.x:hover{opacity:.9}' +
        '</style><div class="stack"></div>'
      stack = shadow.querySelector('.stack')
      var mount = document.body || document.documentElement
      mount.appendChild(host)
      return true
    } catch (e) {
      return false
    }
  }

  function dismiss(card) {
    try {
      if (!card || card.__dismissed) return
      card.__dismissed = true
      if (card.__timer) clearTimeout(card.__timer)
      if (card.__onVis) {
        try {
          document.removeEventListener('visibilitychange', card.__onVis)
        } catch (e) {
          /* ignore */
        }
        card.__onVis = null
      }
      card.classList.remove('in')
      card.classList.add('out')
      var idx = liveToasts.indexOf(card)
      if (idx >= 0) liveToasts.splice(idx, 1)
      setTimeout(function () {
        try {
          card.remove()
        } catch (e) {
          /* ignore */
        }
      }, 260)
    } catch (e) {
      /* ignore */
    }
  }

  function showToast(ev) {
    if (!ensureHost()) return
    try {
      while (liveToasts.length >= MAX_TOASTS) dismiss(liveToasts[0])

      var st = styleOf(ev.kind)
      var card = document.createElement('div')
      card.className = 'card'
      card.style.setProperty('--accent', st.accent)

      var ico = document.createElement('div')
      ico.className = 'ico'
      ico.textContent = st.icon

      var body = document.createElement('div')
      body.className = 'body'

      var title = document.createElement('div')
      title.className = 'title'
      title.textContent = st.title + (ev.label ? ' · ' + ev.label : '')

      body.appendChild(title)

      var detailText = ev.detail || ''
      if (ev.kind === 'approval' && ev.toolName) {
        detailText = (ev.toolName ? '工具 ' + ev.toolName + '：' : '') + detailText
      }
      if (detailText) {
        var detail = document.createElement('div')
        detail.className = 'detail'
        detail.textContent = detailText
        body.appendChild(detail)
      }

      var meta = document.createElement('div')
      meta.className = 'meta'
      var a = document.createElement('span')
      a.textContent = clockText(ev.at)
      meta.appendChild(a)
      if (ev.subagent) {
        var b = document.createElement('span')
        b.textContent = '子代理'
        meta.appendChild(b)
      }
      if (ev.test) {
        var t = document.createElement('span')
        t.textContent = '自检'
        meta.appendChild(t)
      }
      body.appendChild(meta)

      var close = document.createElement('button')
      close.className = 'x'
      close.type = 'button'
      close.setAttribute('aria-label', '关闭')
      close.textContent = '×'
      close.addEventListener('click', function () {
        dismiss(card)
      })

      card.appendChild(ico)
      card.appendChild(body)
      card.appendChild(close)
      card.addEventListener('click', function () {
        try {
          window.focus()
        } catch (e) {
          /* ignore */
        }
      })

      stack.appendChild(card)
      liveToasts.push(card)
      // 这里**不能用 requestAnimationFrame**：窗口最小化 / 被后台节流时 rAF 根本不触发，
      // 卡片会永远停在 opacity:0 —— 人回到窗口却什么都看不见。setTimeout 会被节流但一定会跑。
      setTimeout(function () {
        try {
          card.classList.add('in')
        } catch (e) {
          /* ignore */
        }
      }, 16)

      // 窗口不可见时**不自动消失**：等你回到窗口，通知还挂在那里。
      var ttl = ev.kind === 'error' ? cfg.errorToastDurationMs : cfg.toastDurationMs
      if (ttl > 0) {
        card.__ttl = ttl
        armDismiss(card)
      }
    } catch (e) {
      /* ignore */
    }
  }

  function armDismiss(card) {
    try {
      if (!card || card.__dismissed || card.__timerArmed) return
      if (typeof document !== 'undefined' && document.hidden) {
        // 人不在，先挂着；等回到窗口再开始倒计时
        if (!card.__onVis) {
          card.__onVis = function () {
            try {
              if (document.hidden) return
              document.removeEventListener('visibilitychange', card.__onVis)
              card.__onVis = null
              armDismiss(card)
            } catch (e) {
              /* ignore */
            }
          }
          document.addEventListener('visibilitychange', card.__onVis)
        }
        return
      }
      card.__timerArmed = true
      card.__timer = setTimeout(function () {
        dismiss(card)
      }, card.__ttl)
    } catch (e) {
      /* ignore */
    }
  }

  // ── SSE ───────────────────────────────────────────────────────────────────
  function handle(ev) {
    if (!ev || typeof ev !== 'object') return
    if (ev.kind === 'config') {
      cfg = Object.assign(cfg, ev)
      return
    }
    showToast(ev)
    playChime(ev.kind)
    systemNotify(ev)
  }

  function connect() {
    try {
      if (typeof EventSource === 'undefined') return
      var es = new EventSource(EVENTS_URL)
      es.addEventListener('config', function (e) {
        try {
          handle(Object.assign({ kind: 'config' }, JSON.parse(e.data)))
        } catch (err) {
          /* ignore */
        }
      })
      es.addEventListener('notify', function (e) {
        try {
          handle(JSON.parse(e.data))
        } catch (err) {
          /* ignore */
        }
      })
      es.onerror = function () {
        /* EventSource 自带重连，这里不做事 */
      }
      window.addEventListener('beforeunload', function () {
        try {
          es.close()
        } catch (e) {
          /* ignore */
        }
      })
    } catch (e) {
      /* ignore */
    }
  }

  // 浏览器里 Notification / AudioContext 都要用户手势才解锁，装一次性的解锁钩子
  function armUnlock() {
    var once = function () {
      unlockAudio()
      primePermission()
      document.removeEventListener('pointerdown', once, true)
      document.removeEventListener('keydown', once, true)
    }
    try {
      document.addEventListener('pointerdown', once, true)
      document.addEventListener('keydown', once, true)
    } catch (e) {
      /* ignore */
    }
  }

  function boot() {
    armUnlock()
    connect()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true })
  } else {
    boot()
  }
})()
