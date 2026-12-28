import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactNotice, isNoticeMode, SyncOutcome } from '../src/sync-report';

const quietRun: SyncOutcome = { summary: 'up to date', changed: false, skipped: 18, settings: null, readOnlyKept: 0 };

test('issues 16 and 18: auto-sync with only the same skipped files shows nothing in compact or errors mode', () => {
  assert.equal(compactNotice(quietRun, 'compact', true), null);
  assert.equal(compactNotice(quietRun, 'errors', true), null);
});

test('compact mode gives one line with counts instead of file lists', () => {
  const o: SyncOutcome = { ...quietRun, summary: '↑2 ↓1', changed: true, readOnlyKept: 1 };
  assert.equal(compactNotice(o, 'compact', true), 'GSync: ↑2 ↓1 · 18 skipped · 1 kept on this device');
  assert.equal(compactNotice(o, 'errors', true), null, 'errors-only stays silent on auto-sync');
});

test('a sync started by hand always gets the one line, also in errors-only mode', () => {
  assert.equal(compactNotice(quietRun, 'errors', false), 'GSync: up to date · 18 skipped');
  assert.equal(compactNotice({ ...quietRun, skipped: 0 }, 'compact', false), 'GSync: up to date');
});

test('settings changes and settings skips are counted in the line', () => {
  const settings = { uploaded: 1, downloaded: 2, deleted: 0, errors: [], skipped: ['.obsidian/plugins/big/main.js'], items: [], checked: 40, needsRestart: false };
  assert.equal(compactNotice({ ...quietRun, settings }, 'compact', true), 'GSync: up to date · settings ↓2 ↑1 · 19 skipped');
});

test('notice modes accept only the three known values', () => {
  assert.ok(isNoticeMode('compact'));
  assert.ok(!isNoticeMode('loud'));
  assert.ok(!isNoticeMode(undefined));
});
