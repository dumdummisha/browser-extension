import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { armDeadline, TIMER_MAX_DELAY_MS } from './deadline-timer.js'

const NOW = 1_794_900_000_000

describe('[protocol] Deadline timer', () => {
  it('should wake within the longest timer delay and run only at a deadline beyond it', (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
    const runs: number[] = []
    armDeadline(NOW + TIMER_MAX_DELAY_MS + 1000, () => runs.push(Date.now()))

    // Act
    context.mock.timers.tick(TIMER_MAX_DELAY_MS)
    const atFirstWake = [...runs]
    context.mock.timers.tick(999)
    const beforeDeadline = [...runs]
    context.mock.timers.tick(1)

    // Assert
    assert.deepEqual([atFirstWake, beforeDeadline, runs], [[], [], [NOW + TIMER_MAX_DELAY_MS + 1000]])
  })

  it('should run once, after the current turn, for a deadline already passed', (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
    let runs = 0

    // Act
    armDeadline(NOW - 1, () => {
      runs += 1
    })

    const atOnce = runs
    context.mock.timers.tick(TIMER_MAX_DELAY_MS)

    // Assert
    assert.deepEqual([atOnce, runs], [0, 1])
  })

  it('should never run once cleared, whether before its first wake or after one', (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
    let runs = 0
    const clearEarly = armDeadline(NOW + 1000, () => {
      runs += 1
    })

    const clearLater = armDeadline(NOW + TIMER_MAX_DELAY_MS + 1000, () => {
      runs += 1
    })

    // Act
    clearEarly()
    context.mock.timers.tick(TIMER_MAX_DELAY_MS)
    clearLater()
    context.mock.timers.tick(TIMER_MAX_DELAY_MS)

    // Assert
    assert.equal(runs, 0)
  })
})
