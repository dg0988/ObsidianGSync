import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Setting as FakeSetting } from './obsidian';
import { DEFAULT_SETTINGS, GSyncSettings, GSyncSettingTab } from '../src/settings';
import { CREATED_TIMES_STOPPED_WARNING } from '../src/sync';

(globalThis as any).createFragment = () => ({ childNodes: [], appendText() {}, createEl: () => ({}) });

/** The settings tab, opened on a plugin that has these settings. */
function openTab(changes: Partial<GSyncSettings>) {
  const settings: GSyncSettings = { ...DEFAULT_SETTINGS, ...changes };
  const saved: GSyncSettings[] = [];
  const plugin = {
    settings,
    access: new Map(),
    prepareSignInLink: async () => undefined,
    teamsOffer: () => 'none',
    isTeams: () => false,
    saveAll: async () => { saved.push({ ...settings }); },
    sync: async () => undefined as void,
  };
  const tab = new GSyncSettingTab({} as any, plugin as any);
  tab.display();
  const row = (name: string) => {
    const rows = (tab.containerEl as any).rows as FakeSetting[];
    return rows.find((r) => r.name === name);
  };
  const createdTimesRow = () => row('Created times');
  return { settings, saved, plugin, row, createdTimesRow };
}

test('without a stop, the settings tab has no created-times row', () => {
  assert.equal(openTab({}).createdTimesRow(), undefined);
  assert.equal(openTab({ createdTimesStopped: false }).createdTimesRow(), undefined);
});

test('once created times are stopped, the settings tab has a "Send again" button', () => {
  const row = openTab({ createdTimesStopped: true }).createdTimesRow();
  assert.ok(row);
  assert.deepEqual(row.buttons.map((button) => button.text), ['Send again']);
});

test('"Send again" undoes the stop, saves it, and removes the row', async () => {
  const { settings, saved, createdTimesRow } = openTab({ createdTimesStopped: true });
  const row = createdTimesRow();
  assert.ok(row);
  await row.buttons[0].click();
  assert.equal(settings.createdTimesStopped, false);
  assert.deepEqual(saved.map((s) => s.createdTimesStopped), [false]);
  assert.equal(createdTimesRow(), undefined);
});

test('when "Sync now" stops created times, the row appears without reopening the settings tab', async () => {
  const { settings, plugin, row, createdTimesRow } = openTab({});
  plugin.sync = async () => { settings.createdTimesStopped = true; };
  await row('Sync now')!.buttons[0].click();
  assert.ok(createdTimesRow());
});

test('when "Send again" is pressed during a sync that then stops created times again, the row comes back', async () => {
  const { settings, plugin, row, createdTimesRow } = openTab({ createdTimesStopped: true });
  plugin.sync = async () => {
    await createdTimesRow()!.buttons[0].click();
    assert.equal(createdTimesRow(), undefined);
    settings.createdTimesStopped = true;
  };
  await row('Sync now')!.buttons[0].click();
  assert.ok(createdTimesRow());
});

test('the warning about the stop names the row and the button', () => {
  const row = openTab({ createdTimesStopped: true }).createdTimesRow();
  assert.ok(row);
  assert.ok(CREATED_TIMES_STOPPED_WARNING.includes(`"${row.name}"`));
  assert.ok(CREATED_TIMES_STOPPED_WARNING.includes(`"${row.buttons[0].text}"`));
});
