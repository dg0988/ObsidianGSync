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
