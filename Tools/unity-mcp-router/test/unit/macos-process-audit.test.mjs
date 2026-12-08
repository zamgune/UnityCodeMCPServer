import assert from 'node:assert/strict';
import test from 'node:test';

import {
  auditProcessTable,
  auditSystemProcesses,
  listProcesses,
  parseProcessTable,
} from '../../lib/macos-process-audit.mjs';

test('bounds the process-table child with a hard timeout and SIGKILL', async () => {
  let invocation = null;
  const rows = await listProcesses({
    timeoutMs: 321,
    execFileImpl(file, args, options, callback) {
      invocation = { file, args, options };
      callback(null, '  10  1 node /installed/broker-daemon.mjs\n');
    },
  });
  assert.equal(invocation.file, '/bin/ps');
  assert.deepEqual(invocation.args, ['-axo', 'pid=,ppid=,command=']);
  assert.equal(invocation.options.timeout, 321);
  assert.equal(invocation.options.killSignal, 'SIGKILL');
  assert(invocation.options.maxBuffer >= 1024 * 1024);
  assert.deepEqual(rows, [{ pid: 10, ppid: 1, command: 'node /installed/broker-daemon.mjs' }]);
});

test('fails closed when the bounded process-table read times out', async () => {
  const result = await auditSystemProcesses({}, {
    listProcessesImpl: async () => {
      const error = new Error('process audit timed out');
      error.killed = true;
      throw error;
    },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.editors, []);
  assert.deepEqual(result.beeBackends, []);
  assert(result.findings.some((finding) =>
    finding.kind === 'process_audit_failed' && finding.message === 'process audit timed out'));
});

test('parses ps output and detects unmanaged direct/legacy MCP processes', () => {
  const rows = parseProcessTable(`
  10  1 node /installed/broker-daemon.mjs --config /c
  20 10 /Users/u/.unity/bin/unity mcp --project-path /ProjectA
  21  1 /Users/u/.unity/bin/unity mcp --project-path /ProjectB
  30  1 node /old/unity-mcp-router.mjs --default A
  `);
  const result = auditProcessTable(rows, { brokerPid: 10, childPids: [20], adapterPids: [] });
  assert.equal(result.ok, false);
  assert(result.findings.some((finding) => finding.kind === 'direct_unmanaged_unity_mcp' && finding.pid === 21));
  assert(result.findings.some((finding) => finding.kind === 'legacy_or_unattached_adapter' && finding.pid === 30));
  assert(!result.findings.some((finding) => finding.pid === 20));
});

test('detects duplicate project Editors and configured seat overflow', () => {
  const rows = parseProcessTable(`
  100 1 /Applications/Unity/Hub/Editor/6000.3.13f1/Unity.app/Contents/MacOS/Unity -projectPath /ProjectA
  101 1 /Applications/Unity/Hub/Editor/6000.3.13f1/Unity.app/Contents/MacOS/Unity -projectPath "/ProjectA"
  `);
  const result = auditProcessTable(rows, { configuredProjectPaths: ['/ProjectA'], maxConcurrentEditors: 1 });
  assert(result.findings.some((finding) => finding.kind === 'duplicate_project_editor'));
  assert(result.findings.some((finding) => finding.kind === 'editor_seat_limit_exceeded'));
});

test('does not count AssetImportWorker helper processes as additional Editors', () => {
  const rows = parseProcessTable(`
  100 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -projectpath /ProjectA -useHub
  101 100 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -adb2 -batchMode -name AssetImportWorker0 -projectPath /ProjectA -name AssetImport
  102 100 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -adb2 -batchMode -name AssetImportWorker1 -projectPath /ProjectA -name AssetImport
  `);
  const result = auditProcessTable(rows, {
    configuredProjectPaths: ['/ProjectA'],
    maxConcurrentEditors: 1,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.editors, [{ pid: 100, projectPath: '/ProjectA' }]);
});

test('allows multiple bee backends owned by one Editor session', () => {
  const rows = parseProcessTable(`
  100 1 /Applications/Unity/Hub/Editor/6000.5.9f1/Unity.app/Contents/MacOS/Unity -projectPath /ProjectA
  101 100 /Applications/Unity/Hub/Editor/6000.5.9f1/Unity.app/Contents/MacOS/Unity -adb2 -batchMode -name AssetImportWorker0 -projectPath /ProjectA
  201 100 /Applications/Unity/Hub/Editor/6000.5.9f1/Unity.app/Contents/Tools/bee_backend --profile main
  202 101 /Applications/Unity/Hub/Editor/6000.5.9f1/Unity.app/Contents/Tools/bee_backend --profile worker
  `);
  const result = auditProcessTable(rows, {
    configuredProjectPaths: ['/ProjectA'],
    maxConcurrentEditors: 1,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.beeBackends, [
    { pid: 201, ppid: 100, editorPid: 100 },
    { pid: 202, ppid: 101, editorPid: 100 },
  ]);
});

test('fails closed for orphaned or cross-Editor bee backends', () => {
  const orphaned = auditProcessTable(parseProcessTable(`
  201 1 /Applications/Unity/Hub/Editor/6000.5.9f1/Unity.app/Contents/Tools/bee_backend --profile stale
  `));
  assert.equal(orphaned.ok, false);
  assert(orphaned.findings.some((finding) =>
    finding.kind === 'orphaned_bee_backend' && finding.pids.includes(201)));

  const crossEditor = auditProcessTable(parseProcessTable(`
  100 1 /Applications/Unity/Hub/Editor/6000.5.9f1/Unity.app/Contents/MacOS/Unity -projectPath /ProjectA
  110 1 /Applications/Unity/Hub/Editor/6000.5.9f1/Unity.app/Contents/MacOS/Unity -projectPath /ProjectB
  201 100 /Applications/Unity/Hub/Editor/6000.5.9f1/Unity.app/Contents/Tools/bee_backend --profile a
  202 110 /Applications/Unity/Hub/Editor/6000.5.9f1/Unity.app/Contents/Tools/bee_backend --profile b
  `), {
    configuredProjectPaths: ['/ProjectA', '/ProjectB'],
    maxConcurrentEditors: 2,
  });
  assert.equal(crossEditor.ok, false);
  assert(crossEditor.findings.some((finding) =>
    finding.kind === 'bee_backend_multiple_editor_sessions'
      && finding.editorPids.length === 2));
});

test('fails closed on non-canonical or unknown Editor project paths even with two seats', () => {
  const rows = parseProcessTable(`
  110 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -projectPath /CanonicalProject
  111 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -projectPath /SymlinkAlias
  `);
  const result = auditProcessTable(rows, {
    configuredProjectPaths: ['/CanonicalProject'],
    maxConcurrentEditors: 2,
  });
  assert.equal(result.ok, false);
  assert(result.findings.some((finding) =>
    finding.kind === 'unconfigured_editor' && finding.pid === 111 && finding.severity === 'error'));

  const unknown = auditProcessTable(parseProcessTable(`
  112 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -useHub
  `), { configuredProjectPaths: ['/CanonicalProject'], maxConcurrentEditors: 2 });
  assert.equal(unknown.ok, false);
  assert(unknown.findings.some((finding) =>
    finding.kind === 'editor_project_unknown' && finding.pid === 112 && finding.severity === 'error'));
});

test('never resolves a relative Editor project path against the broker working directory', () => {
  const result = auditProcessTable(parseProcessTable(`
  113 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -projectPath .
  `), { configuredProjectPaths: [process.cwd()], maxConcurrentEditors: 1 });
  assert.equal(result.ok, false);
  assert.deepEqual(result.editors, [{ pid: 113, projectPath: null }]);
  assert.deepEqual(result.findings, [{
    severity: 'error',
    kind: 'editor_project_unknown',
    pid: 113,
    projectPathArgument: '.',
  }]);
});

test('keeps batchmode Unity runs out of the routable Editor list', () => {
  const rows = parseProcessTable(`
  100 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -projectpath /ProjectA -useHub
  120 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -batchmode -nographics -projectPath . -runTests
  121 120 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/Tools/bee_backend --profile batch
  `);

  const singleSeat = auditProcessTable(rows, {
    configuredProjectPaths: ['/ProjectA', '/ProjectB'],
    maxConcurrentEditors: 1,
  });
  assert.deepEqual(singleSeat.editors, [{ pid: 100, projectPath: '/ProjectA' }]);
  assert.deepEqual(singleSeat.batchProcesses, [{ pid: 120, projectPath: null, projectPathArgument: '.' }]);
  assert.deepEqual(singleSeat.beeBackends, [{ pid: 121, ppid: 120, editorPid: null, batchPid: 120 }]);
  assert(singleSeat.findings.some((finding) =>
    finding.kind === 'batchmode_unity_process' && finding.pid === 120 && finding.severity === 'warning'));
  // The batch run is neither an unknown/unconfigured Editor nor an orphaned
  // compiler. It is only one more Unity instance against the seat total.
  assert.deepEqual(
    singleSeat.findings.filter((finding) => finding.severity === 'error').map((finding) => finding.kind),
    ['editor_seat_limit_exceeded'],
  );
  assert.deepEqual(singleSeat.findings.find((finding) => finding.kind === 'editor_seat_limit_exceeded'), {
    severity: 'error',
    kind: 'editor_seat_limit_exceeded',
    editorCount: 2,
    interactiveEditorCount: 1,
    batchCount: 1,
    routableEditorCount: 1,
    maxConcurrentEditors: 1,
    pids: [100, 120],
  });

  const twoSeats = auditProcessTable(rows, {
    configuredProjectPaths: ['/ProjectA', '/ProjectB'],
    maxConcurrentEditors: 2,
  });
  assert.equal(twoSeats.ok, true);
  assert.deepEqual(twoSeats.editors, [{ pid: 100, projectPath: '/ProjectA' }]);
});

test('a batchmode compile next to an Editor compile is still two compile sessions', () => {
  const unity = '/Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents';
  const both = auditProcessTable(parseProcessTable(`
  100 1 ${unity}/MacOS/Unity -projectpath /ProjectA -useHub
  101 100 ${unity}/Tools/bee_backend --profile editor
  120 1 ${unity}/MacOS/Unity -batchmode -nographics -projectPath /ProjectB -runTests
  121 120 ${unity}/Tools/bee_backend --profile batch
  `), { configuredProjectPaths: ['/ProjectA', '/ProjectB'], maxConcurrentEditors: 2 });
  assert.equal(both.ok, false);
  assert.deepEqual(both.findings.find((finding) => finding.kind === 'bee_backend_multiple_editor_sessions'), {
    severity: 'error',
    kind: 'bee_backend_multiple_editor_sessions',
    editorPids: [100, 120],
    pids: [101, 121],
  });
  assert.deepEqual(both.editors, [{ pid: 100, projectPath: '/ProjectA' }]);

  // A batch run compiling on its own is one session and stays clean.
  const batchOnly = auditProcessTable(parseProcessTable(`
  100 1 ${unity}/MacOS/Unity -projectpath /ProjectA -useHub
  120 1 ${unity}/MacOS/Unity -batchmode -nographics -projectPath /ProjectB -runTests
  121 120 ${unity}/Tools/bee_backend --profile batch
  122 120 ${unity}/Tools/bee_backend --profile batch-2
  `), { configuredProjectPaths: ['/ProjectA', '/ProjectB'], maxConcurrentEditors: 2 });
  assert.equal(batchOnly.ok, true);
});

test('a project path with whitespace is not mistaken for the configured project it starts with', () => {
  const unity = '/Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity';
  const options = { configuredProjectPaths: ['/Work/Game', '/Work/Game B'], maxConcurrentEditors: 2 };

  // `ps` prints the arguments unquoted, so the longer project arrives as two words.
  const longer = auditProcessTable(parseProcessTable(`
  100 1 ${unity} -projectpath /Work/Game B -useHub -hubIPC
  `), options);
  assert.equal(longer.ok, true);
  assert.deepEqual(longer.editors, [{ pid: 100, projectPath: '/Work/Game B' }]);

  const shorter = auditProcessTable(parseProcessTable(`
  100 1 ${unity} -projectpath /Work/Game -useHub -hubIPC
  `), options);
  assert.deepEqual(shorter.editors, [{ pid: 100, projectPath: '/Work/Game' }]);

  const bothOpen = auditProcessTable(parseProcessTable(`
  100 1 ${unity} -projectpath /Work/Game -useHub
  110 1 ${unity} -projectPath /Work/Game B
  120 1 ${unity} -batchmode -projectPath=/Work/Game B
  `), { ...options, maxConcurrentEditors: 3 });
  assert.deepEqual(bothOpen.editors, [
    { pid: 100, projectPath: '/Work/Game' },
    { pid: 110, projectPath: '/Work/Game B' },
  ]);
  assert.deepEqual(bothOpen.batchProcesses, [{ pid: 120, projectPath: '/Work/Game B' }]);
  assert.equal(bothOpen.findings.some((finding) => finding.kind === 'duplicate_project_editor'), false);

  // A trailing slash names the same directory and must not fall back to the shorter project.
  const trailingSlash = auditProcessTable(parseProcessTable(`
  100 1 ${unity} -projectpath /Work/Game B/ -useHub
  110 1 ${unity} -projectPath /Work/Game/
  `), options);
  assert.equal(trailingSlash.ok, true);
  assert.deepEqual(trailingSlash.editors, [
    { pid: 100, projectPath: '/Work/Game B' },
    { pid: 110, projectPath: '/Work/Game' },
  ]);

  const read = (spelling, configuredProjectPaths) => auditProcessTable(parseProcessTable(`
  100 1 ${unity} -projectpath ${spelling}
  `), { configuredProjectPaths, maxConcurrentEditors: 2 });
  const three = ['/Work/Game', '/Work/Game B', '/Work/Game B Two'];

  // Other spellings of the longer project still resolve to it.
  for (const spelling of ['/Work//Game B -useHub', '/Work/Game/../Game B -useHub', '/Work/Game B']) {
    assert.deepEqual(read(spelling, three).editors, [{ pid: 100, projectPath: '/Work/Game B' }], spelling);
  }

  // The longer project followed by a word that is not a flag fits neither project cleanly.
  const trailingWord = read('/Work/Game B extra -useHub', three);
  assert.equal(trailingWord.ok, false);
  assert.deepEqual(trailingWord.editors, [{ pid: 100, projectPath: null }]);
  assert(trailingWord.findings.some((finding) => finding.kind === 'editor_project_unknown'));

  // A project whose name continues with a flag-like word cannot be told from
  // its shorter sibling launched with that flag: unknown, whatever the spelling.
  for (const spelling of ['/Work/Game -Beta -useHub', '/Work//Game -Beta -useHub', '/Work/Game -Beta']) {
    const flagLike = read(spelling, ['/Work/Game', '/Work/Game -Beta']);
    assert.equal(flagLike.ok, false, spelling);
    assert.deepEqual(flagLike.editors, [{ pid: 100, projectPath: null }], spelling);
  }

  // A path may end with whitespace of its own. Two readings fit, so it is unknown.
  assert.deepEqual(read('/Work/Game  -useHub', ['/Work/Game', '/Work/Game ']).editors,
    [{ pid: 100, projectPath: null }]);
  // A doubled separator alone changes nothing for ordinary names.
  assert.deepEqual(read('/Work/Game  -useHub', three).editors, [{ pid: 100, projectPath: '/Work/Game' }]);

  // A spelling that resolves to another configured project only far down the line.
  const numbers = (count) => Array.from({ length: count }, (_, index) => index + 1).join(' ');
  assert.deepEqual(read(`/Work/A -x ${numbers(63)}/../B -useHub`, ['/Work/A', '/Work/B']).editors,
    [{ pid: 100, projectPath: null }]);
  // Beyond the cuts that are examined nothing is guessed.
  assert.deepEqual(read(`/Work/A -x ${numbers(400)}/../B -useHub`, ['/Work/A', '/Work/B']).editors,
    [{ pid: 100, projectPath: null }]);
  assert.deepEqual(read(`/Work/A -x ${numbers(400)} -useHub`, ['/Work/A', '/Work/B']).editors,
    [{ pid: 100, projectPath: null }]);

  // An ordinary launch stays readable even next to flag-like project names.
  const withLogFile = read('/Work/Game -logFile /tmp/game.log -useHub',
    ['/Work/Game', '/Work/Game -logFile', '/Work/Game -logFile Backup']);
  assert.equal(withLogFile.ok, true);
  assert.deepEqual(withLogFile.editors, [{ pid: 100, projectPath: '/Work/Game' }]);

  // A path that is not configured keeps the old first-word reading and fails closed.
  const unknownSibling = auditProcessTable(parseProcessTable(`
  100 1 ${unity} -projectpath /Other/My Project -useHub
  `), options);
  assert.equal(unknownSibling.ok, false);
  assert(unknownSibling.findings.some((finding) =>
    finding.kind === 'unconfigured_editor' && finding.projectPath === '/Other/My'));
});

test('an open configured project is read as itself or as unknown, never as another configured project', () => {
  const unity = '/Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity';
  const names = ['Game', 'Game B', 'Game B Two', 'Game -Beta', 'Game -logFile', 'Game -logFile Backup', 'Game '];
  const spellings = [
    (name) => `/Work/${name}`,
    (name) => `/Work/${name}/`,
    (name) => `/Work//${name}`,
  ];
  // What Unity appends after the project path starts with a flag, or is nothing.
  const decoy = ' -logFile /tmp/x -projectPath /Work/Game B -useHub';
  const tails = ['', ' -useHub -hubIPC', ' -logFile /tmp/editor.log -useHub', ' -Beta', ' -executeMethod Build.Run -quit',
    ' -logFile /tmp/-projectPath=/Work/Game -useHub', decoy];
  let checked = 0;
  for (let mask = 1; mask < 2 ** names.length; mask += 1) {
    const configuredNames = names.filter((_, index) => mask & (2 ** index));
    if (configuredNames.length > 3) continue;
    const configuredProjectPaths = configuredNames.map((name) => `/Work/${name}`);
    const plainNames = configuredNames.every((name) => !name.includes(' -') && name === name.trim());
    for (const name of configuredNames) {
      for (const spell of spellings) {
        for (const tail of tails) {
          const line = `100 1 ${unity} -projectpath ${spell(name)}${tail}`;
          const { editors } = auditProcessTable(parseProcessTable(line), { configuredProjectPaths, maxConcurrentEditors: 3 });
          const context = `${JSON.stringify(configuredProjectPaths)} <- ${line}`;
          assert.equal(editors.length, 1, context);
          const expected = `/Work/${name}`;
          assert(editors[0].projectPath === expected || editors[0].projectPath === null, context);
          // Ordinary names (no " -", no outer whitespace) are never ambiguous,
          // unless another argument spells a whole project flag of its own.
          if (plainNames && tail !== decoy) assert.equal(editors[0].projectPath, expected, context);
          checked += 1;
        }
      }
    }
  }
  assert(checked > 500);
});

test('project flag text inside another argument does not decide the project', () => {
  const unity = '/Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity';
  const read = (args) => auditProcessTable(parseProcessTable(`100 1 ${unity} ${args}`),
    { configuredProjectPaths: ['/Work/A', '/Work/B'], maxConcurrentEditors: 2 }).editors;

  // In the middle of a word it is not an argument at all.
  assert.deepEqual(read('-logFile /tmp/-projectPath=/Work/B -projectPath /Work/A -useHub'),
    [{ pid: 100, projectPath: '/Work/A' }]);
  // A value with whitespace can spell a whole flag. `ps` cannot show which
  // occurrence is real, so readings that disagree mean unknown.
  assert.deepEqual(read('-logFile /tmp/x -projectPath /Work/B -projectPath /Work/A -useHub'),
    [{ pid: 100, projectPath: null }]);
  assert.deepEqual(read('-projectPath /Work/A -logFile /tmp/x -projectPath /Work/B'),
    [{ pid: 100, projectPath: null }]);
  // Occurrences that agree are fine.
  assert.deepEqual(read('-projectPath /Work/A -projectPath=/Work/A/ -useHub'),
    [{ pid: 100, projectPath: '/Work/A' }]);
});

test('a batchmode run started by an Editor owns its own compiler', () => {
  const unity = '/Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents';
  const nested = auditProcessTable(parseProcessTable(`
  100 1 ${unity}/MacOS/Unity -projectpath /ProjectA -useHub
  101 100 ${unity}/Tools/bee_backend --profile editor
  120 100 ${unity}/MacOS/Unity -batchmode -nographics -projectPath /ProjectB -runTests
  121 120 ${unity}/Tools/bee_backend --profile batch
  `), { configuredProjectPaths: ['/ProjectA', '/ProjectB'], maxConcurrentEditors: 2 });
  assert.deepEqual(nested.beeBackends, [
    { pid: 101, ppid: 100, editorPid: 100 },
    { pid: 121, ppid: 120, editorPid: null, batchPid: 120 },
  ]);
  assert.equal(nested.ok, false);
  assert.deepEqual(nested.findings.find((finding) => finding.kind === 'bee_backend_multiple_editor_sessions'), {
    severity: 'error',
    kind: 'bee_backend_multiple_editor_sessions',
    editorPids: [100, 120],
    pids: [101, 121],
  });
});

test('reports how many routable Editors take part in a seat overflow', () => {
  const overflow = auditProcessTable(parseProcessTable(`
  100 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -projectPath /ProjectA
  101 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -projectPath /ProjectB
  102 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -projectPath /NotManaged
  `), { configuredProjectPaths: ['/ProjectA', '/ProjectB'], maxConcurrentEditors: 1 });
  const finding = overflow.findings.find((entry) => entry.kind === 'editor_seat_limit_exceeded');
  assert.equal(finding.editorCount, 3);
  assert.equal(finding.routableEditorCount, 2);
  assert.deepEqual(overflow.batchProcesses, []);
});

test('retries one failed process-table read with a longer bound before failing closed', async () => {
  const calls = [];
  const result = await auditSystemProcesses({ configuredProjectPaths: ['/ProjectA'] }, {
    listProcessesImpl: async (options) => {
      calls.push(options);
      if (calls.length === 1) throw new Error('process audit timed out');
      return parseProcessTable(`
      100 1 /Applications/Unity/Hub/Editor/6000.3.17f1/Unity.app/Contents/MacOS/Unity -projectPath /ProjectA
      `);
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.editors, [{ pid: 100, projectPath: '/ProjectA' }]);
  assert.deepEqual(calls, [undefined, { timeoutMs: 5_000 }]);

  let failures = 0;
  const failed = await auditSystemProcesses({}, {
    listProcessesImpl: async () => {
      failures += 1;
      throw new Error(`process audit timed out ${failures}`);
    },
  });
  assert.equal(failures, 2);
  assert.deepEqual(failed.batchProcesses, []);
  assert(failed.findings.some((finding) =>
    finding.kind === 'process_audit_failed' && finding.message === 'process audit timed out 2'));
});

test('does not classify commands that merely mention managed script names', () => {
  const rows = parseProcessTable(`
  200 1 /bin/zsh -c node /installed/broker-daemon.mjs --config /c
  201 1 /Applications/Claude.app/Contents/MacOS/Claude --mcp-config {"command":"node","args":["/old/unity-mcp-router.mjs"]}
  202 1 node --input-type=module --eval import './lib/macos-process-audit.mjs';
  `);
  const result = auditProcessTable(rows, { brokerPid: 999 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.findings, []);
});

test('classifies only actual broker, adapter, and direct Unity CLI executables', () => {
  const rows = parseProcessTable(`
  210 1 /opt/node/bin/node /installed/broker-daemon.mjs --config /c
  211 1 /opt/node/bin/node /old/unity-mcp-router.mjs --default A
  212 1 /opt/bin/uv run --directory /old/STDIO~ unity-code-mcp-stdio
  213 1 /Users/u/.unity/bin/unity mcp --project-path /ProjectA
  `);
  const result = auditProcessTable(rows, { brokerPid: 999 });
  assert(result.findings.some((finding) => finding.kind === 'duplicate_broker' && finding.pid === 210));
  assert(result.findings.some((finding) => finding.kind === 'legacy_or_unattached_adapter' && finding.pid === 211));
  assert(result.findings.some((finding) => finding.kind === 'legacy_or_unattached_adapter' && finding.pid === 212));
  assert(result.findings.some((finding) => finding.kind === 'direct_unmanaged_unity_mcp' && finding.pid === 213));
});

test('recognizes managed scripts behind ordinary Node runtime flags but not eval payloads', () => {
  const rows = parseProcessTable(`
  220 1 node --enable-source-maps /installed/broker-daemon.mjs --config /c
  221 1 node --no-warnings /old/unity-mcp-router.mjs --default A
  222 1 node --input-type=module --eval console.log('/old/unity-mcp-router.mjs')
  `);
  const result = auditProcessTable(rows, { brokerPid: 999 });
  assert(result.findings.some((finding) => finding.kind === 'duplicate_broker' && finding.pid === 220));
  assert(result.findings.some((finding) => finding.kind === 'legacy_or_unattached_adapter' && finding.pid === 221));
  assert(!result.findings.some((finding) => finding.pid === 222));
});

test('recognizes direct Unity MCP after supported global CLI options without treating option values as commands', () => {
  const rows = parseProcessTable(`
  230 1 /Users/u/.unity/bin/unity --verbose mcp --project-path /ProjectA
  231 1 /Users/u/.unity/bin/unity --format ndjson --proxy http://proxy.test --no-banner mcp --project-path /ProjectB
  232 1 /Users/u/.unity/bin/unity --format=json --proxy=http://proxy.test --quiet mcp --project-path /ProjectC
  233 1 /Users/u/.unity/bin/unity --proxy mcp status
  `);
  const result = auditProcessTable(rows, { brokerPid: 999 });
  assert(result.findings.some((finding) => finding.kind === 'direct_unmanaged_unity_mcp' && finding.pid === 230));
  assert(result.findings.some((finding) => finding.kind === 'direct_unmanaged_unity_mcp' && finding.pid === 231));
  assert(result.findings.some((finding) => finding.kind === 'direct_unmanaged_unity_mcp' && finding.pid === 232));
  assert(!result.findings.some((finding) => finding.pid === 233));
});
