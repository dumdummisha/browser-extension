# Store description

The text for the listing's description field, from the line below the rule. The listing's screenshot is [`screenshot-1-home.png`](screenshot-1-home.png).

---

Misha Browser has one purpose: to connect the Misha app on your own Mac to the Slack you are signed in to in your browser.

It works through a small program on your Mac, its native host, which the browser starts and which passes messages between the extension and the Misha app on the same Mac. The extension has no server of its own. The Misha app, a Mac companion, carries Slack through it: the extension reads new messages in your signed-in Slack tab and makes a fixed list of Slack calls there for the app. This transport runs on its own while the app is connected, not only when you ask for something.

The extension has access to Slack's web app and Slack's file host only. It reads no other site and no other tab, and monitors no requests across the browser: in Slack's own pages it watches Slack's real-time connection for new messages and reads the addresses of Slack's own requests, keeping only a few session fields.

What the extension reads goes to the Misha app on your Mac, and from there to the AI agent the app runs for you, usually through the model provider that agent uses. Treat what the app can read in your Slack as you would anything else you give that agent.

Setup: Misha Browser runs in Chrome or Brave on macOS. The Misha app installs the native host by itself each time it starts; without the app, install it from the source repository. Then open the browser with the extension enabled. Reload any Slack tab that was open before.

- Source code: https://github.com/dumdummisha/browser-extension
- Getting started: https://docs.dumdummisha.ai/start/get-started
- Permissions, and what each one allows: https://docs.dumdummisha.ai/reference/permissions
- Privacy policy: https://docs.dumdummisha.ai/privacy
