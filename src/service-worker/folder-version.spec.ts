import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { folderVersionDecision } from './folder-version.js'

const COMPILED = '0.2.0'

describe('[service-worker] Folder version - decision', () => {
  it('should go on when the folder holds the version the worker was built with', () => {
    // Act
    const decisions = [null, '0.3.0'].map((reloadedFor) =>
      folderVersionDecision(COMPILED, { kind: 'read', version: COMPILED }, reloadedFor)
    )

    // Assert
    assert.deepEqual(decisions, [{ kind: 'current' }, { kind: 'current' }])
  })

  it('should reload and remember the folder version when the folder holds another version', () => {
    // Act
    const decisions = [null, '0.1.0'].map((reloadedFor) =>
      folderVersionDecision(COMPILED, { kind: 'read', version: '0.3.0' }, reloadedFor)
    )

    // Assert
    assert.deepEqual(decisions, [
      { kind: 'reload', remember: '0.3.0' },
      { kind: 'reload', remember: '0.3.0' },
    ])
  })

  it('should not reload again for a folder version it reloaded for once', () => {
    // Act
    const decision = folderVersionDecision(COMPILED, { kind: 'read', version: '0.3.0' }, '0.3.0')

    // Assert
    assert.deepEqual(decision, { kind: 'reloaded-before', folderVersion: '0.3.0' })
  })

  it('should change nothing when the folder manifest could not be read', () => {
    // Act
    const decision = folderVersionDecision(COMPILED, { kind: 'failed', reason: 'Unexpected end of JSON input' }, null)

    // Assert
    assert.deepEqual(decision, { kind: 'unreadable', reason: 'Unexpected end of JSON input' })
  })
})
