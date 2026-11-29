import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { missingGrantsError } from './input-control.js'

const GRANT_PLACES =
  'Grant both in System Settings > Privacy & Security, under Accessibility and under Screen & System Audio ' +
  'Recording, adding it with + if it is not listed.'

describe('[desktop] Input control - missing macOS grants', () => {
  it('should name the app bundle the tool server runs in, by its bundle name', () => {
    // Arrange
    const execPath = '/Applications/Shop Tools.app/Contents/MacOS/Shop Tools'

    // Act
    const error = missingGrantsError(execPath, new Error('Accessibility permission not granted'))

    // Assert
    assert.equal(error.code, 'FORBIDDEN')
    assert.equal(
      error.message,
      'Could not start input control. Mouse and keyboard control need two macOS permissions for Shop Tools, the ' +
        'app running this tool server: Accessibility and Screen Recording. macOS may not ask for them on its own. ' +
        `${GRANT_PLACES} A tool server that is already running may not see the grants until it starts again. ` +
        '(Accessibility permission not granted)'
    )
  })

  it('should name the app the executable belongs to when app bundles are nested', () => {
    // Arrange
    const execPath = '/Applications/Shop Tools.app/Contents/Frameworks/Shop Helper.app/Contents/MacOS/Shop Helper'

    // Act
    const error = missingGrantsError(execPath, new Error('denied'))

    // Assert
    assert.ok(error.message.includes(' for Shop Helper, the app running this tool server: '), error.message)
  })

  it('should name the executable when the tool server does not run inside an app bundle', () => {
    // Arrange
    const execPath = '/opt/node/25.1.0/bin/node'

    // Act
    const error = missingGrantsError(execPath, new Error('Screen Recording permission not granted'))

    // Assert
    assert.equal(error.code, 'FORBIDDEN')
    assert.equal(
      error.message,
      'Could not start input control. Mouse and keyboard control need two macOS permissions for ' +
        '/opt/node/25.1.0/bin/node, the executable running this tool server: Accessibility and Screen Recording. ' +
        `macOS may not ask for them on its own. ${GRANT_PLACES} A tool server that is already running may not see ` +
        'the grants until it starts again. (Screen Recording permission not granted)'
    )
  })

  it('should not take a folder named like an app for an app bundle', () => {
    // Arrange - the executable sits beside the bundle's executable folder, not in it
    const execPath = '/opt/Shop Tools.app/Contents/Resources/node'

    // Act
    const error = missingGrantsError(execPath, new Error('denied'))

    // Assert
    assert.ok(error.message.includes(` for ${execPath}, the executable running this tool server: `), error.message)
  })
})
