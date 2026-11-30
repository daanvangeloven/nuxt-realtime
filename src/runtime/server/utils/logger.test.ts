import { describe, it, expect, vi, afterEach } from 'vitest'
import { createRealtimeLogger } from './logger'

describe('createRealtimeLogger json format', () => {
  afterEach(() => vi.restoreAllMocks())

  function capture() {
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    return { out, err, parse: (spy: typeof out) => JSON.parse(String(spy.mock.calls[0]![0])) }
  }

  it('writes info to stdout as one JSON line with the tag and extra data', () => {
    const { out, err, parse } = capture()
    createRealtimeLogger('debug', 'json').info('hello', { a: 1 })

    expect(err).not.toHaveBeenCalled()
    expect(String(out.mock.calls[0]![0]).endsWith('\n')).toBe(true)
    expect(parse(out)).toMatchObject({ level: 'info', tag: 'nuxt-realtime', message: 'hello [object Object]', data: { a: 1 } })
  })

  it('writes errors to stderr and extracts the Error message and stack', () => {
    const { out, err, parse } = capture()
    const error = new Error('boom')
    createRealtimeLogger('debug', 'json').error('failed', error)

    expect(out).not.toHaveBeenCalled()
    const line = parse(err)
    expect(line).toMatchObject({ level: 'error', message: 'failed boom', error: { message: 'boom', stack: error.stack } })
    expect(line.data).toBeUndefined()
  })

  it('writes warnings to stderr', () => {
    const { out, err } = capture()
    createRealtimeLogger('debug', 'json').warn('careful')
    expect(err).toHaveBeenCalledOnce()
    expect(out).not.toHaveBeenCalled()
  })
})
