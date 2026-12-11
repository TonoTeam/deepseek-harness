import { describe, expect, it } from 'vitest'
import { admit, containerMemory, LoadMonitor, overloaded, shouldCool } from '../../src/tono-agent/load.ts'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const limits = { maxLagMs: 200, maxMemory: 0.8, coolMemory: 0.85 }
const calm = { lagMs: 20, memory: 0.4 }

describe('tono-agent worker load', () => {
  it('asks for every free slot while calm', () => {
    expect(admit(5, false, calm, limits)).toBe(5)
    expect(admit(0, false, calm, limits)).toBe(0)
  })

  it('stops taking runs while the event loop lags or memory runs short', () => {
    expect(overloaded({ lagMs: 450, memory: 0.4 }, limits)).toBe('lag')
    expect(overloaded({ lagMs: 20, memory: 0.9 }, limits)).toBe('memory')
    expect(admit(5, false, { lagMs: 450, memory: 0.4 }, limits)).toBe(0)
    expect(admit(5, false, { lagMs: 20, memory: 0.9 }, limits)).toBe(0)
  })

  it('still takes one run when it holds none at all', () => {
    expect(admit(5, true, { lagMs: 450, memory: 0.9 }, limits)).toBe(1)
  })

  it('ignores lag when its limit is off', () => {
    expect(admit(5, false, { lagMs: 9000, memory: 0.4 }, { ...limits, maxLagMs: 0 })).toBe(5)
  })

  it('suspends parked runs only when memory is tighter still', () => {
    expect(shouldCool({ lagMs: 0, memory: 0.82 }, limits)).toBe(false)
    expect(shouldCool({ lagMs: 0, memory: 0.9 }, limits)).toBe(true)
  })

  it('reads the container memory: the smallest limit up the cgroup tree, and use less page cache', () => {
    const files = (entries: Record<string, string>) => (path: string) => {
      const value = entries[path]
      if (value === undefined) throw new Error('missing')
      return value
    }
    const gib = 1024 ** 3
    // A container without its own limit under a pod with one: the pod's limit counts.
    const nested = containerMemory(files({
      '/proc/self/cgroup': '0::/kubepods/pod1/ctr\n',
      '/sys/fs/cgroup/kubepods/pod1/ctr/memory.max': 'max\n',
      '/sys/fs/cgroup/kubepods/pod1/memory.max': `${2 * gib}\n`,
      '/sys/fs/cgroup/kubepods/pod1/ctr/memory.current': `${gib}\n`,
      '/sys/fs/cgroup/kubepods/pod1/ctr/memory.stat': `anon 1\ninactive_file ${gib / 4}\nactive_file 2\n`,
    }))
    expect(nested.limit).toBeLessThanOrEqual(2 * gib)
    expect(nested.used?.()).toBe(gib * 3 / 4)
    // cgroup v1.
    const v1 = containerMemory(files({
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': `${gib}`,
      '/sys/fs/cgroup/memory/memory.usage_in_bytes': `${gib / 2}`,
      '/sys/fs/cgroup/memory/memory.stat': `total_inactive_file ${gib / 4}\n`,
    }))
    expect(v1.limit).toBeLessThanOrEqual(gib)
    expect(v1.used?.()).toBe(gib / 4)
    // Nothing readable: the machine's memory, and RSS for use.
    const none = containerMemory(files({}))
    expect(none.limit).toBeGreaterThan(0)
    expect(none.used).toBeUndefined()
  })

  it('sees the event loop held up, and only in the window it happened', async () => {
    const monitor = new LoadMonitor()
    try {
      await sleep(250)
      expect(monitor.sample().lagMs).toBeLessThan(100)
      const start = Date.now()
      while (Date.now() - start < 300) { /* hold the loop */ }
      await sleep(150)
      expect(monitor.sample().lagMs).toBeGreaterThan(200)
      await sleep(250)
      expect(monitor.sample().lagMs).toBeLessThan(100)
    } finally {
      monitor.close()
    }
  })
})
