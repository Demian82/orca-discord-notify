// Sends a Discord webhook message when any agent Orca runs (Claude, Codex, Antigravity, ...)
// starts waiting for a person or finishes its work. Orca already tracks every agent's status
// through its own hooks; this worker only listens to `agent.status.changed`.
import type { PluginEvents } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { idleSeconds } from './idle'

type StatusEvent = PluginEvents['agent.status.changed']
type State = StatusEvent['state']
type Kind = 'needs' | 'done' | 'failed'

export type Options = {
  /** How long a new status must hold before it is sent, so quick flips stay quiet. */
  debounceMs: number
  fetch: typeof fetch
  idleSeconds: () => Promise<number | null>
}

type Settings = {
  enabled: boolean
  notifyNeedsInput: boolean
  notifyDone: boolean
  minWorkSeconds: number
  idleMinutes: number
  includeTitle: boolean
}

type Pane = {
  state: State
  workingSince?: number
  pending?: { state: State; timer: ReturnType<typeof setTimeout> }
}

const DEFAULTS: Settings = {
  enabled: true,
  notifyNeedsInput: true,
  notifyDone: true,
  minWorkSeconds: 30,
  idleMinutes: 0,
  includeTitle: true
}

const SECRET_KEY = 'webhookUrl'
const WEBHOOK_RE =
  /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+(?:\?thread_id=\d+)?$/
const WEBHOOK_REDACT_RE =
  /https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/gi
const NEEDS_PERSON: ReadonlySet<State> = new Set(['blocked', 'waiting'])
const QUIET_OUTCOMES = new Set(['cancellation', 'interruption', 'superseded'])
const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  copilot: 'Copilot',
  opencode: 'OpenCode',
  opencode2: 'OpenCode',
  cursor: 'Cursor'
}

export default function activate(orca: OrcaWorkerApi): void {
  start(orca, {
    debounceMs: 3000,
    fetch: globalThis.fetch.bind(globalThis),
    idleSeconds
  })
}

export function start(orca: OrcaWorkerApi, options: Options) {
  const panes = new Map<string, Pane>()
  let queue: Promise<unknown> = Promise.resolve()
  let lastError: string | null = null
  let sentCount = 0

  async function readSettings(): Promise<Settings> {
    const raw = (await orca.settings.get()) as Record<string, unknown>
    const merged = { ...DEFAULTS }
    for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
      const value = raw[key]
      if (typeof value === typeof DEFAULTS[key]) (merged as Record<string, unknown>)[key] = value
    }
    return merged
  }

  async function refreshStatus(): Promise<void> {
    const [settings, webhook] = await Promise.all([readSettings(), orca.secrets.get(SECRET_KEY)])
    let item: { text: string; tone: 'neutral' | 'success' | 'warning' | 'danger'; tooltip: string }
    if (!webhook) {
      item = {
        text: 'Discord: 웹훅 없음',
        tone: 'warning',
        tooltip: lastError ?? '설정 → 플러그인 → Discord Notify에 웹훅 URL을 넣으세요'
      }
    } else if (!settings.enabled) {
      item = { text: 'Discord 꺼짐', tone: 'neutral', tooltip: '눌러서 알림 켜기' }
    } else if (lastError) {
      item = { text: 'Discord 오류', tone: 'danger', tooltip: `${lastError} · 눌러서 알림 끄기` }
    } else {
      item = {
        text: 'Discord',
        tone: 'success',
        tooltip: `알림 켜짐 · 이번 실행에서 ${sentCount}건 보냄 · 눌러서 끄기`
      }
    }
    try {
      await orca.host.call('statusBar.update', { id: 'status', icon: 'bell', ...item })
    } catch {
      // The status bar exists only in the desktop app.
    }
  }

  /** Posts one message; resolves with an error description, or null when Discord took it. */
  function post(url: string, content: string): Promise<string | null> {
    const run = async (): Promise<string | null> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        let response: Response
        try {
          response = await options.fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ content, username: 'Orca', allowed_mentions: { parse: [] } })
          })
        } catch (error) {
          if (attempt === 2) return `Discord에 연결하지 못했습니다: ${redactWebhook(String(error))}`
          await sleep(2000)
          continue
        }
        if (response.ok) return null
        if (response.status === 429) {
          const body = (await response.json().catch(() => ({}))) as { retry_after?: number }
          await sleep(Math.min(Math.max(Number(body.retry_after) || 1, 0.2), 30) * 1000)
          continue
        }
        const text = redactWebhook((await response.text().catch(() => '')).slice(0, 200))
        return `Discord가 거절했습니다 (${response.status}) ${text}`.trim()
      }
      return 'Discord가 요청을 계속 미뤘습니다 (429)'
    }
    const result = queue.then(run, run)
    queue = result.catch(() => null)
    return result
  }

  async function send(content: string): Promise<string | null> {
    const url = await orca.secrets.get(SECRET_KEY)
    if (!url) return '웹훅 URL이 없습니다'
    if (!WEBHOOK_RE.test(url)) return '저장된 웹훅 URL 형식이 올바르지 않습니다'
    const error = await post(url, content)
    if (error) {
      lastError = error
      orca.log(`[discord] ${error}`)
    } else {
      lastError = null
      sentCount++
    }
    await refreshStatus()
    return error
  }

  /** A URL pasted into Settings moves to the encrypted secrets file; the setting is cleared. */
  async function absorbWebhookSetting(): Promise<void> {
    const raw = await orca.settings.get('webhookUrl')
    const url = typeof raw === 'string' ? raw.trim() : ''
    if (!url) return
    if (!WEBHOOK_RE.test(url)) {
      lastError = '웹훅 URL 형식이 아닙니다 (https://discord.com/api/webhooks/... 이어야 합니다)'
      await refreshStatus()
      return
    }
    await orca.secrets.set(SECRET_KEY, url)
    await orca.settings.set('webhookUrl', '')
    lastError = null
    orca.log('[discord] webhook saved to secrets')
    await send('🔔 Orca 알림이 이 채널에 연결됐습니다.')
  }

  async function describe(event: StatusEvent): Promise<{ agent?: string; workspace?: string }> {
    const ids = [event.workspaceListId, event.workspaceId].filter(
      (id, i, all): id is string => typeof id === 'string' && all.indexOf(id) === i
    )
    let workspace: string | undefined
    let agent: string | undefined
    try {
      const { workspaces } = await orca.host.call('workspace.list', {})
      const row = workspaces.find((w) => ids.includes(w.id))
      if (row) workspace = row.project && row.project !== row.name ? `${row.project}/${row.name}` : row.name
    } catch (error) {
      orca.log(`[discord] workspace.list failed: ${String(error)}`)
    }
    if (event.terminalId) {
      for (const workspaceId of ids) {
        try {
          const { agents } = await orca.host.call('agents.list', { workspaceId })
          const found = agents.find((a) => a.terminalId === event.terminalId)
          if (found?.agent) agent = AGENT_NAMES[found.agent] ?? found.agent
          break
        } catch {
          // Try the other id form.
        }
      }
    }
    return { agent, workspace }
  }

  async function deliver(event: StatusEvent, kind: Kind, workedMs: number | undefined): Promise<void> {
    const settings = await readSettings()
    if (!settings.enabled) return
    if (kind === 'needs' ? !settings.notifyNeedsInput : !settings.notifyDone) return
    if (kind !== 'needs' && workedMs !== undefined && workedMs < settings.minWorkSeconds * 1000) return
    if (settings.idleMinutes > 0) {
      const idle = await options.idleSeconds()
      if (idle !== null && idle < settings.idleMinutes * 60) {
        orca.log(`[discord] skipped ${kind}: PC used ${Math.round(idle)}s ago`)
        return
      }
    }
    const { agent, workspace } = await describe(event)
    const head =
      kind === 'needs' ? '🟠 **입력·확인 필요**' : kind === 'failed' ? '❌ **실패로 끝남**' : '✅ **작업 완료**'
    let line = [head, agent, workspace].filter(Boolean).join(' · ')
    if (kind !== 'needs' && workedMs !== undefined && workedMs >= 60_000) line += ` (${duration(workedMs)})`
    const title = settings.includeTitle ? cleanTitle(event.title) : ''
    await send(title ? `${line}\n> ${title}` : line)
  }

  function schedule(pane: Pane, event: StatusEvent, kind: Kind, workedMs: number | undefined): void {
    const timer = setTimeout(() => {
      if (pane.pending?.timer !== timer) return
      pane.pending = undefined
      deliver(event, kind, workedMs).catch((error) => orca.log(`[discord] ${String(error)}`))
    }, options.debounceMs)
    pane.pending = { state: event.state, timer }
  }

  orca.events.on('agent.status.changed', (event) => {
    const pane = panes.get(event.paneKey)
    const from = pane?.state
    const outcome = event.mainAgent?.outcome
    if (from === event.state) return
    orca.log(`[status] ${event.paneKey} ${from ?? '-'} -> ${event.state}${outcome ? ` (${outcome})` : ''}`)

    const next: Pane = pane ?? { state: event.state }
    if (next.pending) {
      clearTimeout(next.pending.timer)
      next.pending = undefined
    }
    next.state = event.state
    panes.set(event.paneKey, next)

    if (event.state === 'working') {
      // A task starts when work follows nothing or a finished turn, not a resumed prompt.
      if (from === undefined || from === 'done') {
        next.workingSince =
          event.mainAgent?.state === 'working' ? event.mainAgent.stateStartedAt : event.receivedAt
      }
      return
    }
    // The first status seen for a pane (Orca starting, the plugin enabled) is not news.
    if (from === undefined) return

    const workedMs = next.workingSince === undefined ? undefined : event.receivedAt - next.workingSince
    if (NEEDS_PERSON.has(event.state)) {
      if (!NEEDS_PERSON.has(from)) schedule(next, event, 'needs', undefined)
    } else if (event.state === 'done' && from === 'working') {
      if (outcome && QUIET_OUTCOMES.has(outcome)) return
      schedule(next, event, outcome === 'failure' ? 'failed' : 'done', workedMs)
    }
  })

  orca.settings.onDidChange(({ key }) => {
    const work = key === 'webhookUrl' ? absorbWebhookSetting() : refreshStatus()
    work.catch((error) => orca.log(`[discord] ${String(error)}`))
  })

  orca.commands.register('discord-notify.toggle', async () => {
    const { enabled } = await readSettings()
    await orca.settings.set('enabled', !enabled)
    await refreshStatus()
    return enabled ? 'Discord 알림을 껐습니다.' : 'Discord 알림을 켰습니다.'
  })

  orca.commands.register('discord-notify.test', async () => {
    if (!(await orca.secrets.get(SECRET_KEY))) return '먼저 설정 → 플러그인 → Discord Notify에 웹훅 URL을 넣으세요.'
    const error = await send('🔔 테스트: Orca Discord 알림이 작동합니다.')
    return error ?? '테스트 메시지를 보냈습니다.'
  })

  orca.commands.register('discord-notify.forget', async () => {
    await orca.secrets.delete(SECRET_KEY)
    lastError = null
    await refreshStatus()
    return '저장된 웹훅 URL을 지웠습니다.'
  })

  const ready = absorbWebhookSetting()
    .then(refreshStatus)
    .catch((error) => orca.log(`[discord] startup: ${String(error)}`))

  return { ready, idle: () => queue }
}

function cleanTitle(title: string | undefined): string {
  if (!title) return ''
  const text = title
    .replace(/^[\s\u2800-\u28ff✳✶✻✽✢·*●○◐◑◒◓⏺]+/u, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 300 ? `${text.slice(0, 299)}…` : text
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes}분`
  return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`
}

function redactWebhook(text: string): string {
  return text.replace(WEBHOOK_REDACT_RE, 'https://discord.com/api/webhooks/[REDACTED]')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
