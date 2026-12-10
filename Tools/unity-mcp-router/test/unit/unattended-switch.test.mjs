import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

// The "Unity 무인 모드" app, compiled once and driven through its window-less
// arguments against a stand-in for unity-mcp-router-admin; its window's state
// handling is driven by test/fixtures/unattended-switch-driver.swift.
const SOURCE = fileURLToPath(new URL('../../scripts/unattended-switch.swift', import.meta.url));
const DRIVER = fileURLToPath(new URL('../fixtures/unattended-switch-driver.swift', import.meta.url));
const SWIFTC = ['swiftc', '-swift-version', '5', '-parse-as-library', '-Onone'];
const hasCompiler = process.platform === 'darwin' && existsSync('/usr/bin/xcrun')
  && spawnSync('/usr/bin/xcrun', ['--find', 'swiftc']).status === 0;
const skip = hasCompiler ? false : 'needs macOS with the Xcode command line tools';

let buildDir;
let binary;
before(() => {
  if (skip) return;
  buildDir = mkdtempSync(path.join(tmpdir(), 'unattended-switch-build-'));
  binary = path.join(buildDir, 'unattended-switch');
  const built = spawnSync('/usr/bin/xcrun', [...SWIFTC, '-o', binary, SOURCE], { encoding: 'utf8' });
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

// A stand-in that keeps state, for the driver: Refused is refused, Lost takes
// the switch but fails its answer, and Brief, Short and Late end by themselves.
// Files beside it steer it: `status-fails` makes a read answer as if the broker
// were not running, `status-hangs` holds a read until the file is gone and then
// fails it, and `omit` names a project that a read leaves out. Each line of
// calls.log starts with the time the command began.
const STATEFUL_ADMIN = String.raw`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const has = (file) => existsSync(path.join(here, file));
const args = process.argv.slice(2);
const say = (answer, code = 0) => {
  process.stdout.write(JSON.stringify(answer) + '\n');
  process.exitCode = code;
};
const offline = () => say({ ok: false, offline: true, livePid: null, message: 'connect ENOENT' }, 20);
appendFileSync(path.join(here, 'calls.log'), Date.now() + ' ' + args.join(' ') + '\n');
const stateFile = path.join(here, 'state.json');
const stored = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
const state = Object.fromEntries(Object.entries(stored)
  .filter(([, entry]) => entry.until == null || Date.parse(entry.until) > Date.now()));
const NAMES = ['Plain', 'Other', 'Refused', 'Lost', 'Brief', 'Short', 'Late'];
const LIVES = { Brief: 4000, Short: 10000, Late: 15000 };

if (args[0] === 'status') {
  if (has('status-hangs')) {
    for (let waited = 0; waited < 60000 && has('status-hangs'); waited += 50) await sleep(50);
    offline();
  } else if (has('status-fails')) {
    offline();
  } else {
    const omit = has('omit') ? readFileSync(path.join(here, 'omit'), 'utf8').trim() : null;
    say({ ok: true, command: 'status', result: {
      projects: NAMES.filter((name) => name !== omit)
        .map((name) => ({ name, unattended: state[name] ?? { enabled: false } })),
    } });
  }
} else {
  const [, action, name] = args;
  await sleep(200);
  if (name === 'Refused') {
    say({ ok: false, command: 'unattended', result: { code: 'UNATTENDED_PROJECT_NOT_CONFIGURED' } }, 3);
  } else {
    if (action === 'on') {
      const life = LIVES[name] ?? (args[3] === '--for-min' ? Number(args[4]) * 60000 : null);
      state[name] = {
        enabled: true,
        since: new Date().toISOString(),
        until: life == null ? null : new Date(Date.now() + life).toISOString(),
      };
    } else {
      delete state[name];
    }
    writeFileSync(stateFile, JSON.stringify(state));
    if (name === 'Lost') say({ ok: false, connected: true, message: 'the answer was lost' }, 21);
    else say({ ok: true, command: 'unattended', action, result: { project: name, unattended: state[name] ?? { enabled: false } } });
  }
}
`;

test('the window keeps its state right when answers fail, queue up or expire', { skip, timeout: 180_000 }, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'unattended-switch-board-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'admin.mjs'), STATEFUL_ADMIN);
  writeFileSync(path.join(root, 'admin'),
    `#!/bin/sh\nexec '${process.execPath}' "$(dirname "$0")/admin.mjs" "$@"\n`);
  chmodSync(path.join(root, 'admin'), 0o700);

  // The app's source without its entry point, so the driver can have its own.
  const source = readFileSync(SOURCE, 'utf8');
  const withoutEntry = source.replace('\n@main\nenum Entry {', '\nenum Entry {');
  assert.notEqual(withoutEntry, source);
  writeFileSync(path.join(root, 'app.swift'), withoutEntry);
  const driver = path.join(root, 'driver');
  const built = spawnSync('/usr/bin/xcrun', [...SWIFTC, '-o', driver, path.join(root, 'app.swift'), DRIVER],
    { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);

  const ran = spawnSync(driver, [root], { encoding: 'utf8', timeout: 150_000 });
  assert.equal(ran.status, 0, ran.stderr);
  const seen = JSON.parse(ran.stdout);
  assert.deepEqual(seen.filter((entry) => !entry.ok), []);
  assert.deepEqual(seen.map((entry) => entry.label), [
    'a read asked for during a read follows it',
    'a refusal survives a switch that was already queued',
    'a new switch takes the refusal off',
    'a lost answer is followed by a read of the real state',
    'a switch that failed is unconfirmed while the router cannot be read',
    'the next read settles it',
    'a read that does not list a row leaves it while its switch is under way',
    'a read that fails leaves the rows as they were',
    'a router that is down is not asked again before the next deadline',
    'a deadline that passed during a failed read gets one more read',
  ]);
});
