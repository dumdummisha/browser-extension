# Owner checklist

What only the publisher can do in the [Chrome Web Store developer dashboard](https://chrome.google.com/webstore/devconsole), in order. Everything the steps paste or upload is in this folder.

1. Sign in to the dashboard with the Google account that will own the item, or create the developer account there ([Register your developer account](https://developer.chrome.com/docs/webstore/register)). An account's email cannot be changed after it is created.
2. Agree to the developer agreement and pay the one-time registration fee, if this account has not paid it yet.
3. Turn on 2-Step Verification for that Google account: the store requires it before an extension is published or updated ([2-Step Verification policy](https://developer.chrome.com/docs/webstore/program-policies/two-step-verification)).
4. On the account page, set the contact email to `michal@dumdummisha.ai` and verify it from the message the dashboard sends.
5. Declare trader or non-trader status (see below). Google shows a trader's verified details to store users, so enter only details you are willing to publish.
6. Build the archive (`pnpm run store-archive`, see [README.md](README.md#the-archive)) and upload `dist/store-archive/misha-browser-<version>.zip` as a new item. This makes a draft; do not submit it.
7. On the item's Package tab, click View public key and copy the text between `-----BEGIN PUBLIC KEY-----` and `-----END PUBLIC KEY-----`, with its line breaks removed, and the item ID beside it.
8. Hand the public key and the item ID over. The key goes into the source manifest, the extension is rebuilt, and the id of the unpacked build is checked against the item ID (see "The id" below).
9. Wait for a Misha app build that ships that extension build. Its helper registers the store item's id, so the reviewer must get that build.
10. If the extension's code changed after the archive in step 6 was built (the private-download fix is landing on `main` now, for one), build the archive again from the commit that app build ships and upload it to the same item, so the package under review is the extension the app ships. A change to `key` alone needs no new upload, since the archive leaves `key` out.
11. Fill the Store listing tab from [README.md](README.md#listing-fields) and the description from [`listing.md`](listing.md).
12. Fill the Privacy tab from [`../store-permissions.md`](../store-permissions.md), section by section as [README.md](README.md#privacy-fields) maps them. The dashboard's length limit for a permission justification is not known here: check that each section fits when you paste it.
13. Enter the privacy policy URL `https://docs.dumdummisha.ai/privacy`, and check that it loads: it goes live with the desktop release.
14. Upload [`screenshot-1-extensions.png`](screenshot-1-extensions.png) alone; one screenshot meets the store's minimum. [`screenshot-2-slack-thread.png`](screenshot-2-slack-thread.png) is an illustration, not the actual Slack screen the store asks screenshots to show, so it stays in this folder until a capture of the real Slack experience replaces it.
15. Paste the text of [`review-instructions.md`](review-instructions.md) from below its rule into the test instructions, with the items it lists for you filled in.
16. On the Distribution tab, choose Unlisted and the regions to list in.
17. When you approve the submission, click Submit for review, and in the confirmation dialog untick the box that publishes the item as soon as the review passes. The item then waits for you after review ([Publish in the Chrome Web Store](https://developer.chrome.com/docs/webstore/publish)). If it went in with the box ticked, choose Defer publish from the item's menu.
18. Once the review has passed and you decide to publish, publish the item by hand in the dashboard. The same page gives 30 days from the end of the review; after that the submission goes back to a draft and needs another review.
19. Add the listing's address to the docs (Getting started and the permissions page).

## Trader or non-trader

Google's [trader disclosure page](https://developer.chrome.com/docs/webstore/program-policies/trader-disclosure) takes the European Commission's definitions: a trader acts for purposes of their trade, business, craft or profession on the store, and a non-trader acts outside them, in which case consumers are told that consumer-protection rights do not apply to contracts with that developer. A trader's information, such as the legal name and contact details, is verified by Google and shown to store users; declaring the status accurately is the developer's own responsibility.

## The id

Chrome lets an extension start a native messaging host only when the host's registration names that extension's origin in `allowed_origins`. Misha's host installer names exactly one: it reads the `key` from the `manifest.json` of the extension folder it is given and derives the id from it as Chrome does (`src/host/install.ts`, `extensionId` and `nativeHostManifest` in `src/host/launcher.ts`, `src/host/extension-id.ts`). The Misha app runs the installer with the extension folder it ships, this package's `dist/extension`.

A copy installed from the store has the store item's id. Today's manifest carries a development key whose id is `lkibgdfhoikfdbkhdlnoiajfelcmohjj`, so the helper the app registers would refuse the store copy. The shipped manifest must carry the store item's public key before submission, or the reviewer's app cannot connect.

The change, once step 7 has the key:

- Set `key` in `src/extension/manifest.json` to the single-line public key, as Chrome's [manifest key page](https://developer.chrome.com/docs/extensions/reference/manifest/key) describes. It is the item's public key, not a secret, and no `.pem` file is involved.
- Replace the old id with the item ID where it is pinned: `src/host/install.spec.ts` (`PACKAGE_EXTENSION_ID`), `src/host/launcher.spec.ts` (`CURRENT_EXTENSION_ID`), the repository's `README.md` and this folder's `README.md`; in the Misha app, the spec of its Show the extension answer.
- Rebuild with `pnpm run build`, which writes the key into `dist/extension/manifest.json`, and run `pnpm test`. The store archive leaves `key` out either way, so the key change alone leaves the uploaded draft valid; other code changes since the upload need a new one (step 10).
- Check the id: load `dist/extension` unpacked in `chrome://extensions`; its id must equal the item ID.
- Point the desktop app's `misha-browser` dependency at that commit (`pnpm add github:dumdummisha/browser-extension#<commit>`) and build the app the reviewer gets.

An existing install that loaded the extension unpacked from the app's folder does not follow on its own:

- The helper registration in each browser's `NativeMessagingHosts` folder keeps naming the old id until the installer runs again. The app runs it only when the user clicks Install the helper, and offers that button only while its detection reports the helper missing: no browser has a registration file, or the launcher is gone. A registration that names the old id, with the launcher still in place, counts as installed. After the update the Browser extension card shows Not running, and the window offers no way to rewrite the registration. The Misha app's tracker has this gap filed (registration checked against the shipped id, and Install the helper offered again); the fix needs to ship in the same app release as the new key, or every existing tester is stuck there.
- A user who loaded a copy of the folder keeps the copy's old key and version, and the app does not say so; that gap is filed in the app's tracker too.
- The unpacked entry itself: the folder inside the app gets the new key with the update. What Chrome does with an unpacked entry whose key changed was not tested; removing the unpacked entry and installing from the store is the path to tell testers.
