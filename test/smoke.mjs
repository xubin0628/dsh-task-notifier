/**
 * dsh-task-notifier 冒烟测试（进程外运行，不依赖 DSH 运行时）
 *
 *   node test/smoke.mjs
 *
 * 分两段：
 *   A. 用一个假 Cordis 上下文把 lib/index.js 的 apply() 跑起来，模拟真实事件流，
 *      并直接调用注册的 HTTP 路由，断言 SSE / 自检 / 信任栅栏行为。
 *   B. 静态校验客户端交付面：设置页与通知脚本的默认值必须一致、
 *      package.json 的 dsh.client 声明必须自洽（缺包体会让 DSH 启动即抛）。
 * 任何一条断言失败都会以非零码退出。
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'

const handlers = new Map()
const routes = new Map()
const injections = []
const taps = []
const disposers = []

const fakeWebServer = {
  register(route) {
    if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
  tapIndex(fn) {
    taps.push(fn)
    return () => {}
  },
}

const fakeRoot = {
  on(name, fn) {
    if (!handlers.has(name)) handlers.set(name, [])
    handlers.get(name).push(fn)
    const off = () => {
      const list = handlers.get(name) || []
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    }
    disposers.push(off)
    return off
  },
  inject(_deps, cb) {
    cb({ webServer: fakeWebServer })
    return () => {}
  },
  effect(fn) {
    disposers.push(fn())
    return () => {}
  },
}

const plugin = await import('../lib/index.js')
assert.equal(plugin.name, 'dsh-task-notifier', 'plugin name')
plugin.apply(fakeRoot, {})

function fire(name, ...args) {
  const list = handlers.get(name) || []
  assert.ok(list.length > 0, `no listener registered for ${name}`)
  return list.map((fn) => fn(...args))
}

// ── 假的 IncomingMessage / ServerResponse ──────────────────────────────────
function fakeReq({ url = '/', host = '127.0.0.1:19387', site = 'same-origin' } = {}) {
  return { url, method: 'GET', headers: { host, 'sec-fetch-site': site }, on() {}, setEncoding() {} }
}
function fakeRes() {
  const res = {
    statusCode: 0,
    headers: null,
    chunks: [],
    ended: false,
    writeHead(code, headers) {
      res.statusCode = code
      res.headers = headers || {}
      return res
    },
    write(chunk) {
      res.chunks.push(String(chunk))
      return true
    },
    end(chunk) {
      if (chunk !== undefined) res.chunks.push(String(chunk))
      res.ended = true
      return res
    },
    on() {},
    destroy() {},
  }
  return res
}
function body(res) {
  return res.chunks.join('')
}

// ── 用例 1：index 注入行（桌面端唯一通道）─────────────────────────────────
{
  const table = []
  fire('webserver/index-inject', table)
  assert.equal(table.length, 1, 'one injection row pushed')
  assert.equal(table[0].kind, 'script', 'inline script row, never script-src (script-src failure kills boot)')
  assert.ok(table[0].text.includes('/dsh-notifier/client.js'), 'row loads the client half')
  // 幂等：再收集一次不能重复推
  const table2 = []
  fire('webserver/index-inject', table2)
  assert.equal(table2.length, 1, 'injection row is idempotent')
}

// ── 用例 2：路由注册齐全 ──────────────────────────────────────────────────
assert.deepEqual(
  [...routes.keys()].sort(),
  [
    '/dsh-notifier/client.js',
    '/dsh-notifier/events',
    '/dsh-notifier/recent',
    '/dsh-notifier/seen',
    '/dsh-notifier/status',
    '/dsh-notifier/test',
  ],
  'all six routes registered',
)
assert.equal(taps.length, 1, 'browser-form tapIndex registered')

// ── 用例 3：SSE 客户端接上事件流 ──────────────────────────────────────────
const sse = fakeRes()
await routes.get('/dsh-notifier/events').handler(fakeReq({ url: '/dsh-notifier/events' }), sse)
assert.equal(sse.statusCode, 200, 'SSE 200')
assert.match(sse.headers['Content-Type'], /text\/event-stream/, 'SSE content type')
assert.match(body(sse), /event: config/, 'config frame sent on connect')

const frames = () => body(sse)
const notifyCount = () => (frames().match(/event: notify/g) || []).length

// ── 用例 4：任务完成（running -> idle）────────────────────────────────────
fire('api-session/added', { sessionId: 'sess-1', cwd: 'C:\\work\\demo-app', running: false })
fire('agent/status', { agent: { id: 'sess-1' }, status: 'running' })
assert.equal(notifyCount(), 0, 'no notification while still running')
fire('agent/status', { agent: { id: 'sess-1' }, status: 'idle' })
assert.equal(notifyCount(), 1, 'running -> idle notifies once')
assert.match(frames(), /"kind":"done"/, 'kind=done')
assert.match(frames(), /"label":"demo-app"/, 'label derived from cwd')
assert.match(frames(), /"sessionId":"sess-1"/, 'sessionId carried')

// ── 用例 5：去重窗口 ──────────────────────────────────────────────────────
fire('agent/status', { agent: { id: 'sess-1' }, status: 'running' })
fire('agent/status', { agent: { id: 'sess-1' }, status: 'idle' })
assert.equal(notifyCount(), 1, 'second identical event within coalesceMs is dropped')

// ── 用例 6：需要批准（waterfall 必须 next()）──────────────────────────────
{
  let delegated = false
  const req = {
    agent: { id: 'sess-2' },
    toolName: 'pwsh',
    callId: 'call-abc',
    displayReason: { en: 'Run a command outside the workspace', zh: '要在工作区外执行命令' },
  }
  await Promise.all(fire('approval/request', req, async () => {
    delegated = true
    return 'allowed-once'
  }))
  assert.ok(delegated, 'approval/request is delegated via next() — default flow untouched')
  assert.match(frames(), /"kind":"approval"/, 'approval notified')
  assert.match(frames(), /"toolName":"pwsh"/, 'tool name carried')
  assert.match(frames(), /要在工作区外执行命令/, 'zh displayReason preferred')

  // 同 callId 的重试不再重复通知
  const before = notifyCount()
  await Promise.all(fire('approval/request', req, async () => 'allowed-once'))
  assert.equal(notifyCount(), before, 'same callId retry is coalesced')
}

// ── 用例 7：需要你回答问题 ────────────────────────────────────────────────
{
  let delegated = false
  await Promise.all(fire(
    'user-questions/request',
    {
      questions: [{ id: 'q1', question: '用哪个分支？', options: [{ label: 'A' }, { label: 'B' }] }],
      agent: { id: 'sess-2' },
      wait: { callId: 'call-q1' },
    },
    async () => {
      delegated = true
      return { answers: [] }
    },
  ))
  assert.ok(delegated, 'user-questions/request delegated')
  assert.match(frames(), /"kind":"question"/, 'question notified')
  assert.match(frames(), /用哪个分支？/, 'question text carried')
}

// ── 用例 8：出错优先于完成 ────────────────────────────────────────────────
{
  const before = notifyCount()
  fire('agent/status', { agent: { id: 'sess-3' }, status: 'running' })
  fire('agent/error', { agent: { id: 'sess-3' }, turn: 1, step: 2, error: new Error('boom') })
  fire('agent/status', { agent: { id: 'sess-3' }, status: 'idle' })
  assert.equal(notifyCount(), before + 1, 'error notified, redundant done suppressed (suppressDoneAfterError)')
  assert.match(frames(), /"kind":"error"/, 'kind=error')
  assert.match(frames(), /boom/, 'error message carried')
}

// ── 用例 9：子代理过滤 ────────────────────────────────────────────────────
{
  const before = notifyCount()
  fire('api-session/added', { sessionId: 'sub-1', cwd: 'C:\\work\\demo-app', parentSessionId: 'sess-1', origin: 'subagent' })
  fire('agent/status', { agent: { id: 'sub-1' }, status: 'running' })
  fire('agent/status', { agent: { id: 'sub-1' }, status: 'idle' })
  assert.equal(notifyCount(), before + 1, 'subagent notified by default (includeSubagents=true)')
  assert.match(frames(), /"subagent":true/, 'subagent flag set for the client')
}

// ── 用例 10：静态路由与自检路由 ───────────────────────────────────────────
{
  const res = fakeRes()
  await routes.get('/dsh-notifier/client.js').handler(fakeReq({ url: '/dsh-notifier/client.js' }), res)
  assert.equal(res.statusCode, 200, 'client.js served')
  assert.match(body(res), /EventSource/, 'client half really is the notifier script')

  const status = fakeRes()
  await routes.get('/dsh-notifier/status').handler(fakeReq({ url: '/dsh-notifier/status' }), status)
  const parsed = JSON.parse(body(status))
  assert.equal(parsed.plugin, 'dsh-task-notifier', 'status payload')
  assert.equal(parsed.clients, 1, 'status reports the connected SSE client')
  assert.ok(parsed.sentTotal >= 5, 'status counts sent notifications')

  const before = notifyCount()
  const test = fakeRes()
  await routes.get('/dsh-notifier/test').handler(fakeReq({ url: '/dsh-notifier/test?kind=approval' }), test)
  assert.equal(JSON.parse(body(test)).ok, true, 'test route ok')
  assert.equal(notifyCount(), before + 1, 'test route pushes a real notification')
  assert.match(frames(), /"test":true/, 'test event flagged')
}

// ── 用例 11：信任栅栏 ─────────────────────────────────────────────────────
{
  const bad = fakeRes()
  await routes.get('/dsh-notifier/status').handler(fakeReq({ host: 'evil.example.com' }), bad)
  assert.equal(bad.statusCode, 403, 'non-loopback Host rejected')

  const cross = fakeRes()
  await routes.get('/dsh-notifier/status').handler(fakeReq({ site: 'cross-site' }), cross)
  assert.equal(cross.statusCode, 403, 'cross-site request rejected')
}

// ── 用例 12：卡在"等你输入"上不算任务完成（防误报）────────────────────────
{
  const before = notifyCount()
  fire('api-session/added', { sessionId: 'sess-4', cwd: 'C:\\work\\ask-demo' })
  fire('agent/status', { agent: { id: 'sess-4' }, status: 'running' })

  await Promise.all(fire(
    'user-questions/request',
    { questions: [{ id: 'q9', question: '继续吗？' }], agent: { id: 'sess-4' }, wait: { callId: 'call-q9' } },
    async () => ({ answers: [] }),
  ))
  assert.equal(notifyCount(), before + 1, 'question notified')

  // 卡住等你回答时的 running -> idle，不能再补一条"任务完成"
  fire('agent/status', { agent: { id: 'sess-4' }, status: 'idle' })
  assert.equal(notifyCount(), before + 1, 'pause for user input is NOT reported as done')

  // 你回答了 → 回合重新跑起来 → 真正结束，这时必须报"完成"
  fire('agent/inbox/claimed', { agent: { id: 'sess-4' }, turn: 2 })
  fire('agent/status', { agent: { id: 'sess-4' }, status: 'running' })
  fire('agent/status', { agent: { id: 'sess-4' }, status: 'idle' })
  assert.equal(notifyCount(), before + 2, 'real completion after the answer is still notified')
}

// ── 用例 13：/recent 能回看最近发过什么 ───────────────────────────────────
{
  const res = fakeRes()
  await routes.get('/dsh-notifier/recent').handler(fakeReq({ url: '/dsh-notifier/recent?limit=5' }), res)
  const parsed = JSON.parse(body(res))
  assert.ok(Array.isArray(parsed.events), 'recent returns an array')
  assert.equal(parsed.events.length, 5, 'limit honoured')
  assert.ok(parsed.events.some((e) => e.kind === 'question'), 'recent keeps the question event')
  assert.ok(parsed.total >= parsed.events.length, 'total reported')

  const status = fakeRes()
  await routes.get('/dsh-notifier/status').handler(fakeReq({ url: '/dsh-notifier/status' }), status)
  assert.ok(Array.isArray(JSON.parse(body(status)).awaitingUser), 'status exposes awaitingUser for debugging')
}

// ── 用例 14：设置页与通知脚本的默认值必须完全一致 ─────────────────────────
{
  const readDefaultsBlock = (rel) => {
    const text = readFileSync(new URL(rel, import.meta.url), 'utf8')
    const m = /\/\* DEFAULTS-BEGIN \*\/([\s\S]*?)\/\* DEFAULTS-END \*\//.exec(text)
    assert.ok(m, `${rel} 缺少 DEFAULTS 标记块`)
    const json = m[1].replace(/^\s*(?:const|var)\s+DEFAULTS\s*=\s*/, '').trim()
    return JSON.parse(json)
  }
  const pageDefaults = readDefaultsBlock('../lib/client.js')
  const runtimeDefaults = readDefaultsBlock('../assets/notifier-client.js')
  assert.deepEqual(pageDefaults, runtimeDefaults, '设置页与通知脚本的默认值必须逐字段一致')

  const keys = Object.keys(pageDefaults).sort()
  assert.deepEqual(
    keys,
    ['banner', 'enabled', 'errorToastSeconds', 'includeSubagents', 'onApproval', 'onDone', 'onError', 'onQuestion', 'sound', 'soundPreset', 'systemNotification', 'toastSeconds', 'volume'],
    '设置项集合固定',
  )
  assert.equal(pageDefaults.volume, 0.35, '默认音量')
  assert.equal(pageDefaults.soundPreset, 'chime', '默认音色')
  assert.equal(pageDefaults.toastSeconds, 8, '默认横幅停留秒数')
  assert.equal(pageDefaults.errorToastSeconds, 15, '默认出错横幅停留秒数')
}

// ── 用例 15：客户端半区的交付契约 ─────────────────────────────────────────
{
  const page = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(page, /window\.__ModuleLoader__\.load\(/, '客户端半区必须用 __ModuleLoader__ 格式')
  assert.match(page, /id:\s*"dsh-task-notifier"/, '模块 id 必须是包名')
  assert.match(page, /factory:\s*\(require\)/, 'factory 必须接收 require')
  assert.match(page, /require\("react"\)/, '需要 react')
  assert.match(page, /require\("@deepseek-ai\/dsh-client-ui-primitives\/client"\)/, '通过 0.3 推荐的 /client 入口复用官方 UI 原语')
  assert.match(page, /settings\.section/, '注册进「设置分区」槽位')
  assert.match(page, /exports\.apply\s*=/, '必须导出 apply')
  assert.match(page, /exports\.inject\s*=/, '必须导出 inject')
  assert.match(page, /catch \(err\)/, '必须有兜底：任何异常都不得拖垮宿主 UI')

  const runtime = readFileSync(new URL('../assets/notifier-client.js', import.meta.url), 'utf8')
  for (const ev of ['dsh-task-notifier:settings-changed', 'dsh-task-notifier:preview']) {
    assert.ok(page.includes(ev), `设置页缺少事件名 ${ev}`)
    assert.ok(runtime.includes(ev), `通知脚本缺少事件名 ${ev}`)
  }
  const storeKey = 'dsh-task-notifier:settings:v1'
  assert.ok(page.includes(storeKey), '设置页缺少存储键')
  assert.ok(runtime.includes(storeKey), '通知脚本缺少存储键')
}

// ── 用例 16：package.json 的 dsh.client 声明自洽 ──────────────────────────
{
  const pkgPath = new URL('../package.json', import.meta.url)
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  assert.ok(pkg.dsh && pkg.dsh.client, 'dsh.client 必须声明')
  assert.equal(pkg.dsh.client.platform, 'web', 'platform 必须是 web')
  assert.ok(Array.isArray(pkg.dsh.client.inject), 'dsh.client.inject 必须是数组')
  assert.ok(
    pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'),
    '必须让声明 settings.section 槽位的包先加载',
  )
  assert.ok(pkg.exports && pkg.exports['./client'], 'exports["./client"] 必须存在')
  assert.ok(pkg.exports['.'], 'exports["."] 必须存在，否则宿主半区解析会变')
  const clientRel = pkg.exports['./client'].default
  assert.ok(
    existsSync(new URL(clientRel, pkgPath)),
    `declares dsh.client but exports no "./client" bundle —— 这会让 DSH 启动时直接抛错：${clientRel}`,
  )
  assert.ok(existsSync(new URL(pkg.exports['.'].default, pkgPath)), '宿主半区入口必须存在')
}

// ── 用例 17：把客户端半区真的加载并渲染一遍（不用浏览器）──────────────────
{
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  /** 造一个假的浏览器环境 + 假的 __ModuleLoader__，把设置页模块跑起来。 */
  function loadClientHalf({ failRequire = false } = {}) {
    const store = new Map()
    const dispatched = []
    let registration = null

    const fakeWindow = {
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
      },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent(ev) {
        dispatched.push(ev)
        return true
      },
      CustomEvent: class CustomEvent {
        constructor(type, init) {
          this.type = type
          this.detail = init && init.detail
        }
      },
      __ModuleLoader__: {
        load(reg) {
          registration = reg
        },
      },
    }

    const react = {
      useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanup()
      },
      useCallback: (fn) => fn,
      createElement: (type, props, ...children) => ({
        type,
        props: Object.assign({}, props || {}, {
          children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
        }),
      }),
    }
    const primitives = { Switch: 'Switch', SegmentedControl: 'SegmentedControl', Button: 'Button' }
    const fakeRequire = (id) => {
      if (failRequire) throw new Error(`blocked: ${id}`)
      if (id === 'react') return react
      if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return primitives
      throw new Error(`unexpected require: ${id}`)
    }

    new Function('window', 'console', source)(fakeWindow, { warn() {}, log() {}, error() {} })
    assert.ok(registration, '模块必须调用 __ModuleLoader__.load')
    assert.equal(registration.id, 'dsh-task-notifier', '模块 id 必须是包名')
    const mod = registration.factory(fakeRequire)
    return { mod, store, dispatched, fakeWindow }
  }

  // ① 正常路径
  const { mod, store, dispatched } = loadClientHalf()
  assert.ok(Array.isArray(mod.inject), 'inject 必须是数组')
  assert.ok(mod.inject.includes('slots'), '必须注入 slots 服务')
  assert.equal(typeof mod.apply, 'function', '必须导出 apply')

  let registeredSlot = null
  let registeredSpec = null
  let registeredComponent = null
  const fakeCtx = {
    effect: (fn) => fn(),
    slots: {
      inject: (slot, cb) => {
        registeredSlot = slot
        return cb()
      },
      register: (spec, component) => {
        registeredSpec = spec
        registeredComponent = component
        return () => {}
      },
    },
  }
  mod.apply(fakeCtx)
  assert.equal(registeredSlot, 'settings.section', '必须注册进设置分区槽位')
  assert.equal(registeredSpec.name, 'settings.section', '注册声明里的槽位名要一致')
  assert.equal(registeredSpec.id, 'dsh-task-notifier', '注册 id')
  assert.equal(registeredSpec.label, '通知', '左侧导航显示「通知」')
  assert.equal(typeof registeredSpec.order, 'number', '需要 order 决定导航里的位置')

  // ② 渲染一次，确认不抛异常且控件齐全
  //    假的 createElement 不会执行函数组件，所以这里自己把函数组件展开，
  //    等价于 React 的一次渲染。
  const tree = registeredComponent({})
  assert.ok(tree && typeof tree === 'object', '组件必须返回元素树')
  const flat = []
  const texts = []
  const walkTree = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) {
      node.forEach(walkTree)
      return
    }
    if (typeof node === 'string' || typeof node === 'number') {
      texts.push(String(node))
      return
    }
    if (typeof node !== 'object') return
    if (typeof node.type === 'function') {
      walkTree(node.type(node.props || {}))
      return
    }
    flat.push(node)
    walkTree(node.props.children)
  }
  walkTree(tree)

  const switches = flat.filter((n) => n.type === 'Switch')
  assert.equal(switches.length, 9, '九个开关：总开关 + 4 类事件 + 子代理 + 横幅 + 系统通知 + 提示音')
  const seg = flat.find((n) => n.type === 'SegmentedControl')
  assert.ok(seg, '必须有音色选择控件')
  assert.equal(seg.props.options.length, 5, '五种音色')
  assert.deepEqual(
    seg.props.options.map((o) => o.value),
    ['chime', 'bell', 'drop', 'pulse', 'off'],
    '音色 id 必须与通知脚本里的预设对齐',
  )
  for (const expected of ['通知哪些事', '怎么提醒我', '提示音', '任务完成', '需要我批准', '需要我回答', '出错 / 失败']) {
    assert.ok(texts.some((t) => t.indexOf(expected) >= 0), `页面缺少文案：${expected}`)
  }

  // ③ 点一下总开关：必须写进 localStorage 并广播事件
  const master = switches.find((n) => n.props.label === '启用通知')
  assert.ok(master, '必须有总开关')
  master.props.onChange(false)
  const persisted = JSON.parse(store.get('dsh-task-notifier:settings:v1'))
  assert.equal(persisted.enabled, false, '开关必须落到 localStorage')
  assert.equal(persisted.onDone, true, '其余字段保持默认')
  assert.ok(
    dispatched.some((e) => e.type === 'dsh-task-notifier:settings-changed'),
    '必须广播 settings-changed 让通知脚本立即生效',
  )

  // ④ 兜底路径：依赖拿不到时只能降级为空插件，绝不允许抛出去
  const fallback = loadClientHalf({ failRequire: true })
  assert.deepEqual(fallback.mod.inject, [], '降级后不注入任何服务')
  assert.equal(typeof fallback.mod.apply, 'function', '降级后 apply 仍是安全空函数')
  fallback.mod.apply({ effect: (fn) => fn(), slots: { inject: () => {}, register: () => {} } })
}

// ── 用例 18：宿主半区与客户端半区的音色预设必须对齐 ───────────────────────
{
  const runtime = readFileSync(new URL('../assets/notifier-client.js', import.meta.url), 'utf8')
  const page = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const presets = ['chime', 'bell', 'drop', 'pulse', 'off']
  for (const id of presets) {
    assert.ok(page.includes(`value: "${id}"`), `设置页缺少音色 ${id}`)
  }
  for (const id of presets.filter((p) => p !== 'off')) {
    assert.ok(runtime.includes(`${id}: {`), `通知脚本缺少音色实现 ${id}`)
  }
}

// ── 用例 19：客户端半区的报到打卡（用来客观验证设置页真的加载了）──────────
{
  const before = fakeRes()
  await routes.get('/dsh-notifier/status').handler(fakeReq({ url: '/dsh-notifier/status' }), before)
  assert.deepEqual(JSON.parse(body(before)).seen, {}, '初始没有任何半区报到')

  const ping = fakeRes()
  await routes.get('/dsh-notifier/seen').handler(fakeReq({ url: '/dsh-notifier/seen?who=settings-page' }), ping)
  assert.equal(ping.statusCode, 204, '打卡返回 204')

  const after = fakeRes()
  await routes.get('/dsh-notifier/status').handler(fakeReq({ url: '/dsh-notifier/status' }), after)
  const seenMap = JSON.parse(body(after)).seen
  assert.ok(seenMap['settings-page'], '/status 必须能看到设置页报到')
  assert.ok(!Number.isNaN(Date.parse(seenMap['settings-page'])), '报到时间是合法时间戳')
}

// ── 用例 20：卸载干净 ─────────────────────────────────────────────────────
{
  for (const off of disposers) off()
  assert.equal((handlers.get('approval/request') || []).length, 0, 'approval listener removed on dispose')
  assert.equal((handlers.get('agent/inbox/claimed') || []).length, 0, 'inbox listener removed on dispose')
  assert.equal(routes.size, 0, 'routes removed on dispose')
  assert.equal(sse.ended, true, 'SSE connections closed on dispose')
}

// ── 用例 21：宿主下发的两类横幅时长真正到达页面半区 ───────────────────────
function loadNotifierRuntime() {
  const store = new Map()
  const document = { readyState: 'loading', hidden: false, addEventListener() {}, removeEventListener() {} }
  const window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
    },
    addEventListener() {},
    removeEventListener() {},
    __DSH_TASK_NOTIFIER_TEST__: {},
  }
  const source = readFileSync(new URL('../assets/notifier-client.js', import.meta.url), 'utf8')
  new Function('window', 'document', source)(window, document)
  return { api: window.__DSH_TASK_NOTIFIER_TEST__.api, document, window, store }
}
{
  const { api } = loadNotifierRuntime()
  assert.equal(typeof api.toastTtl, 'function', '测试钩子可用')
  api.seedFromConfig({ toastDurationMs: 8000, errorToastDurationMs: 15000, volume: 0.35 })
  assert.equal(api.toastTtl({ kind: 'done' }), 8000, '普通通知使用 toastDurationMs')
  assert.equal(api.toastTtl({ kind: 'error' }), 15000, '出错通知使用 errorToastDurationMs，而不是被忽略')
  api.seedFromConfig({ toastDurationMs: 5000, errorToastDurationMs: 21000 })
  assert.equal(api.toastTtl({ kind: 'approval' }), 5000)
  assert.equal(api.toastTtl({ kind: 'error' }), 21000)
  assert.equal(api.readSettings().errorToastSeconds, 15, '旧 localStorage 没有新字段时回落到默认 15 秒')
  console.log('ok   distinct error toast duration is wired end to end')
}

// ── 用例 22：窗口不可见时暂停计时，回来接着剩余时长，绝不在后台偷偷消失 ───
{
  const savedSetTimeout = globalThis.setTimeout
  const savedClearTimeout = globalThis.clearTimeout
  const savedNow = Date.now
  let now = 1000
  let nextId = 0
  const timers = new Map()
  globalThis.setTimeout = (fn, ms) => {
    const id = ++nextId
    timers.set(id, { fn, ms })
    return id
  }
  globalThis.clearTimeout = (id) => { timers.delete(id) }
  Date.now = () => now
  try {
    const { api, document } = loadNotifierRuntime()
    document.hidden = false
    const card = {
      __dismissed: false,
      __timer: null,
      __timerArmed: false,
      __ttl: 8000,
      __remaining: 8000,
      classList: { remove() {}, add() {} },
      remove() {},
    }
    api.liveToasts.push(card)
    api.armDismiss(card)
    assert.equal(timers.size, 1, '可见时启动计时')
    assert.equal([...timers.values()][0].ms, 8000)

    now += 3000
    document.hidden = true
    api.syncToastTimersOnVisibility()
    assert.equal(timers.size, 0, '隐藏后立刻冻结计时')
    assert.equal(card.__timerArmed, false)
    assert.ok(Math.abs(card.__remaining - 5000) <= 1, `隐藏时只消耗已可见的 3 秒，剩余 ${card.__remaining}`)

    now += 60000
    api.syncToastTimersOnVisibility()
    assert.equal(timers.size, 0, '隐藏期间不计时')
    assert.ok(Math.abs(card.__remaining - 5000) <= 1, '隐藏期间剩余时间不变')

    document.hidden = false
    api.syncToastTimersOnVisibility()
    assert.equal(timers.size, 1, '回到可见后恢复计时')
    assert.ok(Math.abs([...timers.values()][0].ms - 5000) <= 1, '恢复的是剩余时长而非完整重来')
    ;[...timers.values()][0].fn()
    assert.equal(card.__dismissed, true, '可见时间用完后正常消失')
    assert.equal(api.liveToasts.length, 0)
    console.log('ok   hidden window pauses and resumes toast timers')
  } finally {
    globalThis.setTimeout = savedSetTimeout
    globalThis.clearTimeout = savedClearTimeout
    Date.now = savedNow
  }
}

console.log('smoke: all 22 cases passed')
