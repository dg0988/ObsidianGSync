import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { App } from 'obsidian';
import { isTeamsInstalled, TEAMS_PLUGIN_ID, TEAMS_URL, teamsOffer } from '../src/teams-offer';

test('teamsOffer: nothing once Teams is active, setup when installed, a link otherwise', () => {
  assert.equal(teamsOffer(true, true), 'none');
  assert.equal(teamsOffer(true, false), 'none');
  assert.equal(teamsOffer(false, true), 'activate');
  assert.equal(teamsOffer(false, false), 'get');
});

test('isTeamsInstalled reads the installed plugin manifests', () => {
  const app = (manifests?: Record<string, unknown>) => ({ plugins: manifests ? { manifests } : undefined }) as unknown as App;
  assert.equal(isTeamsInstalled(app({ [TEAMS_PLUGIN_ID]: { id: TEAMS_PLUGIN_ID } })), true);
  assert.equal(isTeamsInstalled(app({ gsync: { id: 'gsync' } })), false);
  assert.equal(isTeamsInstalled(app()), false);
});

test('the Teams link is an https page', () => {
  assert.match(TEAMS_URL, /^https:\/\//);
});
