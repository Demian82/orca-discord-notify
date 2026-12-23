// Drives the worker with agent status events as Orca would and checks what reaches Discord.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { PluginEvents } from 'orca/host'
import { start } from './worker'

type StatusEvent = PluginEvents['agent.status.changed']

const BASE = 1_797_000_000_000
const WEBHOOK = 'https://discord.com/api/webhooks/123/abc-DEF_9'
const CAPABILITIES = ['agent:read', 'workspace:read', 'secrets:own', 'settings:own']

function status(state: StatusEvent['state'], receivedAt: number, extra: Partial<StatusEvent> = {}): StatusEvent {
  return {
    workspaceId: 'ws-1',
    workspaceListId: 'ws-1',
    paneKey: 'pane-1',
    terminalId: 'term-1',
    title: '✳ Fix the login bug',
    state,
    receivedAt: BASE + receivedAt,
    ...extra
  }
}

async function setup(options: { settings?: Record<string, string | number | boolean>; secrets?: Record<string, string>; idle?: number | null } = {}) {
  const sent: { url: string; body: { content: string } }[] = []
  const fakeFetch = (async (url: string, init: { body: string }) => {
    sent.push({ url, body: JSON.parse(init.body) })
    return new Response(null, { status: 204 })
  }) as unknown as typeof fetch
  const host = mockHost({
    capabilities: CAPABILITIES,
    secrets: options.secrets ?? { webhookUrl: WEBHOOK },
    settings: options.settings ?? {},
    results: {
      'workspace.list': {
        workspaces: [{ id: 'ws-1', kind: 'folder', name: 'demo-app', path: 'C:/p', branch: null, hostId: 'local' }],
        truncated: false
      },
      'agents.list': {
        agents: [{ terminalId: 'term-1', title: null, agent: 'codex', state: 'working', stateStartedAt: 0 }]
      }
    }
  })
  let notifier!: ReturnType<typeof start>
  const worker = await mountWorker(
    {
      default: (orca) => {
        notifier = start(orca, { debounceMs: 40, fetch: fakeFetch, idleSeconds: async () => options.idle ?? null })
      }
    },
    { host, events: ['agent.status.changed'], commands: ['discord-notify.toggle', 'discord-notify.test', 'discord-notify.forget'] }
  )
  await notifier.ready
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
    await notifier.idle()
  }
  return { worker, host, sent, settle }
}

test('an agent asking for a person sends one message naming the agent and workspace', async () => {
  const { worker, sent, settle } = await setup()
  await worker.emit('agent.status.changed', status('working', 0))
  await worker.emit('agent.status.changed', status('blocked', 1000))
  await worker.emit('agent.status.changed', status('blocked', 1500))
  await settle()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, WEBHOOK)
  assert.equal(sent[0].body.content, '🟠 **입력·확인 필요** · Codex · demo-app\n> Fix the login bug')
  await worker.deactivate()
})

test('a finished task is sent with its duration; short, cancelled and first-seen ones are not', async () => {
  const { worker, sent, settle } = await setup()
  // First status seen for a pane: not news.
  await worker.emit('agent.status.changed', status('done', 0))
  // Short task (10 s < 30 s default).
  await worker.emit('agent.status.changed', status('working', 1000))
  await worker.emit('agent.status.changed', status('done', 11_000))
  // Cancelled task.
  await worker.emit('agent.status.changed', status('working', 20_000))
  await worker.emit('agent.status.changed', status('done', 200_000, { mainAgent: { state: 'done', outcome: 'cancellation', stateStartedAt: BASE + 200_000 } }))
  // Long task, paused once for a permission prompt.
  await worker.emit('agent.status.changed', status('working', 300_000))
  await worker.emit('agent.status.changed', status('blocked', 310_000))
  await settle()
  await worker.emit('agent.status.changed', status('working', 320_000))
  await worker.emit('agent.status.changed', status('done', 480_000))
  await settle()
  assert.deepEqual(
    sent.map((s) => s.body.content.split('\n')[0]),
    ['🟠 **입력·확인 필요** · Codex · demo-app', '✅ **작업 완료** · Codex · demo-app (3분)']
  )
  await worker.deactivate()
})

test('a status that flips back to working before the delay sends nothing', async () => {
  const { worker, sent, settle } = await setup()
  await worker.emit('agent.status.changed', status('working', 0))
  await worker.emit('agent.status.changed', status('done', 100_000))
  await worker.emit('agent.status.changed', status('working', 100_500))
  await settle()
  assert.equal(sent.length, 0)
  await worker.deactivate()
})

test('nothing is sent while disabled or while the PC is in use', async () => {
  const off = await setup({ settings: { enabled: false } })
  await off.worker.emit('agent.status.changed', status('working', 0))
  await off.worker.emit('agent.status.changed', status('waiting', 1000))
  await off.settle()
  assert.equal(off.sent.length, 0)
  await off.worker.deactivate()

  const busy = await setup({ settings: { idleMinutes: 5 }, idle: 12 })
  await busy.worker.emit('agent.status.changed', status('working', 0))
  await busy.worker.emit('agent.status.changed', status('waiting', 1000))
  await busy.settle()
  assert.equal(busy.sent.length, 0)
  await busy.worker.deactivate()
})

test('a webhook pasted into Settings moves to secrets and the setting is cleared', async () => {
  const { worker, host, sent, settle } = await setup({ secrets: {}, settings: { webhookUrl: `  ${WEBHOOK} ` } })
  await settle()
  const data = host.data() as { settings: Record<string, unknown>; secrets: Record<string, string> }
  assert.equal(data.secrets.webhookUrl, WEBHOOK)
  assert.equal(data.settings.webhookUrl, '')
  assert.equal(sent.length, 1)
  assert.equal(await worker.command('discord-notify.test'), '테스트 메시지를 보냈습니다.')
  assert.equal(await worker.command('discord-notify.forget'), '저장된 웹훅 URL을 지웠습니다.')
  assert.equal(await worker.command('discord-notify.test'), '먼저 설정 → 플러그인 → Discord Notify에 웹훅 URL을 넣으세요.')
  await worker.deactivate()
})

test('a malformed webhook is refused and kept out of secrets', async () => {
  const { worker, host, sent } = await setup({ secrets: {}, settings: { webhookUrl: 'https://example.com/hook' } })
  const data = host.data() as { secrets: Record<string, string> }
  assert.equal(data.secrets.webhookUrl, undefined)
  assert.equal(sent.length, 0)
  await worker.deactivate()
})

test('webhook tokens are redacted if a fetch error or response contains the URL', async () => {
  const host = mockHost({
    capabilities: CAPABILITIES,
    secrets: { webhookUrl: WEBHOOK },
    settings: {},
    results: {}
  })
  const failingFetch = (async () =>
    new Response(`rejected for ${WEBHOOK}`, { status: 400 })) as unknown as typeof fetch
  let notifier!: ReturnType<typeof start>
  const worker = await mountWorker(
    {
      default: (orca) => {
        notifier = start(orca, { debounceMs: 40, fetch: failingFetch, idleSeconds: async () => null })
      }
    },
    { host, events: ['agent.status.changed'], commands: ['discord-notify.toggle', 'discord-notify.test', 'discord-notify.forget'] }
  )
  await notifier.ready
  const reply = String(await worker.command('discord-notify.test'))
  assert.equal(reply.includes('abc-DEF_9'), false)
  assert.equal(reply.includes('[REDACTED]'), true)
  await worker.deactivate()
})
