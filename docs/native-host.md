# The native host

The native host is a small program the browser starts for the extension. It carries requests, cancels, replies, events and acks between the extension and processes on the same Mac, through a socket only you can open. The [README](../README.md#install-from-source) has the install steps; this page has the detail behind them.

## What the installer does

`pnpm run install-host` runs `node dist/host/install.js dist/extension`. The installer takes the unpacked extension's folder as its one argument. It registers the id of that folder's extension and prints the folder to load. The Misha app passes the folder it ships.

The installer writes two things:

- A launcher at `~/.misha/browser-bridge/native-host`. The launcher runs the host with the runtime that ran the installer, named by its absolute path. From this repository that is the current Node binary, so run the installer again after a Node upgrade. The Misha app runs the installer with its own Electron executable as Node, and the launcher it writes sets `ELECTRON_RUN_AS_NODE=1` for it.
- A native messaging manifest that registers the host as `misha.browser_bridge` with Chrome, Brave or both, wherever a profile folder exists. It names exactly this extension's origin, so that only it can start the host.

It also makes `~/.misha/browser-bridge` accessible only to you (mode 700). Once the browser has started the host, clients connect to `~/.misha/browser-bridge/bridge.sock`. When two browsers start their hosts at once, the hosts take the socket over one at a time.

## Troubleshooting install-host

The installer stops with an error when:

- its folder argument is missing, is not a directory or holds no `manifest.json` with a `key`
- `~/.misha` or `~/.misha/browser-bridge` is a symlink
- either folder belongs to another user (root may own `~/.misha`)
- anyone else can write to `~/.misha`
- an ACL on either folder has an entry that allows access. `ls -le` lists the entries and `chmod -N` removes them; entries that deny are fine

## Which extension folder to load

The Misha app's first run has the user download the extension and load the unzipped folder unpacked; that downloaded folder is the one the browser runs, and it changes only when the user downloads and loads a newer build. The app also carries this package inside its bundle, but uses that copy only to register the native host: the installer reads the extension's key from it. Any folder loads with the same id, because the id comes from the manifest's key, so a browser can run an older folder than the app's copy without either noticing.

The "Load unpacked" picker shows an app as a single item it does not open. To load a folder inside an app, such as the package copy, press Cmd+Shift+G in the picker and paste its path, which is the route the installer's message gives.

After an update that replaces the folder's files, click Reload on the extension's card on the extensions page: that loads the new files at once. From 0.2.0 a browser restart loads them too, with no click: the service worker compares the version built into it with its folder's `manifest.json` when it starts, and when they differ reloads the extension. A browser left running can keep the old worker for as long as it runs. The check runs only when the worker starts. The extension relies on an open native port keeping the worker from stopping, as Chrome documents for extension service workers; that was not exercised here. With no native host connected, the 30-second reconnect alarm often kept the worker running as well, but the worker sometimes stopped at an alarm tick and the update then arrived by itself: after about 90 seconds in two of three runs, and not within 300 seconds in another. To load the update without waiting for the worker to stop, restart the browser or click Reload. If the startup check fails or an earlier attempt left the old code running, use Reload and inspect the extension's errors. The check is needed because a restart can start the worker the browser stored rather than the folder's: with small test extensions in Chrome for Testing 158, headless, it did so even when the folder's manifest had a new version. With this extension's builds in the same browser, a folder replaced while the browser was closed ran its new code about a third of a second after the next browser start, after one reload. The worker's reload record keeps the last folder version for which an automatic reload was attempted, so the same attempt is not repeated across starts. If an attempt leaves the old code running, each later start reports it in the extension's errors. Because the record is written before the reload, an attempt interrupted after the write is not retried either. Both need the Reload button. Coming from 0.1.0, which has no such check, the first update also needs the Reload button or a browser restart: the service worker's new file name makes the restart register it, which took about a third of a second in the same runs. A rebuild under the same version, such as a local build from this repository, always needs the Reload. No native host was connected in these runs, and branded Chrome and Brave were not tested.

On the first start after the worker file is renamed, the new worker waits while an extension page is open. In the same browser, with small test extensions and an extension page open from the browser's start, the new worker stayed waiting and no message was answered until every extension page had closed and another one opened. The extension declares no page of its own (no popup, options page, side panel or web-accessible resource), so a normal installation has none open; anyone who adds an extension page brings this wait back for that start. On that start `runtime.onStartup` reached neither of the test extensions' workers, so nothing this extension needs waits for it: the native port, the listeners, the relays' attachment and the pending queue's recovery all start when the worker's script runs.

## What a reload keeps

The extension reads Slack's socket from a script that has to run before Slack's own. A Slack tab that was open before you first loaded the extension therefore shows as signed in but not capturing until it reloads.

After that, reloading the extension needs no tab reload:

- An open Slack tab keeps capturing. The service worker gives the page a new relay, which takes a channel from the page's observer, along with any new message that came while no relay ran.
- Slack calls keep working. The observer keeps the query of the latest Web API call Slack's own client made in the page, and hands it to the new relay.

The extension, the native host and the client talk only when they speak the same protocol revision ([Protocol and library](protocol.md)). The [changelog](../CHANGELOG.md) lists the upgrades that need a one-time reload.
