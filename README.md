# GSync

**Two-way sync between your Obsidian vault and a Google Drive folder.** Free, open source, and it talks to the Google Drive API directly: no middleman server, no subscription.

Works on **Windows, macOS, Linux, Android, iPhone and iPad**, including phones and tablets that can't run Google Drive for Desktop.

[Get it from Obsidian's Community plugins](https://community.obsidian.md/plugins/gsync) · [Setup guide](#setup) · [What's new in 1.2](#whats-new-in-12) · [Support development](https://www.paypal.com/donate/?hosted_button_id=N8NVQRB353E2G)

---

## What GSync does

| | |
|---|---|
| **Syncs both ways** | Edits, new files and deletions on either side reach the other, on startup, on a timer, soon after you edit, or when you tap Sync now. |
| **Never overwrites a conflict** | If a note changed in both places, you keep both: yours keeps the name, Drive's is saved beside it as a `(conflict …)` copy. |
| **Protects against mass deletion** | A sync that would delete more than 50 files, or empty one side, deletes nothing and asks you first. Deleted files go to a trash, never deleted for good. |
| **Works with the Drive folder you already have** | Point it at a folder that already holds your notes, for example one kept by Google Drive for Desktop. The first sync compares contents, so nothing is duplicated. |
| **Any Drive folder** | A path in My Drive, a folder shared with you, or a computer's folder under *Computers*. Sync extra vault folders with their own Drive folders too. |
| **Fast on big vaults** | Several files at once, and between daily full scans it reads only what changed in Drive. |
| **Phone-friendly** | Large files move in small pieces with live progress, progress is saved as it goes, and an interrupted sync picks up where it stopped. |
| **Optional settings sync** | Keep settings, themes and plugins the same on every device. Off until you turn it on. |
| **Your own Google sign-in** | You create your own Google OAuth client, so your files and sign-in go only between your device and Google. |

**For businesses:** the paid [GSync Teams add-on](#gsync-teams-add-on) adds Shared Drives and lets you manage who can view or edit each synced folder from inside Obsidian. GSync itself stays free and complete.

---

## What's new in 1.2

- **Deletion limit.** A sync that would delete more files than the limit (50 by default), or delete everything on one side, deletes nothing, syncs the rest and tells you why. Run **Sync now, allowing deletions** to go ahead once.
- **Missing Drive folder stops the sync.** If a folder that has synced before is moved, renamed or deleted in Drive, GSync stops and changes nothing, instead of making a new empty folder.
- **Checks before every deletion.** Before deleting a note on your device, GSync asks Drive about that exact file, keeps it if Drive still has it, and waits until it has stayed deleted in Drive for 5 minutes. Before trashing a file in Drive, it checks that Drive's copy hasn't changed.
- **Faster syncs.** Several files sync at once (4 on desktop, 2 on iPhone and iPad), and between daily full scans GSync reads only what changed in Drive.
- **Sync soon after edits.** Optionally, a sync starts shortly after you stop editing.
- **Safer sign-in.** GSync now sends its Google sign-in only to the Google Drive API, including requests from add-ons.

The full list is in the [changelog](CHANGELOG.md).

---

## Why GSync?

Many Google Drive sync plugins expect to own their Drive folder: start from an empty vault, sync only through the plugin, and nothing else may touch the folder. GSync is built for the opposite case. Your notes already live in Google Drive, and you want them on your phone and tablet too.

- **Works alongside Google Drive for Desktop.** GSync sees every file in the folder you choose, however it got there.
- **No empty-vault requirement.** Point it at a vault and a Drive folder that both already have notes. Only what differs is transferred.
- **Catches edits made outside Obsidian.** Files changed by another editor, a script, or while Obsidian was closed are still picked up.
- **Safe to interrupt.** If the app closes or loses its connection mid-sync, the next sync resumes where it stopped.

### When something else may fit better

- **Setup takes about 5 to 10 minutes**, because you create your own Google Cloud OAuth client (Google's Personal mode makes this quick). Plugins that sign you in through their own service are quicker to set up, in exchange for routing sign-in through the developer's server.
- **Sync runs only while Obsidian is open.**
- **A folder set by path follows the path.** If you rename or move it in Drive, GSync stops and asks you to update the path. Set the folder by its drive.google.com link instead and it keeps working after a rename or move.

---

## ⚠️ Don't double-sync

If a device's vault already lives inside **Google Drive for Desktop** (for example `G:\My Drive\...`, or a folder shown under *Computers* in Drive), Drive for Desktop is already syncing it. Don't also run GSync on that device against the same Drive folder, or two sync engines will fight over the same files.

| Device | Vault location | Sync method |
|---|---|---|
| Windows or Mac computer | Inside Google Drive for Desktop's folder, or a local folder it syncs (*Computers*) | Google Drive for Desktop (GSync off, or auto-sync set to 0) |
| Android phone | Local storage | GSync |
| iPhone or iPad | On My iPhone / On My iPad | GSync |

Also turn off any other sync plugin that points at the same folder.

---

## Setup

Four steps, about 10 minutes the first time. Steps 3 and 4 are repeated on each device.

1. [Create a Google OAuth client](#1-create-a-google-oauth-client-one-time) (one time)
2. [Install GSync](#2-install)
3. [Sign in](#3-sign-in-on-each-device)
4. [Choose a Drive folder and sync](#4-choose-a-drive-folder-and-sync)

### 1. Create a Google OAuth client (one time)

#### Option A: Personal mode (recommended)

Google's **Personal mode** makes a sign-in client that only your own Google account can use. There's no consent screen to fill in, no publishing, no verification, no home page or privacy policy, no "unverified app" warning, and sign-in doesn't expire after 7 days. Each person who uses GSync makes their own.

1. Sign in to Google Cloud with the **same Google account whose Drive you'll sync**, and open the Personal mode page: <https://console.cloud.google.com/auth/overview/personal>
2. Create a new project (the suggested name is fine).
3. Application type: **Web application**. Under **Authorized redirect URIs**, add
   ```
   https://dg0988.github.io/ObsidianGSync/callback.html
   ```
4. Accept the terms and click **Continue**.
5. Copy the **Client ID** and **Client secret** right away. Google only shows the full secret once (you can also download the JSON).
6. **APIs & Services → Library**: search **Google Drive API**. If it isn't already enabled, click **Enable**.

Personal mode is a one-time choice for a project. If you already made a project the other way, create a new one for this.

#### Option B: External or Internal app

Use this if Personal mode isn't available to you, or you want one client for several Google accounts. It takes more steps than Option A.

1. Go to <https://console.cloud.google.com/> and create a project.
2. **APIs & Services → Library**: search **Google Drive API** and click **Enable**.
3. **Google Auth Platform → Get started** (older consoles: *OAuth consent screen*). Fill in the app name and your email. **Leave the app logo empty** (a logo makes Google require verification), and don't add anything on the *Data Access* (scopes) page: GSync asks for Drive access itself when you sign in. Then choose the audience:
   - **Google Workspace account** (your company's Google account): choose **Internal**. You're done with this step: no test users, no publishing, no warning screen, and sign-in doesn't expire.
   - **Personal Gmail account**: choose **External**, and add your Google account as a **test user**. Then do step 4.
4. **External only: publish the app** (Audience → *Publish app* → **In production** → Confirm).
   If you leave it in *Testing*, Google expires your sign-in every 7 days.
   Google requires a home page and privacy policy before it lets an External app go into production. On the **Branding** page, use GSync's:
   - Application home page: `https://dg0988.github.io/ObsidianGSync/`
   - Application privacy policy link: `https://dg0988.github.io/ObsidianGSync/privacy.html`
   - Authorized domains: `dg0988.github.io` (Google adds this for the redirect page anyway)

   Save, then publish. You do **not** need to submit the app for verification: skip *Prepare for verification* / *Submit for verification*. An unverified app works for up to 100 Google accounts.
   Because the app is unverified, Google shows a warning when you sign in. Click **Advanced → Go to (app name) (unsafe)**. That's expected for an app you made yourself.
5. **Clients → Create client** (older consoles: *Credentials → Create credentials → OAuth client ID*):
   - Application type: **Web application**
   - Authorized redirect URIs: add
     ```
     https://dg0988.github.io/ObsidianGSync/callback.html
     ```
   Copy the **Client ID** and **Client secret**.

### 2. Install

**From Community plugins (recommended).** In Obsidian, go to **Settings → Community plugins → Browse**, search **GSync**, then install and enable it. Or open [its directory page](https://community.obsidian.md/plugins/gsync) and click **Add to Obsidian**. Updates arrive through Obsidian's plugin updates.

**With BRAT (beta versions).** Install **BRAT** from Community plugins, then **Add beta plugin** → `dg0988/ObsidianGSync`.

**Manually.** Download `main.js` and `manifest.json` from the [latest release](https://github.com/dg0988/ObsidianGSync/releases/latest) into `<your vault>/.obsidian/plugins/gsync/`, fully restart Obsidian, and enable **GSync** under Community plugins. (On iPhone and iPad the Files app hides `.obsidian`; use BRAT, or an app like a-Shell to create the folder.)

### 3. Sign in (on each device)

1. **Settings → GSync**: paste the **Client ID** and **Client secret**.
2. Tap **Sign in with Google**. Your browser opens.
3. Choose your account and approve access.
4. The browser shows a "Returning to Obsidian" page and Obsidian reopens. If it doesn't, tap **Open Obsidian** on that page.
5. GSync shows **Signed in.**

This works the same on desktop, Android and iOS. You can also copy a refresh token from a signed-in device (**Copy refresh token**) and paste it into **Refresh token (manual)** on another.

### 4. Choose a Drive folder and sync

Set **Google Drive folder** to the folder's path under *My Drive*, with `/` between folders, for example `Obsidian/Notes`. The path must match the folder's name exactly. If the folder doesn't exist yet, the first sync creates it.

**A folder that isn't in My Drive** (shared with you, or under *Computers*): open it at [drive.google.com](https://drive.google.com) and paste its address, for example `https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp`. `id:1AbCdEfGhIjKlMnOp` works too. GSync syncs that exact folder and never creates one. A path through a **shortcut** in My Drive also works.

Then start a sync from **Settings → GSync → Sync now**, the ribbon icon (**Sync with Google Drive**), or the command palette (**GSync: Sync now**).

**First sync on a phone or tablet:** keep Obsidian open and the screen on until the progress notice disappears. Mobile systems pause apps in the background.

---

## Settings

| Setting | Default | What it does |
|---|---|---|
| OAuth client ID / secret | | From your Google Cloud **Web application** OAuth client. |
| Refresh token (manual) | | Filled in by signing in, or paste one from another device. |
| Sign-in redirect page | `https://dg0988.github.io/ObsidianGSync/callback.html` | Must exactly match an authorized redirect URI on your OAuth client. |
| Google Drive folder | `Obsidian/<vault name>` | For the whole vault: a path under *My Drive*, a folder's drive.google.com link, or `id:<folder id>`. |
| More folders | none | Extra vault folders, each with its own Drive folder ([see below](#more-folders)). |
| Auto-sync every (minutes) | `10` | `0` turns auto-sync off. Runs only while Obsidian is open. |
| Sync when Obsidian starts | On | Skipped if the previous sync didn't finish. |
| Sync soon after edits | Off | Start a sync 10 seconds to 5 minutes after you stop editing. |
| Sync deletions | On | Off = files deleted on one side come back on the next sync. |
| Deletion limit | `50` | A sync that would delete more files than this, or delete everything on one side, deletes nothing and tells you. `0` = no limit. |
| Wait before deleting here | 5 minutes | A file deleted in Drive is removed from this device only once it has stayed deleted this long. |
| Read only Drive changes | On | Between daily full scans, read only what changed in Drive. Turn off to list every folder on every sync. |
| Files at once | Auto | Files synced at the same time: Auto is 4 on desktop and 2 on iPhone and iPad. Android always syncs one at a time. |
| Max file size (MB) | `25` | Larger files are skipped and listed in the sync report. `0` = no limit. Around 10 suits phones. |
| Transfer chunk size (MiB) | `16` | Android only: how much moves per request. Lower it if a phone runs low on memory. |
| Exclude | `desktop.ini`, `Thumbs.db` | One rule per line ([see below](#exclude-rules)). |
| Sync notices | All notices | All notices with file lists, one short line per sync, or only errors and conflicts. Skipped and failed files are always in the sync report. |
| Reset sync state | | Forgets sync history. The next sync compares every file by content; nothing is deleted. |
| Sync settings and plugins | Off | [Settings sync](#settings-sync). |

### Commands

| Command | What it does |
|---|---|
| Sync now | Syncs every folder. |
| Sync now, allowing deletions | Syncs once without the deletion limit, after GSync held deletions back. |
| Sync now, listing every Drive folder | Syncs once with a full scan of Drive instead of reading only changes. |
| Show sync progress | Shows the running sync's progress. |
| Show last sync report | What synced, what was skipped and why, and what failed. |

### More folders

Each extra folder pair links one **vault folder** with one **Drive folder**:

| Vault folder | Drive folder | Use |
|---|---|---|
| `Work` | `Company/Team notes` | A folder a colleague shared with you |
| `Clients` | `Shared drives/Acme/Clients` | A folder in a Shared Drive (needs the GSync Teams add-on) |

- The whole-vault Drive folder skips these vault folders, in both directions.
- Pairs can't overlap, and hidden folders can't be paired.
- Removing a pair only stops syncing it. No files are deleted.
- If a Drive folder is **view-only** for you, GSync downloads its changes and never uploads or deletes there. An edit you make is kept as a `(local edit …)` copy and the Drive version is restored; new files you add stay on your device.

### Settings sync

Off by default. Turn it on, per device, under **Settings → GSync → Plugins and preferences**. GSync then syncs the vault's config folder (usually `.obsidian`) with the folder of the same name inside the whole-vault Drive folder. That's where Google Drive for Desktop already keeps a computer's vault settings, so a phone can take on the computer's setup.

| Toggle | Covers |
|---|---|
| Core settings and hotkeys | `app.json`, `hotkeys.json`, `core-plugins.json` and other settings files |
| Appearance | `appearance.json`, `themes/`, `snippets/` |
| Enabled plugins list | `community-plugins.json` |
| Installed plugins | `plugins/<plugin>/` (code and settings) |

- **The first time** you turn it on, this device takes the settings already in Drive where both sides have a file. After that, changes go both ways, and if both sides changed, this device's version wins.
- **Keep these plugins separate**: one plugin folder name per line. Those plugins, and whether they're turned on, stay separate on each device.
- **Never synced**: GSync's own folder (sign-in data, sync history), `workspace.json` and `workspace-mobile.json` (each device's window layout), and hidden or `node_modules` folders.
- **Restart Obsidian** after settings or plugins arrive. GSync shows a notice when that's needed.
- Plugin settings can contain API keys or passwords for other services. If a plugin's settings shouldn't leave a device, add it to the separate list.

### Exclude rules

```
# comments start with #
node_modules/     # any folder with this name, at any depth, and everything in it
/Templates/       # only the Templates folder at the top of the vault
Projects/build/   # a path from the top of the vault, and everything in it
*.exe             # a file extension
desktop.ini       # a file (or folder) name, anywhere
Notes/draft.md    # an exact path
```

A name without `/` in the middle (`node_modules`, `node_modules/`, `desktop.ini`) matches at any depth. A rule that starts with `/` or has a `/` in the middle matches from the top of the vault (or of a folder pair's folder).

Excluded folders aren't even scanned in Drive, so excluding big folders like `node_modules/`, `.venv`, `dist/` or `build/` also makes syncing faster. Excluded files stay in Drive and on other devices; they just aren't synced to this one.

---

## How sync works

GSync remembers what each file looked like on both sides at the last sync, and compares on every sync:

| Situation | Result |
|---|---|
| Changed on this device only | Uploaded |
| Changed in Drive only | Downloaded |
| Changed on both sides | This device keeps the name; Drive's version is saved as a `(conflict …)` copy |
| Deleted on this device, unchanged in Drive | Moved to Drive's trash (kept 30 days) |
| Deleted in Drive, unchanged on this device | Moved to Obsidian's trash |
| Deleted on one side, edited on the other | The edit wins; the file is restored |
| On both sides, never synced before | Contents compared (by checksum where Drive has one); identical files are left alone |
| View-only folder, edited here | Drive's version restored; your edit kept as a `(local edit …)` copy |

### Safety checks

GSync is built so that a problem looks like a stopped sync, never like deleted notes:

- **Deletion limit.** Deletions are counted before any is made. Too many at once (50 by default), or emptying one side, holds them all back, syncs everything else, and tells you. **Sync now, allowing deletions** goes ahead once.
- **A missing Drive folder stops the sync.** A folder that has synced before is never created again, so a moved or deleted folder can't make every note look deleted.
- **A file is asked about before it's deleted here.** If Drive's folder listing doesn't show a note any more, GSync asks Drive about that file directly. A renamed file is moved here right away. A file in Drive's trash or deleted is removed here only once it has stayed that way for 5 minutes (**Wait before deleting here**), because Drive can hide files for a while, for example while a folder is restored from its trash. If Drive still has the file, the note is kept; if it was moved out of the synced folder, the note is uploaded again.
- **Drive's copy is checked before it's trashed.** If another device changed the file since the listing, it's downloaded instead.
- **Incomplete listings stop the sync**, and two Drive folders with the same name are both read, so files in either don't look deleted.
- **Changes are saved as they're made**, so an interrupted sync resumes where it stopped.

### Reading only Drive's changes

After a full scan, GSync saves a list of the Drive folder's files in its own plugin folder (`remote-cache.json`, never synced) and Drive's position in its changes feed. Later syncs ask Drive only for what changed since then. A full scan still runs on the first sync, once a day, when excludes or folder pairs change, when a synced folder is added, renamed, moved or deleted, and when anything goes wrong. Folders shared with you are always scanned in full. The saved position moves forward only after a sync with no errors.

### Limitations

- Renames sync as a delete plus a new file.
- Empty folders aren't synced.
- Google Docs, Sheets and Slides in the Drive folder are ignored.
- Hidden files and folders (names starting with `.`) are never synced.
- Sync runs only while Obsidian is open and in the foreground.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| "nothing was deleted. This sync would delete …" | GSync held deletions back because there were more than the deletion limit, or one side was empty. Check that both the vault and the Drive folder look right. If you meant to delete those files, run **Sync now, allowing deletions**. |
| "The Drive folder … is missing" | A folder that synced before was moved, renamed or deleted in Drive. Restore it, enter its new location, or paste its drive.google.com link. To start over in a new empty folder, enter the folder again in GSync's settings. |
| "Drive still has this file, but its folder listing left it out" | Drive's listing missed a file. Nothing was deleted; the next sync tries again. If it keeps happening, run **Sync now, listing every Drive folder**. |
| "Two Drive folders have the same path" (in the sync report) | Drive has two folders with the same name in one place. GSync reads both, but new files go to the first. Merge them in Drive. |
| `redirect_uri_mismatch` | Your OAuth client must be type **Web application**, with the redirect page URL added exactly as shown in GSync's settings. |
| Browser doesn't return to Obsidian | Tap **Open Obsidian** on the page. On Android, allow the browser to open Obsidian if asked. |
| "This sign-in link expired…" | Sign-in must finish within 15 minutes, on the same device where it started. Tap **Sign in with Google** again. |
| "Access blocked" / `access_denied` | Add your account as a test user on the consent screen, or publish the app. |
| Publishing asks for a home page or privacy policy | Easiest: make a new project in **Personal mode** (step 1, Option A). Or enter GSync's home page and privacy policy URLs on the Branding page (Option B, step 4). |
| `client_user_mismatch` | A Personal mode client only works for the Google account that created it. Sign in with that account, or make a client with the account you want to sync. |
| `invalid_grant`, or sign-in expires every ~7 days | Publish the OAuth app to **In production** (or use a **Personal mode** client), then sign in again. |
| `Drive API 403` on first sync | Enable the **Google Drive API** for your project. |
| A new, empty folder appeared in Drive on the first sync | The folder path doesn't match an existing folder. Check spelling and capitalization, or paste the folder's drive.google.com link instead. Delete the stray folder. |
| Can't find a folder under *Computers* or *Shared with me* | Those aren't in My Drive, so a path can't reach them. Paste the folder's drive.google.com link. |
| The first sync stays on "scanning Drive…" for a long time | Big trees take a while to list the first time. Exclude folders you don't need in Obsidian, such as `node_modules/`; excluded folders aren't scanned. Later syncs read only changes. |
| "The last sync didn't finish…" | Obsidian closed or crashed mid-sync. Progress was saved; tap **Sync now** to resume. |
| Obsidian crashes during the first sync on a phone | Lower **Transfer chunk size** to 4 or 1 (Android) or **Files at once** to 1 (iPhone/iPad), and stay on one note until the sync finishes. |
| "Incomplete staged file" on Android | Update GSync. If it still appears, please [open an issue](https://github.com/dg0988/ObsidianGSync/issues) with the full message. |
| "Folders in Shared Drives need the GSync Teams add-on" | Install and activate GSync Teams (the **Get GSync Teams** link next to the message opens its page). Folders shared with you in My Drive work without it. |
| `Shared drive "…" not found` | Use the Shared Drive's exact name after `Shared drives/`, and check that your account is a member. |
| "Drive did not keep the modified time while setting the created time" | GSync stopped sending created times on their own from this device. Uploads still send them. To try again, tap **Send again** next to **Created times** in GSync's settings. |
| "(local edit …)" files appear | That folder is view-only for you. Ask the owner for Editor access, or move your changes to a folder you own. |
| "Restart Obsidian to apply them" | Settings sync brought new settings or plugins. Restart Obsidian. |

Errors are also logged to the developer console (desktop: **Ctrl+Shift+I**) with the prefix `[gsync]`.

---

## GSync Teams add-on

GSync Teams is a separate, paid plugin that works together with GSync, for businesses that keep their documentation in Google Drive:

- **Shared Drives**: sync a vault folder with a folder in a Shared Drive (`Shared drives/<drive name>/<folder>`), so documentation belongs to the business, not to one person's account.
- **Manage access**: a people icon next to each synced folder shows who has access, and lets you add people as Viewer, Commenter or Editor, change roles, or remove access. Google Drive enforces these roles in every app.

GSync does all the syncing either way; the add-on never syncs files itself. Install it from Community plugins (search **GSync Teams**), or see [dg0988/ObsidianGSyncTeams](https://github.com/dg0988/ObsidianGSyncTeams).

---

## Requirements, privacy and security

- **Google account required**, plus a free Google Cloud project for your own OAuth client.
- **Free.** GSync has no paid features. GSync Teams is a different plugin, sold separately.
- **Network use.** GSync connects only to:
  - `accounts.google.com` and `oauth2.googleapis.com`: Google sign-in and refreshing access tokens.
  - `www.googleapis.com`: the Google Drive API, to list, download, upload and trash files in the folders you choose. GSync sends its sign-in nowhere else, including for add-ons.
  - `dg0988.github.io` (only during sign-in, and only with the default redirect page): a static page in this repository ([`docs/callback.html`](docs/callback.html)) that hands Google's one-time sign-in code back to Obsidian. It has no server code and stores nothing. You can host your own copy.
- **Vault access.** GSync lists every file in the vault (except excluded files, hidden files and the config folder) and reads or writes only the files it syncs. With settings sync on, it also reads and writes the vault's config folder (never GSync's own folder or the window-layout files). It keeps its sync history and a list of Drive's files in its own plugin folder.
- **Clipboard.** GSync only *writes* to the clipboard, and only when you ask (**Copy refresh token**, or the sign-in link if your browser can't be opened).
- **No telemetry, analytics or ads.**
- Your client ID, client secret and refresh token are stored only in each device's `.obsidian/plugins/gsync/data.json`. **Never commit or share that file**: the refresh token grants access to your Google Drive. Settings sync never copies it.
- Sign-in uses PKCE. The code passed through the redirect page is useless without the secret verifier that stays on your device.
- GSync asks for the full Drive scope (`https://www.googleapis.com/auth/drive`) so it can see files already in your folder that it didn't create, including folders shared with you and under *Computers*. It reads and writes only inside the folders you choose, and never changes who has access (only GSync Teams does that, when you ask it to).
- To revoke access everywhere, remove the app at <https://myaccount.google.com/permissions>.

---

## Development

```
npm install
npm run dev     # watch build
npm test        # unit tests
npm run build   # type-check + production build -> main.js
```

### Releasing

Releases are built and signed by GitHub Actions ([`.github/workflows/release.yml`](.github/workflows/release.yml)), so the published `main.js` has a verifiable [build provenance attestation](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds).

From a clean `main` that has the changes you want to ship:

```
npm version patch        # or minor, major, or an exact version like 1.2.0
git push --follow-tags
```

`npm version` updates `package.json`, `manifest.json` and `versions.json` together, commits them as the new version, and tags that commit (e.g. `1.1.5`, no `v`). Pushing the tag starts the workflow, which checks that all three files match the tag, runs the tests, builds `main.js` from the tagged source, attests it, and publishes a GitHub release with `main.js` and `manifest.json` (plus `styles.css` if there is one). BRAT and the community directory pick it up from there.

To raise the minimum Obsidian version, change `minAppVersion` in `manifest.json` and commit before running `npm version`. If you'd rather write the release notes by hand, edit the release on GitHub afterwards; publishing a release from GitHub's Releases page with a new tag still works too, and the workflow attaches the files to it.

To verify a downloaded `main.js`:

```
gh attestation verify main.js --repo dg0988/ObsidianGSync
```

---

## Support

GSync is free, open source, and maintained in my spare time. If it saves you a subscription or a headache, you can [support development via PayPal](https://www.paypal.com/donate/?hosted_button_id=N8NVQRB353E2G).

Bug reports and feature requests are just as welcome: [open an issue](https://github.com/dg0988/ObsidianGSync/issues).

---

## License

[MIT](LICENSE)
