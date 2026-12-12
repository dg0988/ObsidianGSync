# GSync speed test

This runs the same steps as the Coffer sync benchmark (a 10,000-note vault over a simulated phone
connection) against GSync's real sync code and the real Google Drive API. It uses two temporary
vault folders on this computer as "device A" and "device B", so no Obsidian window is needed.

What it touches:

- A new folder named `GSync benchmark <date and time>` at the top of the test account's My Drive.
  It is moved to Drive's trash at the end (add `--keep` to leave it).
- A temporary folder on this computer, deleted at the end.
- It reads the Google sign-in from the test vault's GSync settings file. Nothing is sent anywhere
  except Google.

Use a test Google account, not the one with your real notes.

## Steps on Windows

1. Install Node.js 20 or newer (the "LTS" download from nodejs.org).
2. Get this branch of the GSync repository onto your computer, for example in GitHub Desktop.
3. In Obsidian, make a new empty vault for testing, install GSync there and sign in with the test
   Google account. The sign-in is saved in
   `<test vault>\.obsidian\plugins\gsync\data.json`.
4. Open PowerShell in the repository folder (in GitHub Desktop: Repository > Open in Command
   Prompt / PowerShell) and install the build tools once:

   ```
   npm ci
   ```

5. Check that the test itself works, without Google (takes about a minute):

   ```
   node bench/run.mjs --fake-drive --notes=3500 --net=none --runs=1
   ```

6. Run the real test. Put the path to your test vault's `data.json` in the quotes:

   ```
   node bench/run.mjs --data="C:\Users\you\TestVault\.obsidian\plugins\gsync\data.json"
   ```

   Use `node bench/run.mjs ...` rather than `npm run bench -- ...` in PowerShell, because PowerShell
   can drop the `--` and the options then go to npm.

Leave the computer awake while it runs (Windows Settings > System > Power: set sleep to Never for
now). GSync sends files one at a time, about one Drive request per file, so the first upload and
the first download are each over 10,000 requests and the folder move is about 6,000. On the
simulated phone link with the stand-in Drive, the upload took 23 minutes and the download 21.
Google adds its own time to every request, so plan on two to three hours for a full run. The results print as each step finishes and are saved to `gsync-bench-<date>.json` in the
repository folder.

## Options

- `--net=mobile` (default): 120 ms round trip, 5 Mbit/s up, 20 Mbit/s down, the same link as
  Coffer's benchmark, added on top of your real connection.
- `--net=none`: no simulated link, only your real connection.
- `--notes=10000` (default): number of notes. At least 3,500.
- `--runs=3` (default): runs for each small step; the median is shown.
- `--keep`: leave the benchmark folder in Drive.
- `--out=<file>`: where to save the results.
- `--fake-drive`: use an in-memory stand-in for Google Drive instead of Google. Needs no sign-in.
  Useful to check the test, and to see GSync's own time over the simulated link without Google's
  API time.

## The steps

The vault is 10,000 notes (3,006 of them in one folder), 208 images and one 20 MB video, about
10,209 files and 92 MB, like Coffer's.

| Step | What happens |
| --- | --- |
| First device uploads full vault | Device A syncs the new vault to an empty Drive folder |
| New device downloads full vault | Device B syncs from that Drive folder |
| Sync with no changes | Device A syncs again with nothing changed |
| Edit 1 note, send / receive | A edits a note and syncs, then B syncs |
| Edit 100 notes, send | A edits 100 notes and syncs |
| Add 100 bytes to a 20 MB file, send | A appends to the video and syncs |
| Add a 2 MB photo, send | A adds a new 2 MB file and syncs |
| Move a folder of 3006 files, send | A renames the 3,006-note folder and syncs (run once) |

At the end it checks that both devices hold exactly the same files.

## Reading the results

- GSync talks to the real Google Drive API, so each number includes Google's own response time
  as well as the simulated link. Coffer's published numbers are Coffer against its own storage,
  so the two sets are not measured the same way. Say so if you compare them.
- Each line also shows what the last run sent, so you can see the work behind the time (for
  example, a moved folder is sent as new uploads plus deletions).
- If it stops with "Drive API 403" or "429", Google slowed the account down. Wait a while and run
  it again.
