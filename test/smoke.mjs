/**
 * dsh-task-notifier 宿主半区冒烟测试（进程外运行，不依赖 DSH 运行时）
 *
 *   node test/smoke.mjs
 *
 * 用一个假 Cordis 上下文把 lib/index.js 的 apply() 跑起来，然后：
 *   · 模拟真实事件流，断言四类通知都按预期产生
 *   · 直接调用注册的 HTTP 路由，断言 SSE / 自检 / 信任栅栏行为
 * 任何一条断言失败都会以非零码退出。
 */
import assert from 'node:assert/strict'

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

const plugin = (await import('../lib/index.js')).default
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
  ['/dsh-notifier/client.js', '/dsh-notifier/events', '/dsh-notifier/recent', '/dsh-notifier/status', '/dsh-notifier/test'],
  'all five routes registered',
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

// ── 用例 14：卸载干净 ─────────────────────────────────────────────────────
{
  for (const off of disposers) off()
  assert.equal((handlers.get('approval/request') || []).length, 0, 'approval listener removed on dispose')
  assert.equal((handlers.get('agent/inbox/claimed') || []).length, 0, 'inbox listener removed on dispose')
  assert.equal(routes.size, 0, 'routes removed on dispose')
  assert.equal(sse.ended, true, 'SSE connections closed on dispose')
}

console.log('smoke: all 14 cases passed')
