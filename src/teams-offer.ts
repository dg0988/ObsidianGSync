import type { App } from "obsidian";

/** Community plugin id of the GSync Teams add-on. */
export const TEAMS_PLUGIN_ID = "gsync-teams";
/** The GSync Teams page: what it does, prices, and how to install it. */
export const TEAMS_URL = "https://idcomm.tech/gsync-teams";
/** Shown when a folder is in a Shared Drive and GSync Teams isn't active. */
export const TEAMS_NEEDED = "Folders in Shared Drives need the GSync Teams add-on.";

/**
 * What to offer next to a "needs GSync Teams" message:
 * nothing once Teams is active, how to finish setup when it's installed but not active,
 * and a link to get it otherwise.
 */
export type TeamsOffer = "none" | "activate" | "get";

export function teamsOffer(active: boolean, installed: boolean): TeamsOffer {
  if (active) return "none";
  return installed ? "activate" : "get";
}

/** Whether the GSync Teams plugin is installed in this vault, turned on or not. */
export function isTeamsInstalled(app: App): boolean {
  const plugins = (app as unknown as { plugins?: { manifests?: Record<string, unknown> } }).plugins;
  return !!plugins?.manifests?.[TEAMS_PLUGIN_ID];
}

/** Adds the offer after a "needs GSync Teams" message. Adds nothing once Teams is active. */
export function appendTeamsLink(el: DocumentFragment | HTMLElement, offer: TeamsOffer) {
  if (offer === "none") return;
  if (offer === "activate") el.appendText(" Turn on GSync Teams in Community plugins and activate its license in its settings.");
  el.appendText(" ");
  el.createEl("a", { text: offer === "get" ? "Get GSync Teams" : "Get a license", href: TEAMS_URL });
}
