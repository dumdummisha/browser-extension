# Review instructions

What the dashboard's test instructions take. The reviewer does not need the Misha app: the native host installs from this repository, and `pnpm run review` drives the extension through it as the app would. The reviewer uses a Slack workspace of their own, so the username and password fields stay empty and this repository holds no credential.

Submit only once `src/extension/manifest.json` carries the store item's public key ([`owner-checklist.md`](owner-checklist.md), "The id"). `pnpm run install-host` registers the host for the id of that key only, and a copy installed from the store has the store item's id.

## Additional instructions field

The field holds at most 500 characters. Paste the text below the rule:

---

Needs macOS with Chrome or Brave, Node.js 24 with pnpm, and any Slack workspace you can sign in to (free at slack.com/get-started). No Misha app needed. Clone github.com/dumdummisha/browser-extension, run pnpm install and pnpm run install-host, sign in to Slack in a tab, then run pnpm run review: it shows the signed-in account, reads your own DM, waits for a message you send yourself and replies to it. Full steps: docs/store/review-instructions.md in that repository.

---

## Full steps

Misha Browser is the browser end of the Misha app, which runs on the user's own Mac and answers the user's Slack. It has access to `app.slack.com` and `files.slack.com` only, and talks to the app only through a native messaging host on that Mac (`misha.browser_bridge`). It has no popup, no options page and no server of its own: installed alone, it does nothing visible.

**Without the native host**

1. Install Misha Browser from the listing. Its toolbar button is titled "Misha Browser" and does nothing when clicked.
2. The extension tries to connect to the native host when its service worker starts and again on a 30-second alarm, which Chrome may delay. Each attempt fails while no host is installed; the extension shows no badge and opens nothing. To watch it, open `chrome://extensions`, turn on Developer mode and click "service worker" under Misha Browser.
3. Sign in to Slack in a tab at https://app.slack.com and send yourself a message: open your own DM, your name marked "you" under Direct messages. The extension keeps each new message until the app acknowledges it. In the service worker's DevTools, open Application, then IndexedDB, `misha-pending-queue`, `pending-events`: the message is there with the account it came to, cut down to the fields the privacy fields list (ids, timestamps and the text).

**With the native host, in place of the Misha app**

You need Node.js 24 or later with pnpm (`corepack enable` provides the pnpm version `package.json` names) and git. Quit the Misha app first if it runs on this Mac: the review script takes the app's place on the host while it runs. It acknowledges only the message you send yourself for the walk; the extension keeps every other message for the app.

1. Clone and build this repository:

   ```sh
   git clone https://github.com/dumdummisha/browser-extension.git
   cd browser-extension
   pnpm install
   ```

2. Install the native host:

   ```sh
   pnpm run install-host
   ```

   It writes the host's launcher to `~/.misha/browser-bridge/native-host` and registers `misha.browser_bridge` with Chrome and Brave, wherever a profile of either exists, for this extension's id only. It ends with steps to load the extension unpacked: skip them, since the copy installed from the listing has the same id.

3. Keep the Slack tab signed in, and reload it if it was open before the extension was installed. Wait for the extension's next connection attempt (step 2 above), or turn Misha Browser off and on again in `chrome://extensions` to connect at once.
4. Run the review script and follow what it prints:

   ```sh
   pnpm run review
   ```

   It waits until the extension connects and reports a signed-in Slack tab, then:
   1. names the Slack account the tab is signed in as;
   2. calls `auth.test` through the tab and prints the user, workspace and address;
   3. opens your own DM with `conversations.open` and reads it with `conversations.history`;
   4. asks you to send yourself a message in Slack;
   5. prints the message as the extension forwarded it;
   6. replies to it in a thread with `chat.postMessage`, sent as you, and exits.

   With several Slack tabs signed in as different accounts, it lists them and takes the one you name: `pnpm run review slack:<team id>:<user id>`. Ctrl+C stops it at any point.

Every Slack call the script makes runs inside the signed-in Slack tab and goes only to Slack; the native host only passes messages between the extension and the script on the same Mac. The extension loads no remote code, and the host passes messages that name a method and carry data, never code. The listing's privacy fields describe every permission and what data each use handles.

To remove the host afterwards, delete `~/.misha/browser-bridge` and `NativeMessagingHosts/misha.browser_bridge.json` in `~/Library/Application Support/Google/Chrome` and `~/Library/Application Support/BraveSoftware/Brave-Browser`.
