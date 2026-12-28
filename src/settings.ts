import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type GSyncPlugin from "./main";
import { DEFAULT_REDIRECT } from "./auth";
import { DEFAULT_TRANSFER_CHUNK_MIB, MAX_FILES_AT_ONCE, normalizeTransferChunkSizeMiB, TRANSFER_CHUNK_OPTIONS_MIB } from "./transfer-settings";
import { ConfigSyncSettings, DEFAULT_CONFIG_SYNC } from "./config-sync";
import { isSharedDrivePath } from "./drive";
import { appendTeamsLink, TEAMS_NEEDED } from "./teams-offer";
import { isNoticeMode, NOTICE_MODE_LABELS, NoticeMode } from "./sync-report";

/** An extra vault folder synced with its own Drive folder. */
export interface FolderPair {
  id: string;
  /** Vault folder, e.g. "Work". */
  local: string;
  /** Drive folder, e.g. "Company/Notes" or "Shared drives/Company/Notes". */
  remote: string;
}

export const cleanPath = (v: string) => v.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");

const DONATE_URL = "https://www.paypal.com/donate/?hosted_button_id=N8NVQRB353E2G";

export interface GSyncSettings {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  redirectUri: string;
  remoteFolder: string;
  autoSyncMinutes: number;
  syncOnStartup: boolean;
  propagateDeletes: boolean;
  /**
   * A sync that would delete more files than this (both sides together) deletes none and says so.
   * 0 = no limit.
   */
  maxDeletesPerSync: number;
  /** Minutes a file must stay deleted in Drive before the local copy is deleted; 0 = right away. */
  driveDeleteWaitMinutes: number;
  excludes: string;
  maxFileSizeMB: number;
  transferChunkSizeMiB: number;
  /** Read only Drive's changes between full listings (issue #17). Missing in older settings = on. */
  readChangesOnly?: boolean;
  /** Start a sync this many seconds after the last edit; 0 = off. */
  syncAfterEditsSeconds: number;
  /** Files synced at the same time on desktop and iPhone/iPad; 0 = Auto (Android: always 1). */
  filesAtOnce: number;
  /** How much GSync says when a sync finishes. */
  notices: NoticeMode;
  /** Extra vault folders, each synced with its own Drive folder. */
  pairs: FolderPair[];
  configSync: ConfigSyncSettings;
  /**
   * Set when Drive would not keep a modified time put back after setting a created time.
   * Created times are then no longer sent on their own from this device, so no more files get a wrong
   * modified time. The settings tab has a button to undo it, shown only while it is set.
   */
  createdTimesStopped?: boolean;
}

export const DEFAULT_SETTINGS: GSyncSettings = {
  clientId: "",
  clientSecret: "",
  refreshToken: "",
  redirectUri: DEFAULT_REDIRECT,
  remoteFolder: "",
  autoSyncMinutes: 10,
  syncOnStartup: true,
  propagateDeletes: true,
  maxDeletesPerSync: 50,
  driveDeleteWaitMinutes: 5,
  excludes: "# One rule per line. Hidden files/folders and the vault config folder are always skipped.\n# Examples:  node_modules/   /Templates/   *.tmp   desktop.ini\ndesktop.ini\nThumbs.db\n",
  maxFileSizeMB: 25,
  transferChunkSizeMiB: DEFAULT_TRANSFER_CHUNK_MIB,
  filesAtOnce: 0,
  readChangesOnly: true,
  syncAfterEditsSeconds: 0,
  notices: "all",
  pairs: [],
  configSync: { ...DEFAULT_CONFIG_SYNC },
};

export class GSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: GSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    this.refresh();
  }

  /** Rebuilds the settings UI (also called after sign-in completes). */
  refresh(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    void this.plugin.prepareSignInLink();

    new Setting(containerEl).setName("Google account").setHeading();

    new Setting(containerEl)
      .setName("OAuth client ID")
      .setDesc("From Google Cloud Console: Credentials, OAuth client ID (type: Web application).")
      .addText((t) =>
        t.setValue(s.clientId).onChange(async (v) => {
          s.clientId = v.trim();
          await this.plugin.saveAll();
          void this.plugin.prepareSignInLink();
        })
      );

    new Setting(containerEl).setName("OAuth client secret").addText((t) => {
      t.inputEl.type = "password";
      t.setValue(s.clientSecret).onChange(async (v) => {
        s.clientSecret = v.trim();
        await this.plugin.saveAll();
      });
    });

    const status = new Setting(containerEl)
      .setName("Status")
      .setDesc(s.refreshToken ? "Signed in." : "Not signed in.");

    status.addButton((b) =>
      b
        .setButtonText(s.refreshToken ? "Sign in again" : "Sign in with Google")
        .setCta()
        .onClick(() => {
          if (!s.clientId || !s.clientSecret) {
            new Notice("Enter the client ID and secret first.");
            return;
          }
          this.plugin.startSignIn();
        })
    );

    if (s.refreshToken) {
      status.addButton((b) =>
        b.setButtonText("Copy refresh token").onClick(async () => {
          await navigator.clipboard.writeText(s.refreshToken);
          new Notice("Refresh token copied. Keep it private.");
        })
      );
      status.addButton((b) =>
        b.setButtonText("Sign out").onClick(async () => {
          s.refreshToken = "";
          this.plugin.setAccessToken("", 0);
          await this.plugin.saveAll();
          this.refresh();
        })
      );
    }

    new Setting(containerEl)
      .setName("Refresh token (manual)")
      .setDesc("Optional. Paste a token from another device instead of signing in here.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.refreshToken).onChange(async (v) => {
          s.refreshToken = v.trim();
          this.plugin.setAccessToken("", 0);
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Sign-in redirect page")
      .setDesc("Must exactly match an authorized redirect URI on your OAuth client. Leave the default unless you host your own copy of callback.html.")
      .addText((t) =>
        t.setValue(s.redirectUri).onChange(async (v) => {
          s.redirectUri = v.trim() || DEFAULT_REDIRECT;
          await this.plugin.saveAll();
          void this.plugin.prepareSignInLink();
        })
      );

    new Setting(containerEl).setName("Sync").setHeading();

    new Setting(containerEl)
      .setName("Sync now")
      .setDesc("Also available from the ribbon icon and the command palette (\"GSync: Sync now\").")
      .addButton((b) =>
        b
          .setButtonText("Sync now")
          .setCta()
          .onClick(async () => {
            b.setDisabled(true).setButtonText("Syncing…");
            try {
              await this.plugin.sync(false);
            } finally {
              b.setDisabled(false).setButtonText("Sync now");
            }
            // The sync may have stopped created times: show the row that undoes it.
            if (s.createdTimesStopped) this.refresh();
          })
      );

    if (s.createdTimesStopped) {
      new Setting(containerEl)
        .setName("Created times")
        .setDesc(
          "No longer sent on their own from this device, because Drive once moved a file's modified time when only its created time was set. " +
            "Uploads still send them. \"Send again\" lets syncs send them on their own again, until Drive moves a modified time again."
        )
        .addButton((b) =>
          b.setButtonText("Send again").onClick(async () => {
            s.createdTimesStopped = false;
            await this.plugin.saveAll();
            this.refresh();
          })
        );
    }

    const main = new Setting(containerEl)
      .setName("Google Drive folder")
      .setDesc(this.folderDesc('Whole vault. Path under "My Drive", e.g. Obsidian/Notes (created if missing), or a folder link / id:<folderId> for a folder shared with you.', "main", s.remoteFolder))
      .addText((t) =>
        t.setValue(s.remoteFolder).onChange(async (v) => {
          const next = cleanPath(v);
          if (next !== s.remoteFolder) this.plugin.state = {}; // new target -> fresh comparison
          s.remoteFolder = next;
          await this.plugin.saveAll();
        })
      );
    this.addAccessButton(main, s.remoteFolder);

    new Setting(containerEl).setName("More folders").setHeading();
    const moreDesc = createFragment();
    moreDesc.appendText(
      'Sync a vault folder with a different Drive folder, e.g. vault "Work" with a folder your team shares. ' +
        "The whole-vault folder above leaves these vault folders alone. " +
        "For a folder shared with you or under Computers, paste its drive.google.com link. " +
        'Folders in Shared Drives ("Shared drives/<drive name>/<folder>") need the GSync Teams add-on.'
    );
    appendTeamsLink(moreDesc, this.plugin.teamsOffer());
    new Setting(containerEl).setDesc(moreDesc);
    for (const pair of s.pairs) {
      const row = new Setting(containerEl)
        .setName(pair.local ? `Vault folder: ${pair.local}` : "New folder pair")
        .setDesc(this.folderDesc("", pair.id, pair.remote))
        .addText((t) =>
          t.setPlaceholder("Vault folder, e.g. Work").setValue(pair.local).onChange(async (v) => {
            const next = cleanPath(v);
            if (next !== pair.local) delete this.plugin.pairStates[pair.id];
            pair.local = next;
            await this.plugin.saveAll();
          })
        )
        .addText((t) =>
          t.setPlaceholder("Drive folder").setValue(pair.remote).onChange(async (v) => {
            const next = cleanPath(v);
            if (next !== pair.remote) delete this.plugin.pairStates[pair.id];
            pair.remote = next;
            await this.plugin.saveAll();
          })
        );
      this.addAccessButton(row, pair.remote);
      row.addExtraButton((b) =>
        b.setIcon("trash").setTooltip("Stop syncing this folder (no files are deleted)").onClick(async () => {
          s.pairs = s.pairs.filter((p) => p !== pair);
          delete this.plugin.pairStates[pair.id];
          await this.plugin.saveAll();
          this.refresh();
        })
      );
    }
    new Setting(containerEl).addButton((b) =>
      b.setButtonText("Add a folder").onClick(async () => {
        s.pairs.push({ id: crypto.randomUUID(), local: "", remote: "" });
        await this.plugin.saveAll();
        this.refresh();
      })
    );

    new Setting(containerEl)
      .setName("Auto-sync every (minutes)")
      .setDesc("0 turns auto-sync off.")
      .addText((t) =>
        t.setValue(String(s.autoSyncMinutes)).onChange(async (v) => {
          const n = Math.max(0, parseInt(v, 10) || 0);
          s.autoSyncMinutes = n;
          await this.plugin.saveAll();
          this.plugin.scheduleAutoSync();
        })
      );

    new Setting(containerEl).setName("Sync when Obsidian starts").addToggle((t) =>
      t.setValue(s.syncOnStartup).onChange(async (v) => {
        s.syncOnStartup = v;
        await this.plugin.saveAll();
      })
    );

    new Setting(containerEl)
      .setName("Wait before deleting here")
      .setDesc("A file deleted in Drive is deleted on this device only once it has stayed deleted this long, because Drive can hide files for a while, for example while a folder is restored from its trash. It's removed at the first sync after the wait.")
      .addDropdown((d) => {
        for (const [mins, label] of [[0, "Don't wait"], [5, "5 minutes"], [15, "15 minutes"], [60, "1 hour"]] as const) d.addOption(String(mins), label);
        d.setValue(String(s.driveDeleteWaitMinutes ?? 5)).onChange(async (v) => {
          s.driveDeleteWaitMinutes = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Sync soon after edits")
      .setDesc("While Obsidian is open, a sync starts this long after you stop editing, instead of waiting for the next auto-sync.")
      .addDropdown((d) => {
        for (const [secs, label] of [[0, "Off"], [10, "10 seconds"], [30, "30 seconds"], [60, "1 minute"], [300, "5 minutes"]] as const) d.addOption(String(secs), label);
        d.setValue(String(s.syncAfterEditsSeconds ?? 0)).onChange(async (v) => {
          s.syncAfterEditsSeconds = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Read only Drive changes")
      .setDesc(
        "Between full listings, a sync reads only what changed in Drive since the last one, which is much faster on big vaults. " +
          "Every Drive folder is still listed once a day, after any problem, when a folder changes, and for folders shared with you. " +
          "\"Sync now, listing every Drive folder\" in the command palette lists everything once."
      )
      .addToggle((t) =>
        t.setValue(s.readChangesOnly !== false).onChange(async (v) => {
          s.readChangesOnly = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("Sync deletions")
      .setDesc("Deleting a note on one side moves it to the trash on the other (Drive trash / Obsidian trash). Off = deleted files come back on next sync.")
      .addToggle((t) =>
        t.setValue(s.propagateDeletes).onChange(async (v) => {
          s.propagateDeletes = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("Deletion limit")
      .setDesc(
        "A sync that would delete more files than this (on this device and in Drive together), or delete everything on one side, deletes nothing and tells you. " +
          "Run \"Sync now, allowing deletions\" from the command palette to go ahead once. 0 = no limit."
      )
      .addText((t) =>
        t.setValue(String(s.maxDeletesPerSync)).onChange(async (v) => {
          s.maxDeletesPerSync = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("Sync notices")
      .setDesc("Which notices appear when a sync finishes. Errors, conflicts and restart requests always appear. Skipped and failed files are always listed in the last sync report.")
      .addDropdown((d) => {
        for (const [mode, label] of Object.entries(NOTICE_MODE_LABELS)) d.addOption(mode, label);
        d.setValue(s.notices).onChange(async (v) => {
          if (isNoticeMode(v)) s.notices = v;
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Max file size (MB)")
      .setDesc("Larger files are skipped (listed in the sync report). Keeps phones from running out of memory. 0 = no limit.")
      .addText((t) =>
        t.setValue(String(s.maxFileSizeMB)).onChange(async (v) => {
          s.maxFileSizeMB = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("Transfer chunk size (MiB)")
      .setDesc("Android downloads and uploads. Larger blocks reduce requests but use more memory. Applies to the next file transfer; smaller files use a single block.")
      .addDropdown((dropdown) => {
        for (const size of TRANSFER_CHUNK_OPTIONS_MIB) dropdown.addOption(String(size), String(size));
        dropdown.setValue(String(normalizeTransferChunkSizeMiB(s.transferChunkSizeMiB))).onChange(async (value) => {
          s.transferChunkSizeMiB = normalizeTransferChunkSizeMiB(Number(value));
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Files at once")
      .setDesc("How many files sync at the same time. More is faster on big vaults; 1 syncs one file at a time. Auto is 4 on desktop and 2 on iPhone and iPad. Android always syncs one at a time.")
      .addDropdown((dropdown) => {
        dropdown.addOption("0", "Auto");
        for (let n = 1; n <= MAX_FILES_AT_ONCE; n++) dropdown.addOption(String(n), String(n));
        const current = Math.floor(Number(s.filesAtOnce ?? 0));
        dropdown.setValue(String(current >= 1 && current <= MAX_FILES_AT_ONCE ? current : 0)).onChange(async (value) => {
          s.filesAtOnce = Math.max(0, Math.min(MAX_FILES_AT_ONCE, Math.floor(Number(value)) || 0));
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Exclude")
      .setDesc("Folder names (node_modules/, any depth), /Top/level/ paths, *.ext patterns, or file names. Excluded folders aren't scanned in Drive.")
      .addTextArea((t) => {
        t.inputEl.rows = 6;
        t.setValue(s.excludes).onChange(async (v) => {
          s.excludes = v;
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Reset sync state")
      .setDesc("Forgets what was synced. Next sync compares every file by content; nothing is deleted.")
      .addButton((b) =>
        b.setButtonText("Reset").onClick(async () => {
          this.plugin.state = {};
          this.plugin.pairStates = {};
          this.plugin.configState = {};
          await this.plugin.saveAll();
          new Notice("Sync state reset.");
        })
      );

    this.settingsSyncSection(containerEl);

    new Setting(containerEl).setName("Support").setHeading();

    new Setting(containerEl)
      .setName("Support GSync")
      .setDesc("GSync is free and open source. If it saves you a subscription, you can chip in to support development.")
      .addButton((b) =>
        b.setButtonText("Donate via PayPal").onClick(() => {
          window.open(DONATE_URL);
        })
      );
  }

  /** Description for a folder row, including this device's access from the last sync. */
  private folderDesc(text: string, pairId: string, remote: string): DocumentFragment {
    const frag = createFragment();
    if (text) frag.appendText(text);
    const access = this.plugin.access.get(pairId);
    const notes: string[] = [];
    if (access && !access.canEdit) notes.push("View only: Drive changes download here; edits on this device stay local.");
    const needsTeams = isSharedDrivePath(remote) && !this.plugin.isTeams();
    if (needsTeams) notes.push(TEAMS_NEEDED);
    for (const n of notes) {
      if (frag.childNodes.length) frag.createEl("br");
      frag.appendText(n);
    }
    if (needsTeams) appendTeamsLink(frag, this.plugin.teamsOffer());
    return frag;
  }

  /** The GSync Teams add-on adds a "manage access" button to each folder. */
  private addAccessButton(setting: Setting, remote: string) {
    const teams = this.plugin.teams;
    if (!teams || !remote) return;
    setting.addExtraButton((b) =>
      b.setIcon("users").setTooltip("Manage who can access this Drive folder (GSync Teams)").onClick(() => teams.manageAccess(remote))
    );
  }

  private settingsSyncSection(containerEl: HTMLElement) {
    const c = this.plugin.settings.configSync;
    new Setting(containerEl).setName("Plugins and preferences").setHeading();
    new Setting(containerEl)
      .setName("Sync settings and plugins")
      .setDesc(
        "Syncs the vault's config folder through the whole-vault Drive folder. Choose below which " +
          "settings, appearance and plugin data are included. The first time you turn this on, this device " +
          "takes the settings already in Drive. GSync's own settings and each device's window layout are " +
          "never synced. Restart Obsidian after changes arrive."
      )
      .addToggle((t) =>
        t.setValue(c.enabled).onChange(async (v) => {
          c.enabled = v;
          await this.plugin.saveAll();
          this.refresh();
        })
      );
    if (!c.enabled) return;
    const toggle = (key: "core" | "appearance" | "pluginList" | "plugins", name: string, desc: string) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addToggle((t) =>
          t.setValue(c[key]).onChange(async (v) => {
            c[key] = v;
            await this.plugin.saveAll();
          })
        );
    toggle("core", "Core settings and hotkeys", "Editor, files and links, hotkeys, core plugins and their options.");
    toggle("appearance", "Appearance", "Theme choice, installed themes and CSS snippets.");
    toggle("pluginList", "Enabled plugins list", "Which community plugins are turned on (community-plugins.json). Separate from the plugin files below, so a plugin can be shared but turned on only on some devices.");
    toggle("plugins", "Installed plugins", "The plugin folders themselves: each plugin's files and its settings. Off: no plugin folders sync.");
    new Setting(containerEl)
      .setName("Only sync these plugins")
      .setDesc("Optional. One plugin folder name per line. When this has names, installed plugins syncs only these folders; leave it empty to sync every plugin.")
      .addTextArea((t) => {
        t.inputEl.rows = 4;
        t.setPlaceholder("One plugin folder name per line").setValue(c.onlyPlugins).onChange(async (v) => {
          c.onlyPlugins = v;
          await this.plugin.saveAll();
        });
      });
    new Setting(containerEl)
      .setName("Keep these plugins separate")
      .setDesc("One plugin folder name per line (as in the config folder's plugins/ folder). These plugins, and whether they're turned on, stay separate on each device.")
      .addTextArea((t) => {
        t.inputEl.rows = 4;
        t.setPlaceholder("One per line, e.g. obsidian-git").setValue(c.excludedPlugins).onChange(async (v) => {
          c.excludedPlugins = v;
          await this.plugin.saveAll();
        });
      });
  }
}
