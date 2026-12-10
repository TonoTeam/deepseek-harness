/**
 * How loaded the worker process is: event-loop delay and memory against the container's limit. A run waiting on
 * the model or a tool costs little CPU, so slots alone do not say when a worker is full: these do.
 * @module
 */
import { readFileSync } from 'node:fs'
import { totalmem } from 'node:os'

export interface LoadLimits {
  /** Stop taking runs while the event loop was held up longer than this (milliseconds); 0 turns it off. */
  readonly maxLagMs: number
  /** Stop taking runs while the process uses more than this share of its memory limit (0–1). */
  readonly maxMemory: number
  /** Past this share, parked runs are suspended (the cold path) to give memory back. */
  readonly coolMemory: number
}

export interface LoadSample {
  /** The longest the event loop was held up in the last window, in milliseconds. */
  readonly lagMs: number
  /** Resident memory as a share of the process's memory limit. */
  readonly memory: number
}

/** Whether the worker is over a limit, and which. */
export function overloaded(sample: LoadSample, limits: LoadLimits): 'lag' | 'memory' | undefined {
  if (sample.memory > limits.maxMemory) return 'memory'
  if (limits.maxLagMs > 0 && sample.lagMs > limits.maxLagMs) return 'lag'
  return undefined
}

/**
 * How many runs to ask for now: the free slots, or none while overloaded. A worker holding no run at all (parked
 * ones count) still takes one, so a loaded machine never stops a worker from making progress altogether.
 */
export function admit(free: number, idle: boolean, sample: LoadSample, limits: LoadLimits): number {
  if (free <= 0) return 0
  if (overloaded(sample, limits) === undefined) return free
  return idle ? 1 : 0
}

/** Whether to give memory back by suspending a parked run. */
export function shouldCool(sample: LoadSample, limits: LoadLimits): boolean {
  return sample.memory > limits.coolMemory
}

/** Reads a file; tests pass their own. */
type Read = (path: string) => string

/** The process's cgroup v2 directory under /sys/fs/cgroup, from the `0::<path>` line of /proc/self/cgroup. */
function cgroupDir(read: Read): string | undefined {
  try {
    const line = read('/proc/self/cgroup').split('\n').find(entry => entry.startsWith('0::'))
    if (line === undefined) return undefined
    const path = line.slice(3).trim()
    return path === '/' ? '/sys/fs/cgroup' : `/sys/fs/cgroup${path}`
  } catch {
    return undefined
  }
}

function numberIn(read: Read, path: string): number | undefined {
  try {
    const value = Number(read(path).trim())
    return Number.isFinite(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

function statField(read: Read, path: string, field: string): number {
  try {
    const line = read(path).split('\n').find(entry => entry.startsWith(`${field} `))
    return line === undefined ? 0 : Number(line.split(' ')[1]) || 0
  } catch {
    return 0
  }
}

/**
 * The container's memory: its limit (the smallest `memory.max` from the process's cgroup up to the root, so a
 * pod-level limit counts too; cgroup v1 as a fallback; the machine's memory when nothing limits it) and how much of
 * it is in use as the OOM killer sees it (`memory.current` less reclaimable page cache), when the cgroup says.
 */
export function containerMemory(read: Read = path => readFileSync(path, 'utf8')): { limit: number; used?: () => number } {
  const machine = totalmem()
  const dir = cgroupDir(read)
  if (dir !== undefined) {
    let limit = machine
    for (let at = dir; at.startsWith('/sys/fs/cgroup'); at = at.slice(0, at.lastIndexOf('/'))) {
      // "max" (no limit here) reads as undefined.
      limit = Math.min(limit, numberIn(read, `${at}/memory.max`) ?? machine)
    }
    const current = `${dir}/memory.current`
    if (numberIn(read, current) !== undefined) {
      return { limit, used: () => (numberIn(read, current) ?? 0) - statField(read, `${dir}/memory.stat`, 'inactive_file') }
    }
    return { limit }
  }
  // cgroup v1: a huge number means unlimited.
  const v1 = '/sys/fs/cgroup/memory'
  const limit = Math.min(numberIn(read, `${v1}/memory.limit_in_bytes`) ?? machine, machine)
  if (numberIn(read, `${v1}/memory.usage_in_bytes`) !== undefined) {
    return { limit, used: () => (numberIn(read, `${v1}/memory.usage_in_bytes`) ?? 0)
      - statField(read, `${v1}/memory.stat`, 'total_inactive_file') }
  }
  return { limit }
}

/** How often the event loop is checked: a tick that fires late shows how long the loop was held up. */
const TICK_MS = 100
/** How often a load sample is taken. */
const SAMPLE_MS = 1000

/**
 * Samples the process's load once a second on its own timer (never waiting on the server), keeping the latest.
 * Event-loop delay is how late a 100 ms tick fires; node's `monitorEventLoopDelay` counts its own sampling interval
 * and, over a short window, its p99 misses a single long block. Memory is the container's use against its limit,
 * or this process's RSS where the cgroup does not say.
 */
export class LoadMonitor {
  private readonly memory = containerMemory()
  private worst = 0
  private last = performance.now()
  /** The latest sample. */
  latest: LoadSample = { lagMs: 0, memory: 0 }
  private readonly ticker = setInterval(() => {
    const now = performance.now()
    this.worst = Math.max(this.worst, now - this.last - TICK_MS)
    this.last = now
  }, TICK_MS)
  private readonly sampler = setInterval(() => { this.latest = this.sample() }, SAMPLE_MS)

  constructor(private readonly onSample?: (sample: LoadSample) => void) {
    this.ticker.unref()
    this.sampler.unref()
  }

  /** A sample of the time since the previous one. */
  sample(): LoadSample {
    const now = performance.now()
    // A tick still pending counts too (the loop may be held up right now); it is then counted here only.
    const pending = now - this.last - TICK_MS
    if (pending > 0) this.last = now - TICK_MS
    const lagMs = Math.max(this.worst, pending, 0)
    this.worst = 0
    const used = this.memory.used?.() ?? process.memoryUsage().rss
    const sample = { lagMs, memory: used / this.memory.limit }
    this.onSample?.(sample)
    return sample
  }

  close(): void {
    clearInterval(this.ticker)
    clearInterval(this.sampler)
  }
}
