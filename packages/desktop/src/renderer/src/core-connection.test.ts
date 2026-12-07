import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectRpc, createRpcClient, type RpcConnection } from '@antumi/protocol'
import { startCoreConnection, useCore } from './core-store'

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
})
