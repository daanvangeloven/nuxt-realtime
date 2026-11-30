import { describe, it, expect, vi, afterEach } from 'vitest'
import { bootPlugin, collect, createCluster, flush, type Booted } from '../../../../test/plugin-harness'

const servers: Booted[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map(s => s.close()))
})

async function instances(n = 2) {
  const cluster = createCluster()
  for (let i = 0; i < n; i++) servers.push(await bootPlugin({ cluster, instanceId: `instance-${i}` }))
  return { cluster, servers: [...servers] }
}

describe('cross-server storage sync', () => {
  it('a subscriber on another instance receives the write, keyed relative to the client mount', async () => {
    const { servers: [a, b] } = await instances()
    const [writer, reader] = [await a!.connect(), await b!.connect()]
    const updates = collect(reader, 'storage:updated')
    await reader.emitWithAck('storage:subscribe', 'chat:room')

    await writer.emitWithAck('storage:set', { key: 'chat:room', value: 42 })
    await vi.waitFor(() => expect(updates).toEqual([{ key: 'chat:room', value: 42 }]))
  })

  it('every subscriber on the other instance gets it exactly once, and unsubscribed clients nothing', async () => {
    const { servers: [a, b] } = await instances()
    const writer = await a!.connect()
    const [r1, r2, idle] = [await b!.connect(), await b!.connect(), await b!.connect()]
    const got = [r1, r2, idle].map(s => collect(s, 'storage:updated'))
    await r1.emitWithAck('storage:subscribe', 'k')
    await r2.emitWithAck('storage:subscribe', 'k')

    await writer.emitWithAck('storage:set', { key: 'k', value: 'hello' })
    await vi.waitFor(() => expect(got[0]).toHaveLength(1))
    await flush(r1, r2, idle)
    expect(got.map(g => g.length)).toEqual([1, 1, 0])
  })

  it('subscribers on the writing instance get the update once, not again via the storage watch', async () => {
    const { servers: [a] } = await instances()
    const [writer, local] = [await a!.connect(), await a!.connect()]
    const [mine, theirs] = [collect(writer, 'storage:updated'), collect(local, 'storage:updated')]
    await writer.emitWithAck('storage:subscribe', 'k')
    await local.emitWithAck('storage:subscribe', 'k')

    await writer.emitWithAck('storage:set', { key: 'k', value: 1 })
    await flush(writer, local)
    expect(mine).toEqual([])
    expect(theirs).toEqual([{ key: 'k', value: 1 }])
  })

  it('a server-side write and a removal on one instance reach subscribers on another', async () => {
    const { servers: [a, b] } = await instances()
    const reader = await b!.connect()
    const updates = collect(reader, 'storage:updated')
    await reader.emitWithAck('storage:subscribe', 'counter')

    await a!.storage.setItem('counter', 42)
    await vi.waitFor(() => expect(updates).toHaveLength(1))
    await a!.storage.removeItem('counter')
    await vi.waitFor(() => expect(updates).toEqual([{ key: 'counter', value: 42 }, { key: 'counter', value: null }]))
  })

  it('a failing read in the watch callback is logged and does not stop later updates', async () => {
    const { servers: [a, b] } = await instances()
    const reader = await b!.connect()
    const updates = collect(reader, 'storage:updated')
    await reader.emitWithAck('storage:subscribe', 'k')
    vi.spyOn(b!.storage, 'getItem').mockRejectedValueOnce(new Error('down'))

    await a!.storage.setItem('k', 1)
    await vi.waitFor(() => expect(b!.logger.error).toHaveBeenCalledWith('Watch callback error:', expect.any(Error)))
    await a!.storage.setItem('k', 2)
    await vi.waitFor(() => expect(updates).toEqual([{ key: 'k', value: 2 }]))
  })

  it('remaining instances still sync after another one shuts down', async () => {
    const { servers: [a, b, c] } = await instances(3)
    const [writer, reader] = [await a!.connect(), await c!.connect()]
    const updates = collect(reader, 'storage:updated')
    await reader.emitWithAck('storage:subscribe', 'data')
    await b!.close()

    await writer.emitWithAck('storage:set', { key: 'data', value: 'after-b-shutdown' })
    await vi.waitFor(() => expect(updates).toEqual([{ key: 'data', value: 'after-b-shutdown' }]))
  })
})
