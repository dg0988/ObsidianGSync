import type { ConfigReportItem, ConfigSyncResult } from "./config-sync";

/** What the last sync did, kept in memory so "Show last sync report" can explain it. */
export interface SyncReport {
  finishedAt: Date;
  /** Note sync: files over the size limit, and files that failed with their error. */
  notes: { skipped: string[]; errors: string[] };
  /** Settings sync, or null when it is turned off or didn't run. */
  settings: ConfigSyncResult | null;
  /** Why settings sync didn't run, when it was turned on. */
  settingsNotRun?: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One line for the notice at the end of settings sync. */
export function settingsSummary(c: ConfigSyncResult): string {
  const failed = c.items.filter((i) => i.outcome === "failed").length;
  const parts = [`${plural(c.checked, "file")} checked`];
  if (c.downloaded) parts.push(`↓${c.downloaded}`);
  if (c.uploaded) parts.push(`↑${c.uploaded}`);
  if (c.deleted) parts.push(`🗑${c.deleted}`);
  if (c.skipped.length) parts.push(`${c.skipped.length} skipped`);
  if (failed) parts.push(`${failed} failed`);
  return `GSync: settings and plugins finished. ${parts.join(", ")}.`;
}

/** Whether the end-of-sync settings notice has anything worth showing. */
export function settingsNeedAttention(c: ConfigSyncResult): boolean {
  return c.skipped.length > 0 || c.items.some((i) => i.outcome === "failed");
}

export interface ReportSection {
  title: string;
  lines: string[];
}

const line = (i: ConfigReportItem) => (i.reason ? `${i.path}: ${i.reason}` : i.path);

/** The report as titled sections of plain lines, for the report window. Empty sections are left out. */
export function reportSections(r: SyncReport): ReportSection[] {
  const out: ReportSection[] = [];
  const add = (title: string, lines: string[]) => {
    if (lines.length) out.push({ title, lines });
  };
  const c = r.settings;
  if (c) {
    const by = (o: ConfigReportItem["outcome"][]) => c.items.filter((i) => o.includes(i.outcome));
    add("Settings and plugins: failed", by(["failed"]).map(line));
    add("Settings and plugins: skipped", by(["skipped"]).map(line));
    add(
      "Settings and plugins: synced",
      by(["downloaded", "uploaded", "deleted here", "moved to Drive trash"]).map((i) => `${i.outcome}: ${line(i)}`)
    );
    add("Settings and plugins: not synced by your settings", by(["not synced"]).map(line));
    if (!c.items.some((i) => i.outcome !== "not synced")) add("Settings and plugins", [`Up to date. ${plural(c.checked, "file")} checked.`]);
  } else if (r.settingsNotRun) {
    add("Settings and plugins", [r.settingsNotRun]);
  }
  add("Notes: failed", r.notes.errors);
  add("Notes: skipped (over the file size limit)", r.notes.skipped);
  return out;
}
