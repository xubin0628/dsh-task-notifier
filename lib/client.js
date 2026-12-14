/**
 * dsh-task-notifier —— 客户端半区（设置页）
 * ---------------------------------------------------------------------------
 * 这是 DSH Web 客户端的插件模块，用客户端的 __ModuleLoader__ 格式交付
 * （`dsh.client` + package.json 的 `exports["./client"]`）。
 *
 * 它做一件事：在「设置」左侧导航里注册一个「通知」页，用来配置
 *   · 总开关与四类消息各自的开关
 *   · 提醒方式（应用内横幅 / 提示音 / 系统通知）
 *   · 提示音类型与音量（带试听）
 *
 * 设置存在 localStorage，改完立即生效，**不需要重启客户端**：
 * 本页写入后广播 `dsh-task-notifier:settings-changed`，
 * 由 assets/notifier-client.js（真正弹通知的那半区）接收并立刻应用；
 * 试听则通过 `dsh-task-notifier:preview` 事件交给它播放，
 * 这样提示音合成只有一份实现，不会两边跑偏。
 *
 * 安全约束：这是别人应用里的一段代码，工厂函数整体包在 try/catch 里 ——
 * 任何异常都降级成"注册一个空插件"，绝不允许把宿主 UI 拖垮。
 */
window.__ModuleLoader__.load({
  id: "dsh-task-notifier",
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" })

    try {
      const React = require("react")
      const primitives = require("@deepseek-ai/dsh-client-ui-primitives/client")
      const Switch = primitives.Switch
      const SegmentedControl = primitives.SegmentedControl
      const Button = primitives.Button

      const STORAGE_KEY = "dsh-task-notifier:settings:v1"
      const CHANGE_EVENT = "dsh-task-notifier:settings-changed"
      const PREVIEW_EVENT = "dsh-task-notifier:preview"

      // ⚠️ 下面这一行必须与 assets/notifier-client.js 里的同名区块**逐字节一致**，
      //    test/smoke.mjs 会解析并比对两处，防止默认值两边跑偏。
      /* DEFAULTS-BEGIN */
      const DEFAULTS = {"enabled":true,"onDone":true,"onApproval":true,"onQuestion":true,"onError":true,"includeSubagents":true,"banner":true,"sound":true,"systemNotification":true,"soundPreset":"chime","volume":0.35,"toastSeconds":8,"errorToastSeconds":15}
      /* DEFAULTS-END */

      const SOUND_OPTIONS = [
        { value: "chime", label: "清脆" },
        { value: "bell", label: "铃铛" },
        { value: "drop", label: "水滴" },
        { value: "pulse", label: "脉冲" },
        { value: "off", label: "静音" },
      ]

      function readSettings() {
        try {
          const raw = window.localStorage.getItem(STORAGE_KEY)
          if (!raw) return { ...DEFAULTS }
          const parsed = JSON.parse(raw)
          if (!parsed || typeof parsed !== "object") return { ...DEFAULTS }
          return { ...DEFAULTS, ...parsed }
        } catch (err) {
          return { ...DEFAULTS }
        }
      }

      function publish(next) {
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
        } catch (err) {
          /* 隐私模式下写不进去也不影响本次生效 */
        }
        try {
          window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: next }))
        } catch (err) {
          /* ignore */
        }
      }

      function subscribe(listener) {
        const onLocal = () => listener()
        const onStorage = (event) => {
          if (!event || event.key === STORAGE_KEY) listener()
        }
        window.addEventListener(CHANGE_EVENT, onLocal)
        window.addEventListener("storage", onStorage)
        return () => {
          window.removeEventListener(CHANGE_EVENT, onLocal)
          window.removeEventListener("storage", onStorage)
        }
      }

      function preview(preset, volume) {
        try {
          window.dispatchEvent(new CustomEvent(PREVIEW_EVENT, { detail: { soundPreset: preset, volume } }))
        } catch (err) {
          /* ignore */
        }
      }

      // ── 样式：全部走主题 token，深浅色自动跟随 ───────────────────────────
      const S = {
        page: { display: "flex", flexDirection: "column", gap: "2px", padding: "4px 0 24px" },
        group: { margin: "18px 0 6px", fontSize: "12px", fontWeight: 600, color: "var(--dsw-alias-label-secondary)", letterSpacing: "0.02em" },
        row: {
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "16px",
          padding: "12px 0",
          borderBottom: "1px solid var(--dsw-alias-border-l1)",
        },
        rowStack: { display: "flex", flexDirection: "column", gap: "10px", padding: "12px 0", borderBottom: "1px solid var(--dsw-alias-border-l1)" },
        label: { fontSize: "13px", color: "var(--dsw-alias-label-primary)" },
        hint: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)", marginTop: "3px", lineHeight: 1.5 },
        left: { minWidth: 0, flex: "1 1 auto" },
        right: { flex: "0 0 auto", display: "flex", alignItems: "center", gap: "10px" },
        range: { width: "160px", accentColor: "var(--dsw-alias-brand-primary)" },
        value: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)", width: "38px", textAlign: "right", fontVariantNumeric: "tabular-nums" },
      }

      function Row(props) {
        return React.createElement(
          "div",
          { style: S.row },
          React.createElement(
            "div",
            { style: S.left },
            React.createElement("div", { style: S.label }, props.label),
            props.hint ? React.createElement("div", { style: S.hint }, props.hint) : null,
          ),
          React.createElement("div", { style: S.right }, props.children),
        )
      }

      function Toggle(props) {
        return React.createElement(Switch, {
          checked: Boolean(props.checked),
          onChange: props.onChange,
          label: props.label,
          disabled: props.disabled,
        })
      }

      function NotifierPage() {
        const [settings, setSettings] = React.useState(readSettings)
        React.useEffect(() => subscribe(() => setSettings(readSettings())), [])
        const update = React.useCallback((patch) => {
          const next = { ...readSettings(), ...patch }
          publish(next)
          setSettings(next)
        }, [])

        const off = !settings.enabled
        const muted = !settings.sound || settings.soundPreset === "off"

        return React.createElement(
          "div",
          { style: S.page },
          React.createElement("div", { style: S.group }, "通知哪些事"),
          React.createElement(
            Row,
            { label: "启用通知", hint: "总开关。关掉后不再弹横幅、不响铃、不发系统通知。" },
            React.createElement(Toggle, {
              checked: settings.enabled,
              label: "启用通知",
              onChange: (v) => update({ enabled: v }),
            }),
          ),
          React.createElement(
            Row,
            { label: "任务完成", hint: "一轮任务跑完（代理重新变为空闲）时提醒。" },
            React.createElement(Toggle, {
              checked: settings.onDone,
              label: "任务完成",
              disabled: off,
              onChange: (v) => update({ onDone: v }),
            }),
          ),
          React.createElement(
            Row,
            { label: "需要我批准", hint: "有工具调用需要你授权时提醒。" },
            React.createElement(Toggle, {
              checked: settings.onApproval,
              label: "需要我批准",
              disabled: off,
              onChange: (v) => update({ onApproval: v }),
            }),
          ),
          React.createElement(
            Row,
            { label: "需要我回答", hint: "代理停下来等你回答问题或做选择时提醒。" },
            React.createElement(Toggle, {
              checked: settings.onQuestion,
              label: "需要我回答",
              disabled: off,
              onChange: (v) => update({ onQuestion: v }),
            }),
          ),
          React.createElement(
            Row,
            { label: "出错 / 失败", hint: "某一步或某一轮出错时提醒。" },
            React.createElement(Toggle, {
              checked: settings.onError,
              label: "出错或失败",
              disabled: off,
              onChange: (v) => update({ onError: v }),
            }),
          ),
          React.createElement(
            Row,
            { label: "包含子代理", hint: "关闭后，只有当前主会话的事件会通知你，子代理/协作成员不打扰。" },
            React.createElement(Toggle, {
              checked: settings.includeSubagents,
              label: "包含子代理",
              disabled: off,
              onChange: (v) => update({ includeSubagents: v }),
            }),
          ),

          React.createElement("div", { style: S.group }, "怎么提醒我"),
          React.createElement(
            Row,
            { label: "应用内横幅", hint: "在窗口右上角弹一张卡片。窗口最小化时会一直挂着，等你回来才消失。" },
            React.createElement(Toggle, {
              checked: settings.banner,
              label: "应用内横幅",
              disabled: off,
              onChange: (v) => update({ banner: v }),
            }),
          ),
          React.createElement(
            Row,
            { label: "系统通知", hint: "走 Windows 通知中心，窗口最小化也能看到，点击可切回窗口。" },
            React.createElement(Toggle, {
              checked: settings.systemNotification,
              label: "系统通知",
              disabled: off,
              onChange: (v) => update({ systemNotification: v }),
            }),
          ),
          React.createElement(
            Row,
            { label: "横幅停留时间", hint: "秒。窗口不可见时不计时。" },
            React.createElement("input", {
              type: "number",
              min: 1,
              max: 120,
              value: settings.toastSeconds,
              disabled: off || !settings.banner,
              onChange: (e) => {
                const n = Number(e.target.value)
                update({ toastSeconds: Number.isFinite(n) ? Math.max(1, Math.min(120, n)) : DEFAULTS.toastSeconds })
              },
              style: {
                width: "72px",
                padding: "5px 8px",
                borderRadius: "8px",
                border: "1px solid var(--dsw-alias-border-l2)",
                background: "var(--dsw-alias-bg-layer-2)",
                color: "var(--dsw-alias-label-primary)",
                fontSize: "13px",
              },
            }),
          ),
          React.createElement(
            Row,
            { label: "出错横幅停留时间", hint: "秒。仅出错通知使用；窗口不可见时同样暂停计时。" },
            React.createElement("input", {
              type: "number",
              min: 1,
              max: 120,
              value: settings.errorToastSeconds,
              disabled: off || !settings.banner || !settings.onError,
              onChange: (e) => {
                const n = Number(e.target.value)
                update({ errorToastSeconds: Number.isFinite(n) ? Math.max(1, Math.min(120, n)) : DEFAULTS.errorToastSeconds })
              },
              style: {
                width: "72px",
                padding: "5px 8px",
                borderRadius: "8px",
                border: "1px solid var(--dsw-alias-border-l2)",
                background: "var(--dsw-alias-bg-layer-2)",
                color: "var(--dsw-alias-label-primary)",
                fontSize: "13px",
              },
            }),
          ),

          React.createElement("div", { style: S.group }, "提示音"),
          React.createElement(
            Row,
            { label: "提示音", hint: "关闭后完全不发声，只保留横幅与系统通知。" },
            React.createElement(Toggle, {
              checked: settings.sound,
              label: "提示音",
              disabled: off,
              onChange: (v) => update({ sound: v }),
            }),
          ),
          React.createElement(
            "div",
            { style: S.rowStack },
            React.createElement(
              "div",
              { style: S.left },
              React.createElement("div", { style: S.label }, "音色"),
              React.createElement("div", { style: S.hint }, "四类事件共用同一音色；事件本身仍用不同音高区分。"),
            ),
            React.createElement(
              "div",
              { style: { display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" } },
              React.createElement(SegmentedControl, {
                id: "dsh-task-notifier-sound",
                label: "音色",
                value: settings.soundPreset,
                options: SOUND_OPTIONS,
                disabled: off || !settings.sound,
                onChange: (v) => update({ soundPreset: v }),
              }),
              React.createElement(
                Button,
                {
                  disabled: off || muted,
                  onClick: () => preview(settings.soundPreset, settings.volume),
                },
                "试听",
              ),
            ),
          ),
          React.createElement(
            Row,
            { label: "音量", hint: "拖动即时生效；点「试听」按当前音量播放。" },
            React.createElement("input", {
              type: "range",
              min: 0,
              max: 100,
              step: 5,
              value: Math.round(settings.volume * 100),
              disabled: off || muted,
              style: S.range,
              onChange: (e) => update({ volume: Math.max(0, Math.min(1, Number(e.target.value) / 100)) }),
            }),
            React.createElement("span", { style: S.value }, `${Math.round(settings.volume * 100)}%`),
          ),

          React.createElement(
            "div",
            { style: { display: "flex", justifyContent: "flex-end", paddingTop: "16px" } },
            React.createElement(
              Button,
              { onClick: () => update({ ...DEFAULTS }) },
              "恢复默认",
            ),
          ),
          React.createElement(
            "div",
            { style: { ...S.hint, paddingTop: "6px", textAlign: "right" } },
            "设置保存在本机浏览器，改完立即生效，无需重启客户端。",
          ),
        )
      }

      /** 需要的客户端服务：slots 用来往设置导航里注册这一页。 */
      const inject = ["slots"]

      function apply(ctx) {
        // 报个到：这样宿主 /status 能客观证明设置页真的加载进浏览器了
        try {
          fetch("/dsh-notifier/seen?who=settings-page", { cache: "no-store" }).catch(() => {})
        } catch (err) {
          /* ignore */
        }
        ctx.effect(
          () =>
            ctx.slots.inject("settings.section", () =>
              ctx.slots.register(
                {
                  name: "settings.section",
                  id: "dsh-task-notifier",
                  order: 15,
                  label: "通知",
                },
                NotifierPage,
              ),
            ),
          "dsh-task-notifier: settings page",
        )
      }

      exports.inject = inject
      exports.apply = apply
      exports.__page = NotifierPage
      exports.__defaults = DEFAULTS
    } catch (err) {
      // 兜底：任何问题都只降级为"没有这一页"，绝不连累宿主 UI
      try {
        console.warn("[dsh-task-notifier] 设置页初始化失败，已跳过：", err)
      } catch (e) {
        /* ignore */
      }
      exports.inject = []
      exports.apply = function () {}
    }
    return module.exports
  },
})
