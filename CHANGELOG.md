# Changelog

Changes that matter to someone who runs or builds on Misha Browser. The format follows [Keep a Changelog](https://keepachangelog.com/).

## Unreleased

### Fixed

- **Private Slack files that a Slack page may not read:** the service worker now fetches a file's download itself, with the browser's cookies, instead of the Slack page. Slack answers some files without the CORS headers a page's cross-origin read needs, so their downloads failed as "Slack could not be reached for the file". The download still runs only while a Slack tab is signed in as the account, at the same pace, and takes the bytes only from `https://files.slack.com`. Reload the extension; open Slack tabs need no reload.
- **A download for an account with no Slack API session:** a download is again admitted only while a Slack tab is signed in as the account with the workspace's saved token and an address on the workspace's Slack host, as before the service worker fetched files. Without them it fails with the page's reason ("Slack's client keeps no API session for the workspace" or "Slack's client keeps no Slack API address for the workspace") and sends nothing.
- **What the transport check covers:** the check compares the page's Web API calls and uploads with the client's own, and no longer records the client's file downloads, which nothing of the transport's is compared with since the service worker fetches files itself. The security model, the protocol page and the store disclosures say so.

### Upgrading

- **Across a protocol revision, or from a build before versioned hellos:** run `pnpm run install-host` again and reload the extension, which restarts its native host. The extension, the native host and the client talk only when they speak the same protocol revision.
- **From a build before commit `51b179f`, whose observer predates sequenced frames:** reload the extension, then reload each open Slack tab once. The tab's page still runs the old observer, which the new relay cannot read.
- **From a build whose observer does not keep the client's query:** reload each open Slack tab once. Until then the tab keeps capturing and downloads keep working, but its Slack calls fail with a message to reload it.
