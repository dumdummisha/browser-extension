# Chrome Web Store packet

What the Chrome Web Store listing of Misha Browser needs, prepared in this repository. Nothing here has been uploaded: no store item exists yet, and creating one, uploading the archive, submitting it for review and publishing it each wait for the owner's approval.

The extension keeps its current identity until then: the public key in `src/extension/manifest.json` and the id `lkibgdfhoikfdbkhdlnoiajfelcmohjj` derived from it. The native host installer reads the id from the key in the extension folder it is given and names only that id in the host's `allowed_origins`; the Misha app gives it the build it ships. The store assigns an item its own id. Adopting it (the item's public key in the manifest, and a Misha app that ships that build) is a separate change made once the item exists; [`owner-checklist.md`](owner-checklist.md) says how, under "The id".

## The archive

```sh
pnpm install
pnpm run store-archive
```

This builds the extension and packs `dist/store-archive/misha-browser-<version>.zip`: `manifest.json` at the archive's root, the service worker and the two content scripts as built (bundled, not minified), and the four icons the manifest names. Nothing else goes in: no native host code, no source maps, no specs, no folder around the files. The archive's manifest leaves out `key`; the built extension in `dist/extension` keeps it, so the unpacked extension keeps its id.

The version is the one in `package.json`. The build writes it into the manifest and fails on one Chrome does not accept (one to four dot-separated integers from 0 to 65535, without leading zeros, not all zero). Raise it before each upload: the store refuses an archive whose version is not higher than the published one. Raise it also whenever the built extension changes in a way users must receive. A browser restart can start the service worker the browser stored, even under a new version (observed in Chrome for Testing 158, headless, with small test extensions), and the worker reloads the extension when it starts only if its folder holds another version than the one built into it (observed with this extension's builds in the same browser). A browser left running can keep the old worker until it restarts or someone clicks Reload. A spec checks this for a new protocol revision and for a renamed service worker file, against the values it records. A file renamed under an unchanged version can leave an existing unpacked installation with no background.

## Listing fields

| Field                            | Content                                                                                                                                                                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name                             | Misha Browser                                                                                                                                                                                                   |
| Summary                          | The manifest's `description`: "Connect the Misha app on your Mac to your signed-in Slack." The build fails on one longer than Chrome's 132 characters.                                                          |
| Description                      | [`listing.md`](listing.md)                                                                                                                                                                                      |
| Category                         | Communication                                                                                                                                                                                                   |
| Language                         | English                                                                                                                                                                                                         |
| Mature content                   | No                                                                                                                                                                                                              |
| Homepage                         | https://dumdummisha.ai                                                                                                                                                                                          |
| Support                          | https://docs.dumdummisha.ai/operate/troubleshooting                                                                                                                                                             |
| Privacy policy                   | https://docs.dumdummisha.ai/privacy                                                                                                                                                                             |
| Store icon                       | `src/extension/icons/misha-128.png`: 128 by 128 pixels, its artwork within a centred 96-pixel square with 16 transparent pixels on each side (`pnpm run render-icons` renders it so, and `pnpm test` checks it) |
| Screenshots                      | [`screenshot-1-home.png`](screenshot-1-home.png), see below                                                                                                                                                     |
| Small promo tile, marquee, video | Left out: optional, and not needed for an unlisted first listing                                                                                                                                                |
| Visibility                       | Unlisted. Anyone with the listing's address can install it.                                                                                                                                                     |

## Icons

The extension's icons in `src/extension/icons/` are rendered from `misha.svg` beside them, at the sizes Chrome's manifest takes for `icons`, with macOS's `sips`; the 128-pixel icon draws the artwork within a centred 96-pixel square with 16 transparent pixels on each side, as the Chrome Web Store asks. The script keeps only the PNG chunks that describe pixels, so the EXIF block `sips` writes stays out of the repository:

```sh
pnpm run render-icons
```

## Privacy fields

The dashboard's privacy fields take the text of [`../store-permissions.md`](../store-permissions.md), which `pnpm run disclosures` generates from [`../store-disclosures.json`](../store-disclosures.json) and the manifest. Edit those sources, never the generated file; `pnpm test` fails while it is stale.

| Field                     | Section of `store-permissions.md`                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Single purpose            | Dashboard fields: Single purpose                                                                                 |
| Permission justifications | Dashboard fields: one block per permission, and Host permissions for the one field that covers every host        |
| Remote code               | Remote code: No                                                                                                  |
| Data usage                | Data usage: tick the five categories marked handled, then the three certifications and the Limited Use statement |

The dashboard holds at most 1000 characters in each text field; `pnpm run disclosures` fails on a longer one.

## Review instructions

[`review-instructions.md`](review-instructions.md) holds the text for the dashboard's additional instructions field and the full steps it points to. The reviewer needs no Misha app and no account from us: the native host installs from this repository, `pnpm run review` drives the extension as the app would, and the reviewer signs in to a Slack workspace of their own.

## Screenshots

Chrome's [Supplying Images](https://developer.chrome.com/docs/webstore/images) page asks for at least one and at most five screenshots, 1280 by 800 or 640 by 400 pixels, with square corners and no padding, showing the actual user experience; the store shows them downscaled to 640 by 400. Use made-up people and data only.

- [`screenshot-1-home.png`](screenshot-1-home.png): the uploaded one. The current Misha app's Home at 1280 by 800, a 24-bit PNG with no alpha channel, as the store accepts: the clone answering in Slack, replies waiting for the user's OK and the work it started, all with made-up people, workspaces and messages. It is captured from the desktop app's Storybook (the Home page's Busy story), so it shows the real screen without any real account.
- [`screenshot-2-slack-thread.png`](screenshot-2-slack-thread.png): a Slack-style thread in which the clone answers a colleague as the user, with Misha's emoji in front. It is labelled as an illustration on the image: the chat is the landing page's own chat component, drawn, not captured from Slack, so it does not show the actual Slack screen the store asks screenshots to show. It stays here until a capture of the real Slack experience replaces it, and is not uploaded.

## Owner decisions before submission

[`owner-checklist.md`](owner-checklist.md) lists, in order, what only the owner can do in the dashboard: the publisher account and its trader or non-trader status, the store item's public key handed back so the app ships the same id, the review instructions, and the approvals to upload the archive, to submit it for review with automatic publishing turned off, and, separately, to publish it.
