# Misha Browser

<img src="https://docs.dumdummisha.ai/logo.svg" alt="The Dumdum Misha mascot" width="72" height="72">

**Connect the Misha app to your signed-in Slack.**

The Misha Browser extension and its native host, a small program on your computer, carry Slack to the Misha app: new messages in your signed-in Slack tab go to the app, and the app's Slack calls run in that tab, as you. The package is named `misha-browser`.

- **Setting up Misha 0.2 or later?** [Add Misha Browser from the Chrome Web Store](https://chromewebstore.google.com/detail/misha-browser/nhedacaoeaehebjdjbppfhfcofmmijbn) in Chrome or Brave on your Mac, then reload any open Slack tabs. The extension is unlisted, so use this link instead of searching. [Get started](https://docs.dumdummisha.ai/start/get-started#browser) covers setup. Misha installs the native host for you.
- **Building on the client library?** See [Library API](#library-api).

If you installed the extension manually for Misha 0.2, remove the unpacked copy before installing the store version.

## How it fits together

```text
signed-in Slack tab  scripts the extension runs in the tab
  |
service worker       the extension's background process
  |                  native messaging
native host          on your computer, with its relay
  |                  macOS: ~/.misha/browser-bridge/bridge.sock, a socket only you can open
  |                  Windows: one named pipe per user
Misha app            Slack messages in, replies out
```

[How Misha works](https://docs.dumdummisha.ai/understand/how-it-works#without-a-slack-app) explains how the Misha app uses this path for Slack.

## Security at a glance

- The extension has access to two hosts only, `app.slack.com` and `files.slack.com`, and reads no other tab. It monitors no requests across the browser: in Slack's own pages it watches Slack's socket for new messages and reads the addresses of Slack's own Web API calls, keeping only listed session fields.
- In your signed-in Slack tab it makes the Slack Web API calls the Misha app asks for, from a fixed list, with your session, as you.
- Any program running as you on the computer can connect to the native host and make those Slack calls through it. On macOS only you can open its socket. On Windows its named pipe has Windows' default protection and nothing checks who connects, so other accounts on the same computer are not defended against.

The [security model](docs/security.md) states each of these in full, with the threat model. [Browser permissions](https://docs.dumdummisha.ai/reference/permissions) explains each permission and its limits, and the [privacy policy](https://docs.dumdummisha.ai/privacy) covers where the data goes.

## Install from source

The native host runs on macOS, with Chrome or Brave, and on Windows, with Chrome.

1. Build. The unpacked extension lands in `dist/extension`.

   ```sh
   pnpm install && pnpm run build
   ```

2. Install the native host. This registers it so that only this extension can start it. Run it again after a Node upgrade.

   ```sh
   pnpm run install-host
   ```

3. Open `brave://extensions` or `chrome://extensions`, turn on Developer mode, click "Load unpacked" and pick `dist/extension`. Its id is `nhedacaoeaehebjdjbppfhfcofmmijbn`, fixed by the public key in the manifest. After a rebuild, reload it there.
4. Reload any Slack tab that was already open when you first loaded the extension. Such a tab shows as signed in but not capturing until it reloads.

Once the browser has started the host, clients connect to `~/.misha/browser-bridge/bridge.sock` on macOS and to the user's named pipe on Windows; `SOCKET_PATH` of `misha-browser/client` is that address on either.

[The native host](docs/native-host.md) covers what the installer writes on each system, the errors it stops with, removing the host on Windows and what a reload keeps. Upgrading an existing install? See the [changelog](CHANGELOG.md).

## Library API

The Misha app builds on these entry points of the `misha-browser` package:

| Import                           | What it gives you                                                         |
| -------------------------------- | ------------------------------------------------------------------------- |
| `misha-browser/protocol`         | The wire protocol's messages and types                                    |
| `misha-browser/protocol/framing` | The framing helpers, for Node processes                                   |
| `misha-browser/client`           | A Node client for the native host, and the address it listens at          |
| `misha-browser/native-host`      | The launcher text and native messaging manifest the host installer writes |

[Protocol and library](docs/protocol.md) describes the handshake, what the protocol carries and each entry point.

## What the repository holds

| Part          | Folder                                  | Purpose                                                                        |
| ------------- | --------------------------------------- | ------------------------------------------------------------------------------ |
| Wire protocol | `src/protocol/`                         | How the extension, the native host and its clients talk to each other          |
| Extension     | `src/extension/`, `src/service-worker/` | The Manifest V3 extension: the Slack transport                                 |
| Native host   | `src/host/`                             | Carries traffic between the extension and processes on the same computer       |
| Client        | `src/client/`                           | A Node client for the host                                                     |
| Store packet  | `docs/store/`                           | What the Chrome Web Store listing will need                                    |
| Store review  | `src/review/`                           | `pnpm run review`: drives the extension through the host without the Misha app |

## Development

Node 24 and pnpm 11:

```sh
pnpm install
pnpm run typecheck && pnpm run lint && pnpm run format:check && pnpm test
```

[The store packet](docs/store/README.md) covers `pnpm run store-archive` and `pnpm run render-icons`, and [the review instructions](docs/store/review-instructions.md) `pnpm run review`.

## Related repositories

- [dumdummisha/docs](https://github.com/dumdummisha/docs): the documentation site at [docs.dumdummisha.ai](https://docs.dumdummisha.ai), including the Misha app's setup, privacy policy and architecture.
- [dumdummisha/desktop-downloads](https://github.com/dumdummisha/desktop-downloads): signed Misha desktop builds and updates.

## Licence

[Apache License 2.0](LICENSE).
