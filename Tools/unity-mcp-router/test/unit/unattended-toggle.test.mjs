import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// The "Unity 무인 모드" applet, driven through its dialog-free arguments
// against a stand-in for unity-mcp-router-admin.
const SCRIPT = fileURLToPath(new URL('../../scripts/unattended-toggle.jxa.js', import.meta.url));
const skip = process.platform !== 'darwin' || !existsSync('/usr/bin/osascript');

function fixture(t, statusLine) {
  const root = mkdtempSync(path.join(tmpdir(), 'unattended-toggle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const admin = path.join(root, 'admin.sh');
  writeFileSync(admin, [
    '#!/bin/sh',
    'printf \'%s\\n\' "$*" >> "$(dirname "$0")/calls.log"',
    'case "$1" in',
    `  status) cat "$(dirname "$0")/status.txt"; exit ${statusLine === null ? 64 : 0} ;;`,
    '  unattended)',
    '    if [ "$3" = Gone ]; then',
    '      printf \'%s\\n\' \'{"ok":false,"command":"unattended","result":{"code":"UNATTENDED_PROJECT_NOT_CONFIGURED"}}\'; exit 3',
    '    fi',
    '    if [ "$2" = on ]; then',
    '      printf \'{"ok":true,"result":{"project":"%s","unattended":{"enabled":true,"since":"2026-12-10T10:00:00.000Z","until":null}}}\\n\' "$3"',
    '    else',
    '      printf \'{"ok":true,"result":{"project":"%s","unattended":{"enabled":false}}}\\n\' "$3"',
    '    fi ;;',
    'esac',
    '',
  ].join('\n'));
  chmodSync(admin, 0o700);
  writeFileSync(path.join(root, 'status.txt'), statusLine ?? 'unity-mcp-admin: rejected command: status\n');
  const run = (...args) => spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', SCRIPT, ...args], { encoding: 'utf8' });
  const calls = () => (existsSync(path.join(root, 'calls.log'))
    ? readFileSync(path.join(root, 'calls.log'), 'utf8').trim().split('\n') : []);
  return { admin, run, calls };
}

const STATUS = `${JSON.stringify({ ok: true, command: 'status', result: { projects: [
  { name: 'Alpha' },
  { name: 'Beta', unattended: { enabled: true, since: '2026-12-10T10:00:00.000Z', until: null } },
  { name: 'bad name; rm -rf' },
] } })}\n`;

test('the applet lists projects with their state, the ones that are on first', { skip }, (t) => {
  const f = fixture(t, STATUS);
  const listed = f.run('--list', f.admin);
  assert.equal(listed.status, 0, listed.stderr);
  const rows = JSON.parse(listed.stdout);
  assert.deepEqual(rows.map((row) => row.label), ['🟢 Beta — 끌 때까지', '⚪️ Alpha']);
  assert.deepEqual(f.calls(), ['status --timeout-sec 10']);
});

test('the applet runs only the on and off shapes of the admin command', { skip }, (t) => {
  const f = fixture(t, STATUS);
  const on = f.run('--apply', f.admin, 'on-8h', 'Alpha', 'Gone', 'bad name; rm -rf');
  assert.equal(on.status, 0, on.stderr);
  const outcome = JSON.parse(on.stdout);
  assert.deepEqual(outcome.map((entry) => entry.ok), [true, false, false]);
  assert.equal(outcome[0].unattended.enabled, true);
  assert.match(outcome[1].message, /UNATTENDED_PROJECT_NOT_CONFIGURED/);

  for (const [action, expected] of [['on-12h', 'unattended on Alpha --for-min 720'],
    ['on', 'unattended on Alpha'], ['off', 'unattended off Alpha']]) {
    assert.equal(f.run('--apply', f.admin, action, 'Alpha').status, 0);
    assert.equal(f.calls().at(-1), expected);
  }
  // A name the router would never give out is not passed on at all.
  assert.deepEqual(f.calls().slice(0, 2), ['unattended on Alpha --for-min 480', 'unattended on Gone --for-min 480']);
  assert.equal(f.calls().length, 5);
  assert.notEqual(f.run('--apply', f.admin, 'explode', 'Alpha').status, 0);
});

test('the applet says so when the router cannot be read', { skip }, (t) => {
  const f = fixture(t, null);
  const listed = f.run('--list', f.admin);
  assert.notEqual(listed.status, 0);
  assert.match(listed.stderr, /라우터 상태를 읽지 못했습니다/);
});
