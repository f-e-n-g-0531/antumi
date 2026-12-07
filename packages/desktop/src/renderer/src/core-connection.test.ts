import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectRpc, createRpcClient, type RpcConnection } from '@antumi/protocol'
import { closeTerminal, openTerminal, refreshAttentionSummaries, startCoreConnection, useCore } from './core-store'

vi.mock('@antumi/protocol', async (original) => ({
  ...await original<typeof import('@antumi/protocol')>(),
  connectRpc: vi.fn()
}))
vi.mock('./core-endpoint', () => ({ resolveCoreEndpoint: async () => ({ port: 1, token: 'test' }) }))

const terminal = { id: '00000001-0000-4000-8000-000000000000', sessionId: 'shell', cwd: '/project', title: 'shell', createdAt: 0 }

type Respond = (method: string, reply: (result: unknown) => void, reject: () => void) => void

function core(respond?: Respond, features: string[] = []): RpcConnection {
  let end = () => {}
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame)
    const reply = (result: unknown) => client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
    const reject = () => client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'temporarily unavailable' } }))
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
