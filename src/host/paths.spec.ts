import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { socketPathIn } from './paths.js'

const isWindows = process.platform === 'win32'

// Every client that reaches the relay computes the same address from the same home, so this example is pinned here and
// in each client that keeps its own copy of the rule.
describe('[host] Paths - relay address', () => {
  it('should be the socket in the bridge folder under the home', { skip: isWindows && 'Windows names a pipe' }, () => {
    // Act
    const address = socketPathIn('/Users/made-up')

    // Assert
    assert.equal(address, '/Users/made-up/.misha/browser-bridge/bridge.sock')
  })

  it(
    'should be the pipe named after the SHA-256 of the UTF-8 socket path under the home',
    { skip: !isWindows && 'macOS names a socket path' },
    () => {
      // Act - a home with a space and a letter UTF-8 writes in two bytes
      const address = socketPathIn('C:\\Users\\Zo\u00eb Made-up')

      // Assert - the digest of C:\Users\Zoë Made-up\.misha\browser-bridge\bridge.sock, taken outside this code
      assert.equal(
        address,
        '\\\\.\\pipe\\misha-browser-f7b71fa742eca052741ed84f8f7c09f268c7e7373956c534bfc384780f07a6a0'
      )
    }
  )
})
