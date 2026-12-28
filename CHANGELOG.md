# Changelog

## 1.2.0

GSync 1.2 is about keeping your notes safe when something goes wrong, and about speed on big vaults. Several of these ideas come from forks of GSync by CthulhuMythos, kamikimana and sy57cwb766-cell. Thank you.

### Safety

- **Deletion limit.** A sync that would delete more files than the limit (new setting **Deletion limit**, 50 by default, 0 = no limit), or delete everything on one side, now deletes nothing, syncs everything else and says why. This protects against a vault that didn't load or a Drive folder that was emptied or swapped. New command **Sync now, allowing deletions** goes ahead once.
- **A missing Drive folder stops the sync.** If a folder that has synced before is moved, renamed or deleted in Drive, GSync stops and changes nothing. Before, it made a new empty folder with the same path, and the next step could move every synced note on the device to the trash.
- **Checks before deleting a note on this device.** When Drive's folder listing no longer shows a note, GSync asks Drive about that file directly. If Drive still has it in the synced folder, nothing is deleted and the sync report says so. If it was moved out of the synced folder, the note is kept and uploaded again. A renamed file is moved right away.
- **Wait before deleting here** (new setting, 5 minutes). A file trashed or deleted in Drive is removed from the device only once it has stayed that way for the wait, because Drive can hide files for a while, for example while a folder is restored from its trash. It goes at the first sync after the wait.
- **Checks before trashing a file in Drive.** The file must really be gone from the device (not just missing from Obsidian's file list yet), and Drive's copy must not have changed since the listing. A changed copy is downloaded instead.
- **Two Drive folders with the same name** in one place are both read, so files in either don't look deleted, and the oldest one is always chosen when resolving a folder path. Duplicate files keep using the copy synced last time.
- **Incomplete Drive listings stop the sync** instead of looking like deletions.
- **GSync's Google sign-in goes only to the Google Drive API**, including requests from add-ons like GSync Teams, and add-ons can no longer set the sign-in header themselves.
- **No duplicate files or folders from retries.** A create that failed with a server error is reported instead of being repeated.

### Speed

- **Several files at once.** New setting **Files at once**: Auto syncs 4 files at a time on desktop and 2 on iPhone and iPad, or choose 1 to 8. Android keeps syncing one file at a time.
- **Read only Drive changes** (new setting, on). Between full scans, a sync asks Drive only for what changed since the last sync, instead of listing every folder (GitHub issue #17). A full scan still runs on the first sync, once a day, when excludes or folder pairs change, when a synced folder is added, renamed, moved or deleted, and after any problem. Folders shared with you are always scanned in full. New command **Sync now, listing every Drive folder**.
- **Sync soon after edits** (new setting, off by default). While Obsidian is open, a sync starts 10 seconds to 5 minutes after you stop editing (GitHub issue #17).

### Also since 1.1.7

- **Send again** button next to **Created times** in settings, to undo a created-times stop (#24, by iharakenji).

### Before you update

Nothing to change. Existing settings get the new defaults: a deletion limit of 50, a 5-minute wait before deleting files that were deleted in Drive, Files at once on Auto, Read only Drive changes on, and Sync soon after edits off.
