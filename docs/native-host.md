# The native host

The native host is a small program the browser starts for the extension. It carries requests, cancels, replies, events and acks between the extension and processes on the same computer: on macOS through a socket only you can open, on Windows through a named pipe. The [README](../README.md#install-from-source) has the install steps; this page has the detail behind them.

## What the installer does

`pnpm run install-host` runs `node dist/host/install.js dist/extension`. The installer takes the unpacked extension's folder as its one argument. It registers the id of that folder's extension and prints the folder to load. The Misha app passes the folder it ships.

On both systems the installer writes a launcher and a native messaging manifest. The launcher runs the host with the runtime that ran the installer, named by its absolute path. From this repository that is the current Node binary, so run the installer again after a Node upgrade. The Misha app runs the installer with its own Electron executable as Node, and the launcher it writes sets `ELECTRON_RUN_AS_NODE=1` for it. The manifest registers the host as `misha.browser_bridge` and names exactly this extension's origin, so that only it can start the host.

When two browsers start their hosts at once, the hosts take the address over one at a time.

### On macOS

- The launcher is a shell script at `~/.misha/browser-bridge/native-host`.
- The manifest goes into the `NativeMessagingHosts` folder of Chrome, Brave or both, wherever a profile folder exists.

The installer also makes `~/.misha/browser-bridge` accessible only to you (mode 700). Once the browser has started the host, clients connect to `~/.misha/browser-bridge/bridge.sock`.

### On Windows

- The launcher is a batch file at `%USERPROFILE%\.misha\browser-bridge\native-host.bat`, which the browser runs through the command processor.
- The manifest is `misha.browser_bridge.json` in the same folder.
- The default value of the registry key `HKCU\Software\Google\Chrome\NativeMessagingHosts\misha.browser_bridge` names the manifest. This is the key Chrome reads for your account.

The installer writes the launcher first, then the manifest, then the registry value, so a browser never finds a value whose manifest is missing. It replaces whatever is at those three names. A file that already holds what the installer would write is left alone; the registry value is written at every run. The installer does not ask whether a browser is installed, so the value also serves one installed later.

Once the browser has started the host, clients connect to one named pipe per user: `\\.\pipe\misha-browser-` followed by the lowercase hex SHA-256 digest of the UTF-8 text `<home>\.misha\browser-bridge\bridge.sock`. The home is hashed as it is spelled, so a client reaches the host only when it is given the same spelling. `SOCKET_PATH` of `misha-browser/client` is this name for the current user. The [security model](security.md#the-pipe-on-windows) says who can connect to it.

## Troubleshooting install-host

On both systems the installer stops with an error when its folder argument is missing, is not a directory or holds no `manifest.json` with a `key`.

On macOS it also stops when:

- `~/.misha` or `~/.misha/browser-bridge` is a symlink
- either folder belongs to another user (root may own `~/.misha`)
- anyone else can write to `~/.misha`
- an ACL on either folder has an entry that allows access. `ls -le` lists the entries and `chmod -N` removes them; entries that deny are fine

On Windows it also stops when:

- the home it sees is not your account's own profile folder, for example in a shell that redirects `USERPROFILE`. The registry key belongs to the account while the files follow the home, so a run under another home would share the key and keep files of its own. The two folders are compared as they are spelled, and the error names both.
- the path of the launcher, of the runtime or of the host's script holds `%` or `!`. The command processor rewrites such a path, so it could come to name another file. The error names the path.
- the environment names no `SystemRoot`, under which `reg.exe` is found, or `reg.exe` cannot be started or ends with a failure, in which case the error gives its exit status.

A run that is refused for its home, for a path or for a missing `SystemRoot` changes nothing. When only the registry write fails, the two files are already written and the registry value is as an earlier run left it.

## Removing the host on Windows

`pnpm run uninstall-host` runs `node dist/host/uninstall.js dist/extension`. Run it on the runtime that ran the installer and give it the folder the installer was given: it removes a registration only when the launcher and the manifest are exactly the ones that installer writes. It then deletes the registry value, the manifest and the launcher, in that order, and leaves the registry key, the folder and everything else under `.misha`.

It prints one line and exits 0:

| Line                                                  | What happened                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `removed`                                             | The registry value, the manifest and the launcher are gone.                                                                     |
| `files removed; registry value absent or not deleted` | Both files are gone. `reg.exe` reported a failure, which it also does when the key has no default value.                        |
| `not this installation's: <file> is missing`          | Nothing was removed: the launcher or the manifest is not there.                                                                 |
| `not this installation's: <file> is different`        | Nothing was removed: the file holds something else, such as a launcher for another runtime or a manifest for another extension. |

It exits 1 with the reason on standard error when the installer's own checks refuse the run (the folder argument, the home, a path with `%` or `!`), when a file cannot be read or deleted, or when `reg.exe` cannot be started or ends with a status other than 0 and 1. In the last case both files stay.

Exit 0 reports what the run did to the registration. A host that is already running keeps running, and a launch the browser had already begun goes on.

On macOS `uninstall.js` refuses to run.

## Which extension folder to load

For Misha 0.2 or later, [install Misha Browser from the Chrome Web Store](https://chromewebstore.google.com/detail/misha-browser/nhedacaoeaehebjdjbppfhfcofmmijbn) in Chrome or Brave. You don't need to choose a folder. The app registers the native host using the key in its bundled manifest, which matches the store item's ID. The browser handles extension updates.

If you're developing the extension, load `dist/extension` from your build instead. It has the same ID as the store version, so check which copy your browser is running.

On macOS the "Load unpacked" picker shows an app as a single item it does not open. To load a folder inside an app, such as the package copy, press Cmd+Shift+G in the picker and paste its path, which is the route the installer's message gives.

After an update that replaces the folder's files, click Reload on the extension's card on the extensions page: that loads the new files at once. From 0.2.0 a browser restart loads them too, with no click: the service worker compares the version built into it with its folder's `manifest.json` when it starts, and when they differ reloads the extension. A browser left running can keep the old worker for as long as it runs. The check runs only when the worker starts. The extension relies on an open native port keeping the worker from stopping, as Chrome documents for extension service workers; that was not exercised here. With no native host connected, the 30-second reconnect alarm often kept the worker running as well, but the worker sometimes stopped at an alarm tick and the update then arrived by itself: after about 90 seconds in two of three runs, and not within 300 seconds in another. To load the update without waiting for the worker to stop, restart the browser or click Reload. If the startup check fails or an earlier attempt left the old code running, use Reload and inspect the extension's errors. The check is needed because a restart can start the worker the browser stored rather than the folder's: with small test extensions in Chrome for Testing 158, headless, it did so even when the folder's manifest had a new version. With this extension's builds in the same browser, a folder replaced while the browser was closed ran its new code about a third of a second after the next browser start, after one reload. The worker's reload record keeps the last folder version for which an automatic reload was attempted, so the same attempt is not repeated across starts. If an attempt leaves the old code running, each later start reports it in the extension's errors. Because the record is written before the reload, an attempt interrupted after the write is not retried either. Both need the Reload button. Coming from 0.1.0, which has no such check, the first update also needs the Reload button or a browser restart: the service worker's new file name makes the restart register it, which took about a third of a second in the same runs. A rebuild under the same version, such as a local build from this repository, always needs the Reload. No native host was connected in these runs, and branded Chrome and Brave were not tested.

On the first start after the worker file is renamed, the new worker waits while an extension page is open. In the same browser, with small test extensions and an extension page open from the browser's start, the new worker stayed waiting and no message was answered until every extension page had closed and another one opened. The extension declares no page of its own (no popup, options page, side panel or web-accessible resource), so a normal installation has none open; anyone who adds an extension page brings this wait back for that start. On that start `runtime.onStartup` reached neither of the test extensions' workers, so nothing this extension needs waits for it: the native port, the listeners, the relays' attachment and the pending queue's recovery all start when the worker's script runs.

## What a reload keeps

The extension reads Slack's socket from a script that has to run before Slack's own. A Slack tab that was open before you first loaded the extension therefore shows as signed in but not capturing until it reloads.

After that, reloading the extension needs no tab reload:

- An open Slack tab keeps capturing. The service worker gives the page a new relay, which takes a channel from the page's observer, along with any new message that came while no relay ran.
- Slack calls keep working. The observer keeps the query of the latest Web API call Slack's own client made in the page, and hands it to the new relay.

The extension, the native host and the client talk only when they speak the same protocol revision ([Protocol and library](protocol.md)). The [changelog](../CHANGELOG.md) lists the upgrades that need a one-time reload.
