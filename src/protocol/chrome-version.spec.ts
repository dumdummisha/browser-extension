import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { chromeVersionProblem } from './chrome-version.js'

describe('[protocol] Chrome version', () => {
  it("should take only versions Chrome's manifest accepts", () => {
    // Act
    const problems = ['1', '0.1.0', '1.2.3.65535', '1.2.3.4.5', '01.2', '1.65536', '0.0.0', '1.0.0-beta', '1..2'].map(
      chromeVersionProblem
    )

    // Assert
    assert.deepEqual(problems, [
      null,
      null,
      null,
      '1.2.3.4.5 has more than 4 parts',
      '01.2 is not dot-separated integers from 0 to 65535 without leading zeros',
      '1.65536 is not dot-separated integers from 0 to 65535 without leading zeros',
      '0.0.0 is all zeros',
      '1.0.0-beta is not dot-separated integers from 0 to 65535 without leading zeros',
      '1..2 is not dot-separated integers from 0 to 65535 without leading zeros',
    ])
  })
})
