import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectRpc, createRpcClient, RPC_ERROR, type AgentAccounts, type AgentUsage, type RpcConnection, type SourceInbox, type SourceDescriptor } from '@antumi/protocol'
import { confirmQuota } from './components/AgentQuota'
import { useConfirmDialog } from './confirm-dialog'
import { closeTerminal, openTerminal, refreshAttentionSummaries, retryChatSettings, startCoreConnection, useCore } from './core-store'

vi.mock('@antumi/protocol', async (original) => ({
  ...await original<typeof import('@antumi/protocol')>(),
  connectRpc: vi.fn()
}))
vi.mock('./core-endpoint', () => ({ resolveCoreEndpoint: async () => ({ port: 1, token: 'test' }) }))

import { inboxKey } from './source-inboxes'

const terminal = { id: '00000001-0000-4000-8000-000000000000', sessionId: 'shell', cwd: '/project', title: 'shell', createdAt: 0 }

type Respond = (method: string, reply: (result: unknown) => void, reject: (code?: number) => void) => void

function core(respond?: Respond, features: string[] = []): RpcConnection {
  let end = () => {}
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame)
    const reply = (result: unknown) => client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
    const reject = (code = -32603) => client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code, message: 'temporarily unavailable' } }))
    queueMicrotask(() => {
      if (respond) respond(request.method, reply, reject)
      else reply([])
    })
  })
  return {
    ...client, features,
    closed: new Promise<void>((resolve) => { end = resolve }),
    close: vi.fn(() => { client.failAll(new Error('connection closed')); end() })
  }
}

function notify(rpc: RpcConnection, method: string, params: unknown) {
  rpc.receive(JSON.stringify({ jsonrpc: '2.0', method, params }))
}

const readOnly = { promptSuggestions: true, defaultPermissionMode: 'readOnly' }
const noDefault = { promptSuggestions: true, defaultPermissionMode: null }
const inbox: SourceInbox = { provider: 'demo', instance: 'default', active: true, items: [], dismissed: [], refreshedAt: null, refreshing: false, problem: null }
const sources: SourceDescriptor[] = [{ provider: 'demo', name: 'Demo', settings: [], instances: [] }]
const defaultAccount = { agent: 'codex', id: 'default', label: null, email: null, plan: null, signedIn: true, createdAt: 0 } as const
const alternateAccount = { ...defaultAccount, id: 'alternate', label: 'Alternate' }
const accounts: AgentAccounts = { accounts: [defaultAccount, alternateAccount], active: { codex: alternateAccount.id }, autoSwitch: false }

function usageFor(account: string, usedPercent: number): AgentUsage {
  return { agent: 'codex', account, status: 'ok', plan: null, error: null, updatedAt: Date.now(), resetCredits: null,
    windows: [{ kind: 'session', model: null, usedPercent, windowMinutes: 300, resetsAt: Date.now() + 60_000 }] }
}

const provider = {
  id: 'gemini-custom', name: 'Gemini', preset: 'custom', anthropic: null, openai: null,
  gemini: { baseUrl: 'https://example.test' },
  models: [{ id: 'gemini-test', label: 'Gemini', contextWindow: null, maxOutput: null, efforts: [] }],
  defaultModel: 'gemini-test', smallModel: 'gemini-test',
  agents: ['antigravity'], headers: {}, smallJobs: 'provider', hasKey: true, revision: 1, createdAt: 1, updatedAt: 1
}

describe('core connection startup', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(connectRpc).mockReset()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useCore.setState(useCore.getInitialState(), true)
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each(['tasks.list', 'conversations.list'])('reconnects when %s never replies', async (method) => {
    const stalled = core((name, reply) => { if (name !== method) reply([]) })
    const recovered = core()
    vi.mocked(connectRpc).mockResolvedValueOnce(stalled).mockResolvedValue(recovered)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(stalled.close).toHaveBeenCalledOnce()
    expect(useCore.getState()).toMatchObject({ rpc: null, connectionError: 'initial core data timed out' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(useCore.getState()).toMatchObject({ rpc: recovered, connection: 'connected', connectionError: null })
  })

  it('does not publish a closed core when the optional conversation summary loses its connection', async () => {
    const first = core((method, reply) => {
      if (method === 'tasks.list') reply([])
      if (method === 'conversations.list') first.close()
    }, ['prompt-suggestions'])
    const next = core()
    const published: RpcConnection[] = []
    const unsubscribe = useCore.subscribe(({ rpc }) => { if (rpc) published.push(rpc) })
    try {
      vi.mocked(connectRpc).mockResolvedValueOnce(first).mockResolvedValue(next)
      startCoreConnection()
      await vi.advanceTimersByTimeAsync(0)
      expect(useCore.getState()).toMatchObject({ rpc: null, connection: 'connecting' })
      expect(published).not.toContain(first)
      await vi.advanceTimersByTimeAsync(1000)
      expect(useCore.getState().rpc).toBe(next)
    } finally {
      unsubscribe()
    }
  })

  it.each(['usage.list', 'sources.list', 'system.chatSettings'])('restores existing terminals while %s is pending', async (stalled) => {
    const respond = vi.fn<Respond>((method, reply) => {
      if (method !== stalled) reply(method === 'terminals.list' ? [terminal] : [])
    })
    const rpc = core(respond, ['prompt-suggestions'])
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    expect(respond.mock.calls.map(([method]) => method)).toContain(stalled)
    expect(useCore.getState()).toMatchObject({ rpc, connection: 'connected', terminals: [terminal], activeTerminalId: terminal.id })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(useCore.getState().sources).toEqual([])
    expect(connectRpc).toHaveBeenCalledOnce()
    expect(rpc.close).not.toHaveBeenCalled()
    rpc.close()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ rpc: null, connection: 'connecting' })
  })

  it('publishes successful chat settings and terminals while an unrelated startup read stalls', async () => {
    const rpc = core((method, reply) => {
      if (method === 'usage.list') return
      reply(method === 'system.chatSettings' ? readOnly : method === 'terminals.list' ? [terminal] : [])
    }, ['prompt-suggestions'])
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ rpc, chatSettingsStatus: 'ready', chatSettings: readOnly, terminals: [terminal] })
  })

  it.each(['accounts.list', 'usage.list'])('shows accounts and quota before sources load, with %s returning first', async (first) => {
    const defaultUsage = usageFor(defaultAccount.id, 10)
    const spent = usageFor(alternateAccount.id, 100)
    const respond = new Map<string, () => void>()
    const rpc = core((method, reply) => {
      if (method === 'sources.list') return
      if (method === 'accounts.list') respond.set(method, () => reply(accounts))
      else if (method === 'usage.list') respond.set(method, () => reply([defaultUsage, spent]))
      else reply([])
    }, ['agent-accounts'])
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState().rpc).toBe(rpc)
    respond.get(first)?.()
    await vi.advanceTimersByTimeAsync(0)
    if (first === 'accounts.list') expect(useCore.getState().accounts).toEqual(accounts)
    else expect(useCore.getState().accountUsage).toEqual([defaultUsage, spent])
    respond.get(first === 'accounts.list' ? 'usage.list' : 'accounts.list')?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ accounts, usage: { codex: spent }, sources: null })
    const confirmed = confirmQuota('codex')
    const asking = useConfirmDialog.getState().asking
    expect(asking).not.toBeNull()
    asking?.answer(false)
    expect(await confirmed).toBe(false)
  })

  it('keeps account and usage notifications over overlapping startup snapshots', async () => {
    let finishAccounts = () => {}
    let finishUsage = () => {}
    const oldDefault = usageFor(defaultAccount.id, 10)
    const latestDefault = usageFor(defaultAccount.id, 70)
    const removedUsage = usageFor(alternateAccount.id, 20)
    const updatedAccounts: AgentAccounts = { ...accounts, accounts: [defaultAccount], active: {} }
    const rpc = core((method, reply) => {
      if (method === 'accounts.list') finishAccounts = () => reply(accounts)
      else if (method === 'usage.list') finishUsage = () => reply([oldDefault, removedUsage])
      else reply([])
    }, ['agent-accounts'])
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    notify(rpc, 'accounts.changed', { accounts: updatedAccounts })
    notify(rpc, 'usage.changed', { usage: latestDefault })
    finishAccounts()
    finishUsage()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ accounts: updatedAccounts, accountUsage: [latestDefault], usage: { codex: latestDefault } })
  })

  it('publishes the provider list while an unrelated startup read stalls', async () => {
    const rpc = core((method, reply) => {
      if (method === 'usage.list') return
      reply(method === 'modelProviders.list' ? [provider] : [])
    }, ['model-providers'])
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState().modelProviders).toEqual([provider])
  })

  it('keeps a provider change over a late startup snapshot', async () => {
    let finishProviders = () => {}
    const rpc = core((method, reply) => {
      if (method === 'modelProviders.list') finishProviders = () => reply([provider])
      else reply([])
    }, ['model-providers'])
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    const updated = { ...provider, revision: 2 }
    notify(rpc, 'modelProviders.changed', { providers: [updated] })
    finishProviders()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState().modelProviders).toEqual([updated])
  })

  it('applies a settings notification immediately and keeps it over an older snapshot', async () => {
    let finishSettings = () => {}
    const rpc = core((method, reply) => {
      if (method === 'system.chatSettings') finishSettings = () => reply(noDefault)
      else if (method !== 'sources.list') reply([])
    }, ['prompt-suggestions'])
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ rpc, chatSettingsStatus: 'loading' })
    notify(rpc, 'system.chatSettingsChanged', { settings: readOnly })
    expect(useCore.getState()).toMatchObject({ chatSettingsStatus: 'ready', chatSettings: readOnly })
    finishSettings()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(useCore.getState()).toMatchObject({ chatSettingsStatus: 'ready', chatSettings: readOnly })
  })

  it('recovers from a settings rejection on retry and distinguishes a successful empty default', async () => {
    let first = true
    const rpc = core((method, reply, reject) => {
      if (method === 'system.chatSettings' && first) {
        first = false
        reject()
      } else reply(method === 'system.chatSettings' ? noDefault : [])
    }, ['prompt-suggestions'])
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ rpc, chatSettingsStatus: 'failed', chatSettings: null })
    retryChatSettings()
    expect(useCore.getState().chatSettingsStatus).toBe('loading')
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ rpc, chatSettingsStatus: 'ready', chatSettings: noDefault })
  })

  it.each([false, true])('allows a legacy core with advertised settings support: %s', async (advertised) => {
    const respond = vi.fn<Respond>((method, reply, reject) => {
      if (method === 'system.chatSettings') reject(RPC_ERROR.methodNotFound)
      else reply([])
    })
    const rpc = core(respond, advertised ? ['chat-options', 'prompt-suggestions'] : ['chat-options'])
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ rpc, chatSettingsStatus: 'unsupported', chatSettings: null })
    expect(respond.mock.calls.filter(([method]) => method === 'system.chatSettings')).toHaveLength(Number(advertised))
  })

  it.each(['failure', 'empty', 'notification'] as const)('reconciles the inbox on startup: %s', async (outcome) => {
    const updated = { ...inbox, instance: 'second' }
    useCore.setState({ inboxOpen: true, overviewOpen: false, inboxes: { [inboxKey(inbox)]: inbox } })
    let finishInbox = () => {}
    const rpc = core((method, reply, reject) => {
      if (method === 'sources.inbox') finishInbox = outcome === 'failure' ? reject : () => reply([])
      else reply([])
    })
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    if (outcome !== 'empty') notify(rpc, 'sources.inboxChanged', { inbox: updated })
    finishInbox()
    await vi.advanceTimersByTimeAsync(0)
    const expected = {
      ...(outcome === 'failure' ? { [inboxKey(inbox)]: inbox } : {}),
      ...(outcome !== 'empty' ? { [inboxKey(updated)]: updated } : {})
    }
    expect(useCore.getState().inboxes).toEqual(expected)
    expect(useCore.getState()).toMatchObject({ inboxOpen: outcome !== 'empty', overviewOpen: outcome === 'empty' })
  })

  it('keeps cached startup data on close, then preserves failed source data or clears it on a successful empty list', async () => {
    const updated = { ...inbox, refreshedAt: 1 }
    const cached = { [inboxKey(inbox)]: inbox }
    useCore.setState({ inboxOpen: true, overviewOpen: false, inboxes: cached, sources })
    const first = core((method, reply) => {
      if (method === 'sources.inbox' || method === 'usage.list' || method === 'system.chatSettings') return
      reply([])
    }, ['prompt-suggestions'])
    const second = core((method, reply, reject) => {
      if (method === 'sources.list') reject()
      else reply(method === 'sources.inbox' ? [updated] : method === 'system.chatSettings' ? readOnly : [])
    }, ['prompt-suggestions'])
    const third = core()
    vi.mocked(connectRpc).mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValue(third)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    first.close()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ rpc: null, inboxOpen: true, overviewOpen: false, chatSettings: null, chatSettingsStatus: 'loading' })
    expect(useCore.getState().inboxes).toEqual(cached)
    expect(useCore.getState().sources).toEqual(sources)
    await vi.advanceTimersByTimeAsync(1000)
    expect(useCore.getState()).toMatchObject({ rpc: second, inboxOpen: true, chatSettingsStatus: 'ready', chatSettings: readOnly })
    expect(useCore.getState().inboxes).toEqual({ [inboxKey(updated)]: updated })
    expect(useCore.getState().sources).toEqual(sources)
    second.close()
    await vi.advanceTimersByTimeAsync(1000)
    expect(useCore.getState()).toMatchObject({ rpc: third, inboxOpen: false, overviewOpen: true, chatSettingsStatus: 'unsupported' })
    expect(useCore.getState().sources).toEqual([])
    expect(useCore.getState().inboxes).toEqual({})
  })

  it('keeps the connection when the sources list fails', async () => {
    const rpc = core((method, reply, reject) => {
      if (method === 'sources.list') reject()
      else reply([])
    })
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(3_500)
    expect(connectRpc).toHaveBeenCalledOnce()
    expect(rpc.close).not.toHaveBeenCalled()
    expect(useCore.getState()).toMatchObject({ rpc, connection: 'connected', connectionError: null })
  })

  it('preserves a successful conversation retry after the other startup reads finish', async () => {
    let firstList = true
    let finishUsage = () => {}
    const rpc = core((method, reply, reject) => {
      if (method === 'conversations.list' && firstList) {
        firstList = false
        reject()
      } else if (method === 'usage.list') {
        finishUsage = () => reply([])
      } else reply([])
    })
    vi.mocked(connectRpc).mockResolvedValue(rpc)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState().attentionSummaryError).toBe('temporarily unavailable')
    await refreshAttentionSummaries()
    expect(useCore.getState().attentionSummaryError).toBeNull()
    finishUsage()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCore.getState()).toMatchObject({ attentionSummaryError: null, attentionSummaryLoading: false })
  })

  it('backs off consecutive failures', async () => {
    vi.mocked(connectRpc).mockRejectedValue(new Error('offline'))
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(2999)
    expect(connectRpc).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(connectRpc).toHaveBeenCalledTimes(3)
  })

  it.each(['open-before-list', 'open-after-list', 'close-after-list', 'unchanged'])('keeps current terminals after optional loading: %s', async (action) => {
    const listed = action.startsWith('open') ? [] : [terminal]
    if (action === 'close-after-list') useCore.setState({ terminals: [terminal], activeTerminalId: terminal.id })
    let finishList = () => {}
    let finishSettings = () => {}
    const client = createRpcClient((frame) => {
      const request = JSON.parse(frame)
      const reply = (result: unknown) => client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
      if (request.method === 'terminals.list') {
        finishList = () => reply(listed)
        if (action === 'open-before-list') return
      }
      if (request.method === 'system.chatSettings') {
        finishSettings = () => client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'settings unavailable' } }))
        return
      }
      queueMicrotask(() => {
        if (request.method === 'terminals.open' || request.method === 'terminals.close') {
          client.receive(JSON.stringify({ jsonrpc: '2.0', method: 'terminals.changed', params: { terminals: request.method === 'terminals.open' ? [terminal] : [] } }))
          reply(request.method === 'terminals.open' ? terminal : { ok: true })
        } else reply(request.method === 'terminals.list' ? listed : [])
      })
    })
    vi.mocked(connectRpc).mockResolvedValue({ ...client, features: ['prompt-suggestions'], closed: new Promise(() => {}), close: () => {} })
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    if (action.startsWith('open')) {
      const opening = openTerminal('/project')
      await vi.advanceTimersByTimeAsync(0)
      await opening
      expect(useCore.getState().terminals).toEqual([terminal])
    } else if (action === 'close-after-list') {
      closeTerminal(terminal.id)
      await vi.advanceTimersByTimeAsync(0)
    }
    if (action === 'open-before-list') { finishList(); await vi.advanceTimersByTimeAsync(0) }
    finishSettings()
    await vi.advanceTimersByTimeAsync(0)
    const expected = action === 'close-after-list' ? [] : [terminal]
    expect(useCore.getState().terminals).toEqual(expected)
    expect(useCore.getState().activeTerminalId).toBe(expected[0]?.id ?? null)
  })
})
