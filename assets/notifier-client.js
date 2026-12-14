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
  var STORAGE_KEY = 'dsh-task-notifier:settings:v1'
  var CHANGE_EVENT = 'dsh-task-notifier:settings-changed'
  var PREVIEW_EVENT = 'dsh-task-notifier:preview'

  // ⚠️ 下面这一行必须与 lib/client.js（设置页）里的同名区块**逐字节一致**，
  //    test/smoke.mjs 会解析并比对两处，防止默认值两边跑偏。
  /* DEFAULTS-BEGIN */
  var DEFAULTS = {"enabled":true,"onDone":true,"onApproval":true,"onQuestion":true,"onError":true,"includeSubagents":true,"banner":true,"sound":true,"systemNotification":true,"soundPreset":"chime","volume":0.35,"toastSeconds":8,"errorToastSeconds":15}
  /* DEFAULTS-END */

  /** 设置页「通知」里配置的用户偏好；改动会经 CHANGE_EVENT 实时推过来。 */
  var settings = readSettings()

  function readSettings() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY)
      if (!raw) return Object.assign({}, DEFAULTS)
      var parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return Object.assign({}, DEFAULTS)
      return Object.assign({}, DEFAULTS, parsed)
    } catch (e) {
      return Object.assign({}, DEFAULTS)
    }
  }

  function reloadSettings() {
    settings = readSettings()
  }

  /**
   * 把宿主 cordis.patch.yml 里的 config 当作**初始默认值**：
   * 只有在你从没在设置页里改过（localStorage 里没有记录）时才生效；
   * 一旦你在设置页动过任何一项，就以设置页为准。
   */
  function seedFromConfig(frame) {
    try {
      if (window.localStorage.getItem(STORAGE_KEY)) return
    } catch (e) {
      return
    }
    if (!frame) return
    var next = Object.assign({}, DEFAULTS)
    if (frame.sound === false) next.sound = false
    if (frame.systemNotification === false) next.systemNotification = false
    if (typeof frame.volume === 'number' && isFinite(frame.volume)) {
      next.volume = Math.max(0, Math.min(1, frame.volume))
    }
    if (typeof frame.toastDurationMs === 'number' && frame.toastDurationMs > 0) {
      next.toastSeconds = Math.round(frame.toastDurationMs / 1000)
    }
    if (typeof frame.errorToastDurationMs === 'number' && frame.errorToastDurationMs > 0) {
      next.errorToastSeconds = Math.round(frame.errorToastDurationMs / 1000)
    }
    settings = next
  }

  /** 该不该为这条事件打扰用户。 */
  function shouldNotify(ev) {
    if (!settings.enabled) return false
    if (ev.subagent && settings.includeSubagents === false) return false
    if (ev.kind === 'done') return settings.onDone !== false
    if (ev.kind === 'approval') return settings.onApproval !== false
    if (ev.kind === 'question') return settings.onQuestion !== false
    if (ev.kind === 'error') return settings.onError !== false
    return true
  }

  /** 横幅停留毫秒数；0 表示不自动消失。 */
  function toastTtl(ev) {
    // 出错通知可以用单独的更长时间；其它类型共用普通横幅时长。
    var seconds = Number(ev && ev.kind === 'error' ? settings.errorToastSeconds : settings.toastSeconds)
    if (!isFinite(seconds) || seconds <= 0) return 0
    return Math.max(1000, Math.round(seconds * 1000))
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

  /**
   * 音色预设：决定波形、包络与八度。
   * 事件仍用**不同音高**区分（见 KIND_NOTES），所以换音色不会让四类事件听起来一样。
   */
  var SOUND_PRESETS = {
    chime: { wave: 'sine', octave: 1, attack: 0.012, decay: 1.7, gain: 1, step: 0.11 },
    bell: { wave: 'triangle', octave: 1, attack: 0.004, decay: 3.2, gain: 0.85, step: 0.13 },
    drop: { wave: 'sine', octave: 0.75, attack: 0.006, decay: 2.4, gain: 1, step: 0.09, slide: -0.42 },
    pulse: { wave: 'square', octave: 1.5, attack: 0.003, decay: 0.9, gain: 0.5, step: 0.075 },
  }

  /** 每个事件相对基频的半音偏移（保持四类事件可区分）。 */
  var KIND_NOTES = {
    done: [0, 4],
    approval: [3, 8, 3],
    question: [5, 10],
    error: [-14, -19],
  }

  var BASE_FREQ = 784

  function noteFreq(semitone, octave) {
    return BASE_FREQ * Math.pow(2, semitone / 12) * octave
  }

  /**
   * 播放提示音。
   * @param kind 事件类型，决定音高走向
   * @param presetOverride 指定音色（试听时用）；缺省取当前设置
   * @param volumeOverride 指定音量；缺省取当前设置
   */
  function playChime(kind, presetOverride, volumeOverride) {
    if (presetOverride === undefined && !settings.sound) return
    var presetId = presetOverride || settings.soundPreset
    if (presetId === 'off') return
    var preset = SOUND_PRESETS[presetId] || SOUND_PRESETS.chime
    try {
      var ctx = ensureAudio()
      if (!ctx) return
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume()
      var semis = KIND_NOTES[kind] || KIND_NOTES.done
      var volume = volumeOverride === undefined ? settings.volume : volumeOverride
      var peak = Math.max(0.0001, Math.min(1, Number(volume)))
      if (!isFinite(peak) || peak <= 0) return
      peak = peak * preset.gain
      var now = ctx.currentTime
      for (var i = 0; i < semis.length; i++) {
        var t0 = now + i * preset.step
        var osc = ctx.createOscillator()
        var gain = ctx.createGain()
        var f0 = noteFreq(semis[i], preset.octave)
        osc.type = preset.wave
        osc.frequency.setValueAtTime(f0, t0)
        if (preset.slide) {
          // 水滴那种下滑音
          osc.frequency.exponentialRampToValueAtTime(Math.max(40, f0 * (1 + preset.slide)), t0 + preset.step * 1.4)
        }
        gain.gain.setValueAtTime(0.0001, t0)
        gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t0 + preset.attack)
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + preset.step * preset.decay)
        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start(t0)
        osc.stop(t0 + preset.step * (preset.decay + 0.15))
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
    if (!settings.systemNotification) return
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
      // 停留时长来自设置页；0 表示一直挂着。
      var ttl = toastTtl(ev)
      if (ttl > 0) {
        card.__ttl = ttl
        card.__remaining = ttl
        armDismiss(card)
      }
    } catch (e) {
      /* ignore */
    }
  }

  function armDismiss(card) {
    try {
      if (!card || card.__dismissed || card.__timerArmed) return
      // 人不在就完全不计时；窗口回来时由 visibilitychange 同步器接着走剩余时间。
      if (typeof document !== 'undefined' && document.hidden) return
      card.__timerArmed = true
      card.__timerStarted = Date.now()
      card.__timer = setTimeout(function () {
        card.__timer = null
        card.__timerArmed = false
        if (card.__dismissed) return
        if (typeof document !== 'undefined' && document.hidden) {
          card.__remaining = 0
          return
        }
        dismiss(card)
      }, Math.max(0, Number(card.__remaining) || 0))
    } catch (e) {
      /* ignore */
    }
  }

  /**
   * 窗口隐藏时冻结每张横幅的剩余时间，回来时接着计时。
   * 只在可见状态下消耗停留时长；若隐藏前还没挂过（初始就隐藏），则保持完整时长。
   */
  function syncToastTimersOnVisibility() {
    try {
      var hidden = typeof document !== 'undefined' && document.hidden
      for (var i = 0; i < liveToasts.length; i++) {
        var card = liveToasts[i]
        if (!card || card.__dismissed) continue
        if (hidden) {
          if (card.__timer) {
            clearTimeout(card.__timer)
            card.__timer = null
            card.__timerArmed = false
            var elapsed = Date.now() - (card.__timerStarted || Date.now())
            card.__remaining = Math.max(0, (Number(card.__remaining) || 0) - elapsed)
          }
        } else if (card.__ttl > 0 && !card.__timerArmed && !card.__timer) {
          armDismiss(card)
        }
      }
    } catch (e) {
      /* ignore */
    }
  }

  // ── SSE ───────────────────────────────────────────────────────────────────
  function handle(ev) {
    if (!ev || typeof ev !== 'object') return
    if (ev.kind === 'config') {
      seedFromConfig(ev)
      return
    }
    if (ev.test) {
      // 自检事件无视开关，否则"关掉通知后再自检"永远看不到东西
      showToast(ev)
      playChime(ev.kind)
      systemNotify(ev)
      return
    }
    if (!shouldNotify(ev)) return
    if (settings.banner) showToast(ev)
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

  /** 设置页改了配置 / 另一个标签页改了 / 点了试听。 */
  function armSettingsBridge() {
    try {
      window.addEventListener(CHANGE_EVENT, function () {
        reloadSettings()
      })
      window.addEventListener('storage', function (e) {
        if (!e || e.key === null || e.key === STORAGE_KEY) reloadSettings()
      })
      window.addEventListener(PREVIEW_EVENT, function (e) {
        var detail = (e && e.detail) || {}
        unlockAudio()
        var vol = typeof detail.volume === 'number' ? detail.volume : settings.volume
        playChime('done', detail.soundPreset || settings.soundPreset, vol)
        // 三连音更能听出音色差异
        setTimeout(function () {
          playChime('approval', detail.soundPreset || settings.soundPreset, vol)
        }, 520)
      })
      document.addEventListener('visibilitychange', syncToastTimersOnVisibility)
    } catch (e) {
      /* ignore */
    }
  }

  function boot() {
    armSettingsBridge()
    armUnlock()
    connect()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true })
  } else {
    boot()
  }

  // 仅给仓库自带的冒烟测试提供纯函数钩子；正常页面不定义这个对象，不产生副作用。
  try {
    if (window.__DSH_TASK_NOTIFIER_TEST__ && typeof window.__DSH_TASK_NOTIFIER_TEST__ === 'object') {
      window.__DSH_TASK_NOTIFIER_TEST__.api = {
        seedFromConfig: seedFromConfig,
        toastTtl: toastTtl,
        shouldNotify: shouldNotify,
        readSettings: readSettings,
        armDismiss: armDismiss,
        syncToastTimersOnVisibility: syncToastTimersOnVisibility,
        liveToasts: liveToasts,
      }
    }
  } catch (e) {
    /* ignore */
  }
})()
