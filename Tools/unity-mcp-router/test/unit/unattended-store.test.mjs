import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UnattendedStore } from '../../lib/unattended-store.mjs';

async function directory(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'unattended-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('unattended mode survives a reopen and is written privately', async (t) => {
  const file = path.join(await directory(t), 'unattended-projects.json');
  const store = await UnattendedStore.open(file);
  assert.equal(store.loadError, null);
  assert.equal(store.get('project-a'), null);

  const entry = await store.set('project-a', { projectName: 'A' }, 1_000);
  assert.deepEqual(entry, { projectName: 'A', since: 1_000, until: null });
  await store.set('project-b', { projectName: 'B', until: 9_000 }, 2_000);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(path.dirname(file)), ['unattended-projects.json']);

  const reopened = await UnattendedStore.open(file);
  assert.deepEqual(reopened.get('project-a', 5_000), { projectName: 'A', since: 1_000, until: null });
  assert.deepEqual(reopened.get('project-b', 5_000), { projectName: 'B', since: 2_000, until: 9_000 });

  await reopened.clear('project-a');
  assert.equal((await UnattendedStore.open(file)).get('project-a', 5_000), null);
});

test('a timed entry stops counting at its end and is dropped by the next write', async (t) => {
  const file = path.join(await directory(t), 'unattended-projects.json');
  const store = await UnattendedStore.open(file);
  await store.set('project-a', { projectName: 'A', until: 5_000 }, 1_000);
  assert.ok(store.get('project-a', 4_999));
  assert.equal(store.get('project-a', 5_000), null);

  await store.set('project-b', { projectName: 'B' }, 6_000);
  const written = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(written.projects), ['project-b']);
});

test('a file that cannot be read as the store turns nothing on', async (t) => {
  const root = await directory(t);
  for (const [name, text] of [
    ['not-json', '{'],
    ['wrong-version', JSON.stringify({ version: 2, projects: {} })],
    ['bad-entry', JSON.stringify({ version: 1, projects: { 'project-a': { projectName: 'A' } } })],
  ]) {
    const file = path.join(root, `${name}.json`);
    await writeFile(file, text);
    const store = await UnattendedStore.open(file);
    assert.match(store.loadError, /unattended store ignored/, name);
    assert.equal(store.get('project-a'), null, name);
  }
});

test('a change that cannot be written is not made', async (t) => {
  const root = await directory(t);
  const store = await UnattendedStore.open(path.join(root, 'missing-directory', 'unattended-projects.json'));
  assert.equal(store.loadError, null);
  await assert.rejects(store.set('project-a', { projectName: 'A' }));
  assert.equal(store.get('project-a'), null);
  await assert.rejects(store.set('project-a', { projectName: '' }));

  const memory = UnattendedStore.memory();
  await memory.set('project-a', { projectName: 'A' });
  assert.ok(memory.get('project-a'));
});
