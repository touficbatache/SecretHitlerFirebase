import * as assert from "node:assert/strict"
import { test } from "node:test"

import { randomGameCode } from "../../src/game-creation"
import { secureRandom } from "../../src/utils"

test("secureRandom covers [0, 1) evenly, like Math.random", () => {
  const buckets: number[] = Array(10).fill(0)
  for (let i: number = 0; i < 100_000; i++) {
    const value: number = secureRandom()
    assert.ok(value >= 0 && value < 1, `${value}`)
    buckets[Math.floor(value * 10)]++
  }
  // About 10,000 each. 600 away is over 6 standard deviations: it doesn't happen by chance
  for (const count of buckets) assert.ok(Math.abs(count - 10_000) < 600, buckets.join(" "))
})

test("a game code is 6 digits from 1 to 9, and uses them all", () => {
  const seen: Set<string> = new Set()
  for (let i: number = 0; i < 1000; i++) {
    const code: string = randomGameCode()
    assert.match(code, /^[1-9]{6}$/)
    for (const digit of code) seen.add(digit)
  }
  assert.equal(seen.size, 9)
})
