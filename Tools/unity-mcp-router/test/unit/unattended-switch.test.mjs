import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

// The "Unity 무인 모드" app, compiled once and driven through its window-less
// arguments against a stand-in for unity-mcp-router-admin.
const SOURCE = fileURLToPath(new URL('../../scripts/unattended-switch.swift', import.meta.url));
const hasCompiler = process.platform === 'darwin' && existsSync('/usr/bin/xcrun')
  && spawnSync('/usr/bin/xcrun', ['--find', 'swiftc']).status === 0;
const skip = hasCompiler ? false : 'needs macOS with the Xcode command line tools';

let buildDir;
let binary;
before(() => {
  if (skip) return;
  buildDir = mkdtempSync(path.join(tmpdir(), 'unattended-switch-build-'));
  binary = path.join(buildDir, 'unattended-switch');
  const built = spawnSync('/usr/bin/xcrun', [
    'swiftc', '-swift-version', '5', '-parse-as-library', '-Onone', '-o', binary, SOURCE,
  ], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
});
after(() => {
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

function fixture(t, statusText, statusExit = 0) {
  const root = mkdtempSync(path.join(tmpdir(), 'unattended-switch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const admin = path.join(root, 'admin.sh');
  writeFileSync(admin, [
    '#!/bin/sh',
    'printf \'%s\\n\' "$*" >> "$(dirname "$0")/calls.log"',
    'case "$1" in',
    `  status) cat "$(dirname "$0")/status.txt"; exit ${statusExit} ;;`,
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
  writeFileSync(path.join(root, 'status.txt'), statusText);
  // Labels are in the user's time zone; the test fixes one.
  const run = (...args) => spawnSync(binary, args, {
    encoding: 'utf8', env: { ...process.env, TZ: 'Asia/Seoul' },
  });
  const calls = () => (existsSync(path.join(root, 'calls.log'))
    ? readFileSync(path.join(root, 'calls.log'), 'utf8').trim().split('\n') : []);
  return { admin, run, calls };
}

const on = (until) => ({ enabled: true, since: '2026-12-10T10:00:00.000Z', until });
const STATUS = `${JSON.stringify({ ok: true, command: 'status', result: { projects: [
  { name: 'Alpha' },
  { name: 'Beta', unattended: on(null) },
  { name: 'Gamma', unattended: on('2026-12-10T20:06:46.715Z') },
  { name: 'Delta', unattended: on('2026-12-10T12:30:00.000Z') },
  { name: 'Epsilon', unattended: on('2026-12-12T20:06:00.000Z') },
  { name: 'Zeta', unattended: { enabled: false } },
  { name: 'bad name; rm -rf', unattended: on(null) },
  { name: '-flag', unattended: on(null) },
  { name: 'Beta' },
] } })}\n`;

test('the app lists projects with their state, the ones that are on first', { skip }, (t) => {
  const f = fixture(t, STATUS);
  // 20:00 on 10 December in Seoul.
  const listed = f.run('--list', f.admin, '--now', '2026-12-10T11:00:00.000Z');
  assert.equal(listed.status, 0, listed.stderr);
  const rows = JSON.parse(listed.stdout);
  assert.deepEqual(rows.map((row) => [row.name, row.enabled, row.detail]), [
    ['Beta', true, '끌 때까지'],
    ['Gamma', true, '내일 오전 5:06까지'],
    ['Delta', true, '오후 9:30까지'],
    ['Epsilon', true, '12/13 오전 5:06까지'],
    ['Alpha', false, ''],
    ['Zeta', false, ''],
  ]);
  assert.equal(rows[1].until, '2026-12-10T20:06:46.715Z');
  assert.equal(rows[0].until, null);
  assert.deepEqual(f.calls(), ['status --timeout-sec 10']);
});

test('the app runs only the on and off shapes of the admin command', { skip }, (t) => {
  const f = fixture(t, STATUS);
  const applied = f.run('--apply', f.admin, 'on-8h', 'Alpha', 'Gone', 'bad name; rm -rf', '-flag');
  assert.equal(applied.status, 0, applied.stderr);
  const outcome = JSON.parse(applied.stdout);
  assert.deepEqual(outcome.map((entry) => entry.ok), [true, false, false, false]);
  assert.equal(outcome[0].enabled, true);
  assert.match(outcome[1].message, /등록되지 않은 프로젝트/);

  for (const [action, expected] of [['on-12h', 'unattended on Alpha --for-min 720'],
    ['on-24h', 'unattended on Alpha --for-min 1440'],
    ['on', 'unattended on Alpha'], ['off', 'unattended off Alpha']]) {
    const result = f.run('--apply', f.admin, action, 'Alpha');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout)[0].enabled, action !== 'off');
    assert.equal(f.calls().at(-1), expected);
  }
  // A name the router would never give out is not passed on at all.
  assert.deepEqual(f.calls().slice(0, 2), ['unattended on Alpha --for-min 480', 'unattended on Gone --for-min 480']);
  assert.equal(f.calls().length, 6);
  assert.notEqual(f.run('--apply', f.admin, 'explode', 'Alpha').status, 0);
  assert.notEqual(f.run('--explode', f.admin).status, 0);
  assert.equal(f.calls().length, 6);
});

test('the app says so when the router cannot be read', { skip }, (t) => {
  const old = fixture(t, 'unity-mcp-admin: rejected command: status\n', 64);
  const refused = old.run('--list', old.admin);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /라우터 상태를 읽지 못했습니다/);
  assert.match(refused.stderr, /새 버전으로 설치/);

  const down = fixture(t, `${JSON.stringify({
    ok: false, offline: true, livePid: null, code: 'ENOENT', message: 'connect ENOENT broker-v2.sock',
  })}\n`, 20);
  const offline = down.run('--list', down.admin);
  assert.notEqual(offline.status, 0);
  assert.match(offline.stderr, /라우터가 실행 중이 아닙니다/);

  const missing = down.run('--list', path.join(path.dirname(down.admin), 'no-such-admin'));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /라우터 관리 명령을 실행하지 못했습니다/);
});
