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

## Loading the extension from inside an app

The "Load unpacked" picker shows an app as a single item it does not open. A folder inside an app, as in the Misha app, is reached with Cmd+Shift+G and its path, which is the route the installer's message gives. Load the extension from that folder and not from a copy: a copy loads with the same id, because the id comes from the manifest's key, but it does not update when the folder does.

After an update that replaces the folder's files, click Reload on the extension's card on the extensions page: that loads the new files. A browser restart alone may not. In Chrome for Testing 158, headless, with small test extensions, a restart kept running the service worker the browser had stored, even when the folder's manifest had a new version. From 0.2.0 the service worker compares the version built into it with its folder's `manifest.json` each time it starts, and when they differ reloads the extension. Its reload record keeps the last folder version for which an automatic reload was attempted, so the same attempt is not repeated across starts; an attempt interrupted after the record was written needs the Reload button. A prototype of this check, which kept its record in `chrome.storage.local` instead of this build's IndexedDB, was observed in the same browser: the new worker's code ran 10 to 12 ms after the reload, whether the folder was replaced while the browser was closed or while it ran. Coming from 0.1.0, which has no such check, the first update needs the Reload button or a browser restart. The service worker's new file name makes the restart register it, observed with prototype builds within about a second when no extension page was open. A rebuild under the same version, such as a local build from this repository, always needs the Reload. Branded Chrome and Brave were not tested.

On the first start after the worker file is renamed, the new worker waits while an extension page is open. In the same browser, with prototype builds and an extension page open from the browser's start, the new worker stayed waiting and no message was answered until every extension page had closed and another one opened. The extension declares no page of its own (no popup, options page, side panel or web-accessible resource), so a normal installation has none open; anyone who adds an extension page brings this wait back for that start. On that start `runtime.onStartup` reached neither worker, so nothing the extension needs waits for it: the native port, the listeners, the relays' attachment and the pending queue's recovery all start when the worker's script runs.

## What a reload keeps

The extension reads Slack's socket from a script that has to run before Slack's own. A Slack tab that was open before you first loaded the extension therefore shows as signed in but not capturing until it reloads.

After that, reloading the extension needs no tab reload:

- An open Slack tab keeps capturing. The service worker gives the page a new relay, which takes a channel from the page's observer, along with any new message that came while no relay ran.
- Slack calls keep working. The observer keeps the query of the latest Web API call Slack's own client made in the page, and hands it to the new relay.

The extension, the native host and the client talk only when they speak the same protocol revision ([Protocol and library](protocol.md)). The [changelog](../CHANGELOG.md) lists the upgrades that need a one-time reload.
