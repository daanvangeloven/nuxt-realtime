import { describe, it, expect, vi, beforeEach } from 'vitest'
import { LogLevels } from 'consola'
import { useRuntimeConfig } from '#app'
import { _resetLogger, useRealtimeLogger } from './useRealtimeLogger'

vi.mock('#app', () => ({
  useRuntimeConfig: vi.fn(),
}))

function mockLevel(level: string | null) {
  vi.mocked(useRuntimeConfig).mockReturnValue({
    public: { nuxtRealtime: { logging: { level } } },
  } as ReturnType<typeof useRuntimeConfig>)
}

describe('useRealtimeLogger', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    _resetLogger()
  })

  // --- Level mapping ---

  it.each([
    ['debug', LogLevels.debug],
    ['info', LogLevels.info],
    ['warn', LogLevels.warn],
    ['error', LogLevels.error],
    ['silent', LogLevels.silent],
  ])('maps level "%s" to the correct consola level', (level, expected) => {
    mockLevel(level)
    expect(useRealtimeLogger().level).toBe(expected)
  })

  // --- Fallback behavior (import.meta.dev is undefined/falsy in the test environment,
  //     so the production fallback — LogLevels.warn — applies) ---

  it('falls back to LogLevels.warn when level is null', () => {
    mockLevel(null)
    expect(useRealtimeLogger().level).toBe(LogLevels.warn)
  })

  it('falls back to LogLevels.warn when level is an unknown string', () => {
    mockLevel('verbose')
    expect(useRealtimeLogger().level).toBe(LogLevels.warn)
  })

  it('falls back to LogLevels.warn when level is an empty string', () => {
    mockLevel('')
    expect(useRealtimeLogger().level).toBe(LogLevels.warn)
  })

  it('falls back to LogLevels.warn when level has incorrect casing', () => {
    mockLevel('DEBUG')
    expect(useRealtimeLogger().level).toBe(LogLevels.warn)
  })

  // --- Tag ---

  it('tags the logger with nuxt-realtime', () => {
    mockLevel('info')
    const logger = useRealtimeLogger()
    expect(logger.options.defaults?.tag).toBe('nuxt-realtime')
  })

  // --- Memoisation ---

  it('creates the logger once and reuses it, reading the config only on first use', () => {
    mockLevel('info')

    const first = useRealtimeLogger()
    const second = useRealtimeLogger()

    expect(second).toBe(first)
    expect(useRuntimeConfig).toHaveBeenCalledTimes(1)
  })

  it('builds a fresh logger from the current config after a reset', () => {
    mockLevel('debug')
    const first = useRealtimeLogger()
    _resetLogger()
    mockLevel('error')

    const second = useRealtimeLogger()

    expect(second).not.toBe(first)
    expect(second.level).toBe(LogLevels.error)
  })
})
