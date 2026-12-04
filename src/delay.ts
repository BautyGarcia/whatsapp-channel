import type { SendDelay } from './config.js'

/** Inclusive random integer delay. `random` returns a value in [0, 1). */
export function pickDelay(range: SendDelay, random: () => number = Math.random): number {
  const min = Math.floor(range.min)
  const max = Math.floor(range.max)
  if (max <= min) return min
  const unit = random()
  const clamped = unit < 0 ? 0 : unit >= 1 ? 0.999999 : unit
  return min + Math.floor(clamped * (max - min + 1))
}

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}