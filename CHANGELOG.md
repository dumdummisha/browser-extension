# Changelog

Changes that matter to someone who runs or builds on Misha Browser. The format follows [Keep a Changelog](https://keepachangelog.com/).

## Unreleased

## 0.2.0 - 2026-12-01

### Changed

- **The extension's version changes with every update users must receive:** the version is now 0.2.0, and it changes whenever the built extension changes in a way users must receive, a new protocol revision included; a spec fails when `PROTOCOL_REVISION` changes without it. Chromium keeps an extension's service worker across a browser restart while the manifest's version is unchanged, so with an unchanged version an extension loaded from a folder that an update replaced would keep running the old service worker after a restart, until the Reload button on the browser's extensions page loads the new files.
- **Downloads are limited and stream in parts:** a private Slack file is limited to `FILE_DOWNLOAD_MAX_BYTES` decoded bytes; a larger body stops at the first read past the limit with the limit and the bytes received. The file comes as a stream acknowledged part by part when it asks for more, so a stream left unread after a full part (at the stream's default high-water mark) pauses the download, while a file that fits in one short part can finish unread; a cancel, a disconnect or the deadline stops the service worker's fetch. One deadline covers the whole download, its delivery included. A stream that errors after some parts has delivered a prefix, not a file. The extension no longer keeps downloaded files: `slackDownloadChunk` is gone. Every sent request that times out now sends a cancel; a timeout while the connection's handshake is still pending has sent no request and cancels nothing.

### Fixed

- **Private Slack files that a Slack page may not read:** the service worker now fetches a file's download itself, with the browser's cookies, instead of the Slack page. Slack answers some files without the CORS headers a page's cross-origin read needs, so their downloads failed as "Slack could not be reached for the file". The download still runs only while a Slack tab is signed in as the account, at the same pace, and takes the bytes only from `https://files.slack.com`. Reload the extension; open Slack tabs need no reload.
- **A download for an account with no Slack API session:** a download is again admitted only while a Slack tab is signed in as the account with the workspace's saved token and an address on the workspace's Slack host, as before the service worker fetched files. Without them it fails with the page's reason ("Slack's client keeps no API session for the workspace" or "Slack's client keeps no Slack API address for the workspace") and sends nothing.
- **What the transport check covers:** the check compares the page's Web API calls and uploads with the client's own, and no longer records the client's file downloads, which nothing of the transport's is compared with since the service worker fetches files itself. The security model, the protocol page and the store disclosures say so.

### Upgrading

- **To protocol revision 3:** update the app (with its native host and client) and the extension together, click Reload on the extension's card on the browser's extensions page, then restart the browser so a new native host starts. Until both speak 3, the bridge refuses every message on that leg, events and browser commands included, with the badge and the recovery text naming which side to update.
- **Across a protocol revision, or from a build before versioned hellos:** run `pnpm run install-host` again and reload the extension, which restarts its native host. The extension, the native host and the client talk only when they speak the same protocol revision.
- **From a build before commit `51b179f`, whose observer predates sequenced frames:** reload the extension, then reload each open Slack tab once. The tab's page still runs the old observer, which the new relay cannot read.
- **From a build whose observer does not keep the client's query:** reload each open Slack tab once. Until then the tab keeps capturing and downloads keep working, but its Slack calls fail with a message to reload it.
