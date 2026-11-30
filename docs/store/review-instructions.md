# Review instructions

The text for the dashboard's test instructions, from the line below the rule. This repository holds no credential, and a reviewer gets a valid invite like anyone else.

Submit only once the Misha app the reviewer downloads ships the extension build that carries the store item's public key ([`owner-checklist.md`](owner-checklist.md), "The id"). Until then part B cannot connect: a copy installed from the store has the store item's id, while the app's helper registers only the id of the extension build the app ships.

The owner fills these in at submission:

- The link to the reviewer's build of the Misha app (part B, step 1).
- The reviewer's invite (part B, step 2).
- The Slack test workspace and the account to sign in with (parts A and B).
- How the reviewer signs in to Claude Code or OpenCode on the test Mac (part B, step 3): an account provided for the review, since a reviewer cannot be assumed to have a paid model account.

---

Misha Browser is the browser end of the Misha app and of AI agents that run on the user's own Mac. It talks to them only through a native messaging host the user installs on that Mac (`misha.browser_bridge`). It has no popup, no options page and no server of its own.

**A. With Chrome alone**

1. Install Misha Browser from this listing. Its toolbar button is titled "Misha Browser" and does nothing when clicked, since the extension has no popup.
2. Without the native host, the extension tries to connect when its service worker starts and again on a 30-second alarm schedule, which Chrome may delay. Each attempt fails; the extension shows no badge and opens nothing. To watch it, open `chrome://extensions`, turn on Developer mode and click "service worker" under Misha Browser. The service worker sends no network request of its own: the Slack calls it makes for the Misha app run inside the Slack page, and only when the app asks for one.
3. In a tab at https://app.slack.com, sign in to [Slack test workspace] as [test account] and post a message in your own DM (the conversation with yourself). The extension takes new messages from the Slack page and keeps each one until the Misha app confirms it saved it. In the service worker's DevTools, open Application, then IndexedDB, `misha-pending-queue`, `pending-events`: the message is there with the account it came to, cut down to the fields the privacy fields list (ids, timestamps and the text). Without the app it stays there.

The rest needs the Misha app.

**B. With the Misha app on a Mac**

1. On a Mac running a recent macOS, with Chrome and Misha Browser from part A, download the signed Misha app from [link to the reviewer's build] and open it.
2. Activate it with the invite [reviewer invite], following the app's first screens. The app then shows **Get started**.
3. **Give me consciousness**: the app needs Claude Code or OpenCode on the Mac, signed in ([how the reviewer signs in]). It also needs git, which **Extensions** lists under "What I can't run without" with the rest.
4. **Let me hear Slack**: while the app finds the helper missing, this step (and the Browser extension card on **Extensions**) offers **Install the helper**; click it. The app runs the installer, which writes the native host's launcher and registers it with Chrome for this extension's id only. Its answer offers **Show the extension** to load the extension unpacked from the app's folder; skip that, since Misha Browser is already installed from this listing.
5. Wait for the extension to connect. It retries on a 30-second alarm schedule, which Chrome may delay, so allow longer than that. Once it is connected, the **Browser extension** card on **Extensions** shows **Running**: "Running in your browser. It reads Slack for me and posts what I write."
6. With the Slack tab from part A still signed in, **Let me hear Slack** offers the test workspace; click it. The app creates its settings for that account, which finishes the required steps. **Show me your code** is optional; skip it.
7. Browser use: the app's window has no place to ask an agent, and its Slack clone gets no browser tools. In the app, open **Extensions**, click **Open the catalogue** and add **Browser control**. Then start a Claude Code or OpenCode session on the same Mac and ask it to read an ordinary page, for example "Open https://example.com and tell me its heading." The agent opens the page and answers with its heading.
8. Slack use: say hi in your own DM in Slack. The app answers there as the test account, with Misha's emoji in front. While "Require my approval" is on, the answer first waits on the app's **Home** under "Waiting for your OK"; approve it there and it arrives in Slack.

The extension loads no remote code. The native host passes messages that name a method and carry data, never code. The listing's privacy fields describe every permission and what data each use handles.
