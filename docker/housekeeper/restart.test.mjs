// node --test docker/housekeeper/restart.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OPERATOR_COOLDOWN_MS, pickGateway, projectOf, waitBeforeRestart } from './restart.mjs';

const c = (id, service, project) => ({ Id: id, Labels: { 'com.docker.compose.service': service, 'com.docker.compose.project': project } });

test('picks the gateway of its own project only', () => {
  const all = [c('1', 'api', 'homelab'), c('2', 'gateway', 'other'), c('3', 'gateway', 'homelab')];
  assert.equal(pickGateway(all, 'homelab').Id, '3');
  assert.equal(pickGateway([c('2', 'gateway', 'other')], 'homelab'), null);
});

test('without a project it takes a lone gateway and refuses to choose between two', () => {
  assert.equal(pickGateway([c('1', 'gateway', 'a')], null).Id, '1');
  assert.equal(pickGateway([c('1', 'gateway', 'a'), c('2', 'gateway', 'b')], null), null);
});

test('reads the project off its own container', () => {
  assert.equal(projectOf({ Config: { Labels: { 'com.docker.compose.project': 'homelab' } } }), 'homelab');
  assert.equal(projectOf(null), null);
});

test('a second press inside the cooldown waits', () => {
  assert.equal(waitBeforeRestart(null, 1000), 0);
  assert.equal(waitBeforeRestart(1000, 1000 + 30_000), OPERATOR_COOLDOWN_MS - 30_000);
  assert.equal(waitBeforeRestart(1000, 1000 + OPERATOR_COOLDOWN_MS), 0);
});
