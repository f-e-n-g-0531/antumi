import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectRpc, createRpcClient, type RpcConnection } from '@antumi/protocol'
import { closeTerminal, openTerminal, startCoreConnection, useCore } from './core-store'

vi.mock('@antumi/protocol', async (original) => ({
  ...await original<typeof import('@antumi/protocol')>(),
  connectRpc: vi.fn()
}))
vi.mock('./core-endpoint', () => ({ resolveCoreEndpoint: async () => ({ port: 1, token: 'test' }) }))

function core(silent: string[] = []): RpcConnection {
  let end = () => {}
  const client = createRpcClient((frame) => {
    const request = JSON.parse(frame)
    if (!silent.includes(request.method)) queueMicrotask(() => client.receive(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: [] })))
  })
  return {
    ...client, features: [],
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

  it.each(['tasks.list', 'conversations.list', 'usage.list', 'sources.list'])('handles startup when %s never replies', async (method) => {
    const stalled = core([method])
    const recovered = core()
    vi.mocked(connectRpc).mockResolvedValueOnce(stalled).mockResolvedValue(recovered)
    startCoreConnection()
    await vi.advanceTimersByTimeAsync(0)
    if (method === 'usage.list' || method === 'sources.list') {
      expect(useCore.getState()).toMatchObject({ rpc: stalled, connection: 'connected', attentionSummaryLoading: false })
      stalled.close()
      await vi.advanceTimersByTimeAsync(0)
      expect(useCore.getState()).toMatchObject({ rpc: null, connection: 'connecting' })
      return
    }
    await vi.advanceTimersByTimeAsync(15_000)
    expect(stalled.close).toHaveBeenCalledOnce()
    expect(useCore.getState()).toMatchObject({ rpc: null, connectionError: 'initial core data timed out' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(useCore.getState()).toMatchObject({ rpc: recovered, connection: 'connected', connectionError: null })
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
    const terminal = { id: '00000001-0000-4000-8000-000000000000', sessionId: 'shell', cwd: '/project', title: 'shell', createdAt: 0 }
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
