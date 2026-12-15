/**
 * Modified times travel between a device and Drive so every device can sort notes by when they
 * were last edited. Local times are milliseconds since 1970; Drive's `modifiedTime` is RFC 3339.
 * A time that cannot be right (not after 1970, or more than a day in the future, e.g. from a
 * device with a wrong clock) is dropped: the file then syncs as it did before, with "now".
 */

/** How far ahead of this device's clock a time may be (other devices' clocks drift a little). */
export const FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;

function plausible(ms: number, now: number): boolean {
  if (!Number.isFinite(ms)) return false;
  if (ms <= 0) return false;
  return ms <= now + FUTURE_TOLERANCE_MS;
}

/** A local modified time (ms) as Drive's modifiedTime, or undefined if there is no usable time. */
export function msToDriveTime(ms: number | undefined, now = Date.now()): string | undefined {
  if (ms === undefined) return undefined;
  if (!plausible(ms, now)) return undefined;
  return new Date(ms).toISOString();
}

/** Drive's modifiedTime as a local modified time (ms), or undefined if there is no usable time. */
export function driveTimeToMs(text: string | undefined, now = Date.now()): number | undefined {
  if (!text) return undefined;
  // Without a zone, Date.parse would read the time in this device's zone.
  if (!/(Z|[+-]\d\d:\d\d)$/.test(text)) return undefined;
  const ms = Date.parse(text);
  if (!plausible(ms, now)) return undefined;
  return ms;
}

/** Drive file metadata with `modifiedTime` added when there is one. */
export function withModifiedTime<T extends object>(metadata: T, modifiedTime?: string): T & { modifiedTime?: string } {
  if (!modifiedTime) return metadata;
  return { ...metadata, modifiedTime };
}

/**
 * Created times travel too, so every device can sort notes by when they were written. Drive's
 * own `createdTime` is when the Drive copy was made, so the local created time is kept in one
 * of the file's `properties` (key and value fit Drive's 124-byte limit). We assume properties
 * stay when the contents are replaced; if they do not, the next sync sends the time again.
 * The earliest created time wins: a copy, an import or a download can make a file look newer
 * than it is, never older.
 */
export const CREATED_TIME_PROPERTY = "gsyncCreatedTime";

/** Times closer than this count as the same (file systems store times at different precisions). */
export const TIME_SLACK_MS = 2000;

/**
 * Created times before this are placeholders, not real times: 1970-01-01 is Unix time 0, and
 * FAT file systems count from 1980-01-01 in local time (so up to a day off in UTC). Because the
 * earliest created time wins, one such placeholder would otherwise replace the real time on
 * every device for good.
 */
export const CREATED_TIME_FLOOR_MS = Date.UTC(1980, 0, 2);

/** A created time (ms) that can be used, or undefined (a placeholder, not a number, or far in the future). */
export function usableCreatedTime(ms: number | undefined, now = Date.now()): number | undefined {
  if (ms === undefined) return undefined;
  if (!plausible(ms, now)) return undefined;
  if (ms < CREATED_TIME_FLOOR_MS) return undefined;
  return ms;
}

/** The created time a Drive file carries, as the RFC 3339 text Drive holds (unchecked). */
export function remoteCreatedText(file: { properties?: Record<string, string> }): string | undefined {
  return file.properties?.[CREATED_TIME_PROPERTY];
}

/** The created time a Drive file carries, in ms, or undefined if there is no usable time. */
export function remoteCreatedTime(file: { properties?: Record<string, string> }, now = Date.now()): number | undefined {
  return usableCreatedTime(driveTimeToMs(remoteCreatedText(file), now), now);
}

/** The earlier of two times; a missing one is ignored. */
export function earliest(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/** `a` is earlier than `b` by more than the slack (a missing `b` counts as later). */
export function clearlyEarlier(a: number, b: number | undefined): boolean {
  if (b === undefined) return true;
  return a < b - TIME_SLACK_MS;
}

/** Drive file metadata with the modified time and the created-time property, when there are. */
export function withTimes<T extends object>(metadata: T, modifiedTime?: string, createdTime?: string): T & { modifiedTime?: string; properties?: Record<string, string> } {
  const out = withModifiedTime(metadata, modifiedTime);
  if (!createdTime) return out;
  return { ...out, properties: { [CREATED_TIME_PROPERTY]: createdTime } };
}
