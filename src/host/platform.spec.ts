import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { socketPathIn } from './platform.js'
import { MACOS_ONLY, WINDOWS_ONLY } from './testing.js'

describe('[host] Platform - bridge address', () => {
  it("should be the socket in the folder of the host's files under the home", { skip: MACOS_ONLY }, () => {
    // Act
    const address = socketPathIn('/Users/made-up')

    // Assert
    assert.equal(address, '/Users/made-up/.misha/browser-bridge/bridge.sock')
  })

  it(
    'should be the named pipe named after the SHA-256 of the UTF-8 socket path under the home',
    { skip: WINDOWS_ONLY },
    () => {
      // Act - a home with a space and a letter UTF-8 writes in two bytes
      const address = socketPathIn('C:\\Users\\Zo\u00eb Made-up')

      // Assert - the digest of C:\Users\Zoë Made-up\.misha\browser-bridge\bridge.sock, taken outside this code; a
      // client that computes its address by the same rule must name this very pipe
      assert.equal(
        address,
        '\\\\.\\pipe\\misha-browser-f7b71fa742eca052741ed84f8f7c09f268c7e7373956c534bfc384780f07a6a0'
      )
    }
  )

  it('should hash the home as it is spelled, so another letter case is another pipe', { skip: WINDOWS_ONLY }, () => {
    // Act
    const addresses = [socketPathIn('C:\\Users\\made-up'), socketPathIn('C:\\Users\\Made-Up')]

    // Assert
    assert.notEqual(addresses[0], addresses[1])
  })
})
