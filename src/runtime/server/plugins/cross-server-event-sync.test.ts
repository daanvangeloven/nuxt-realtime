import { describe, it, expect, vi, afterEach } from 'vitest'
import { bootPlugin, collect, createCluster, flush, type Booted } from '../../../../test/plugin-harness'

const servers: Booted[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => s.close()))
})

async function instances(n = 2) {
  const cluster = createCluster()
  for (let i = 0; i < n; i++) servers.push(await bootPlugin({ cluster, instanceId: `instance-${i}` }))
  return [...servers]
}

const subscribed = async (server: Booted, channel: string) => {
  const s = await server.connect()
  await s.emitWithAck('event:subscribe', channel)
  return { s, got: collect(s, 'event:received') }
}

describe('cross-server event relay', () => {
  it('a subscriber on another instance receives the published event', async () => {
    const [a, b] = await instances()
    const publisher = await a!.connect()
    const { got } = await subscribed(b!, 'chat')
    await publisher.emitWithAck('event:publish', { channel: 'chat', data: { text: 'hello' } })
    await vi.waitFor(() => expect(got).toEqual([{ channel: 'chat', data: { text: 'hello' } }]))
  })

  it('every subscriber on the other instance gets it once, and other channels or no subscription get nothing', async () => {
    const [a, b] = await instances()
    const publisher = await a!.connect()
    const [one, two, other] = [await subscribed(b!, 'broadcast'), await subscribed(b!, 'broadcast'), await subscribed(b!, 'channel-1')]
    const idle = await b!.connect()
    const idleGot = collect(idle, 'event:received')

    await publisher.emitWithAck('event:publish', { channel: 'broadcast', data: 'hi' })
    await vi.waitFor(() => expect(one.got).toHaveLength(1))
    await flush(one.s, two.s, other.s, idle)
    expect([one.got.length, two.got.length, other.got.length, idleGot.length]).toEqual([1, 1, 0, 0])
  })

  it('local subscribers get a publish once, and the publisher only with includeSelf', async () => {
    const [a] = await instances()
    const publisher = await subscribed(a!, 'n')
    const local = await subscribed(a!, 'n')
    await publisher.s.emitWithAck('event:publish', { channel: 'n', data: 'ping' })
    await flush(publisher.s, local.s)
    expect(publisher.got).toEqual([])
    expect(local.got).toHaveLength(1)

    await publisher.s.emitWithAck('event:publish', { channel: 'n', data: 'me', includeSelf: true })
    await flush(publisher.s, local.s)
    expect(publisher.got).toEqual([{ channel: 'n', data: 'me' }])
  })

  it('includeSelf does not cause double delivery on another instance', async () => {
    const [a, b] = await instances()
    const publisher = await a!.connect()
    const { s, got } = await subscribed(b!, 'room')
    await publisher.emitWithAck('event:publish', { channel: 'room', data: 'x', includeSelf: true })
    await vi.waitFor(() => expect(got).toHaveLength(1))
    await flush(s)
    expect(got).toHaveLength(1)
  })

  it('remaining instances still relay after another one shuts down', async () => {
    const [a, b, c] = await instances(3)
    const publisher = await a!.connect()
    const { got } = await subscribed(c!, 'updates')
    await b!.close()
    await publisher.emitWithAck('event:publish', { channel: 'updates', data: 'after-b-shutdown' })
    await vi.waitFor(() => expect(got).toEqual([{ channel: 'updates', data: 'after-b-shutdown' }]))
  })

  it('lock changes and presence reach watchers on another instance', async () => {
    const [a, b] = await instances()
    const [owner, watcher] = [await a!.connect(), await b!.connect()]
    const locks = collect<{ key: string, owner: string | null }>(watcher, 'lock:changed')
    const presence = collect<{ info: unknown }>(watcher, 'presence:changed')
    await watcher.emitWithAck('lock:subscribe', 'doc')
    await watcher.emitWithAck('presence:subscribeRoom', 'r')

    await owner.emitWithAck('lock:claim', { key: 'doc' })
    await owner.emitWithAck('presence:join', { room: 'r', info: { n: 1 } })
    await vi.waitFor(() => {
      expect(locks).toMatchObject([{ key: 'doc', owner: owner.id }])
      expect(presence).toEqual([{ room: 'r', connectionId: owner.id, info: { n: 1 } }])
    })
  })
})
