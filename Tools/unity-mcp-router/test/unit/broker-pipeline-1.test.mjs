import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { BrokerCore } from '../../lib/broker-core.mjs';
import { normalizeConfig } from '../../lib/config.mjs';
import { readRouterOperationMeta } from '../../lib/mcp-protocol.mjs';
import { OperationJournal } from '../../lib/operation-journal.mjs';

const FAKE_UNITY = fileURLToPath(new URL('../fixtures/fake-unity.mjs', import.meta.url));
async function waitUntil(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('timed out waiting for fake Pipeline state');
}

async function fixture(t, recovered = null, { toolTimeoutSec, asyncStartConfirmMs, asyncBaselineTimeoutMs, priorStatus } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'pipeline-1-broker-'));
  const projectPath = path.join(root, 'A');
  await mkdir(path.join(projectPath, 'Assets'), { recursive: true });
  await mkdir(path.join(projectPath, 'ProjectSettings'));
  const stateFile = path.join(root, 'events.jsonl');
  const config = normalizeConfig({
    schemaVersion: 2, unityBin: process.execPath, unityArgs: [FAKE_UNITY],
    defaultProject: 'A', projects: [{ name: 'A', path: projectPath }], reauthIntervalMin: 0,
    ...(toolTimeoutSec === undefined ? {} : { toolTimeoutSec }),
    license: { mode: 'floating', maxConcurrentEditors: 2 },
    broker: { socketPath: path.join(root, 'run', 'broker.sock'), journalFile: path.join(root, 'operations.jsonl'),
      workspaceLeaseFile: path.join(root, 'workspace.json'), adminTokenFile: path.join(root, 'admin-token'),
      processAuditEnforcement: 'report-only', childIdleMin: 0 },
  }, { cwd: root, homeDir: root });
  let journal = await OperationJournal.open(config.broker.journalFile);
  const statusFile = `${stateFile}.${Buffer.from(projectPath).toString('hex').slice(-24)}.async.json`;
  if (priorStatus) await writeFile(statusFile, JSON.stringify(priorStatus));
  if (recovered) {
    await journal.recordReceived({ operationId: 'recovered', project: 'A', projectKey: config.projects[0].key,
      method: recovered.trigger, payload: {} });
    await journal.markQueued('recovered');
    await journal.markDispatching('recovered');
    await journal.markRunning('recovered', recovered.status, recovered.correlation);
    await journal.close();
    journal = await OperationJournal.open(config.broker.journalFile);
    await writeFile(statusFile, JSON.stringify(recovered.fileStatus
      ?? { status: 'completed', failed: false, errors: [], ...recovered.correlation }));
  }
  const core = new BrokerCore({ config, journal, toolRefreshIntervalMs: 0,
    env: { ...process.env, FAKE_UNITY_STATE_FILE: stateFile, FAKE_UNITY_VERSION: '1.0.1', FAKE_UNITY_GROUPED: '1' },
    processAuditor: async () => ({ ok: true, findings: [], editors: [] }),
    ...(asyncStartConfirmMs === undefined ? {} : { asyncStartConfirmMs }),
    ...(asyncBaselineTimeoutMs === undefined ? {} : { asyncBaselineTimeoutMs }),
  });
  t.after(async () => { await core.close(); await rm(root, { recursive: true, force: true }); });
  const messages = [];
  core.attach({ clientId: 'test', sessionNonce: 'session', defaultProject: 'A', clientKind: 'unit-test',
    send: (message) => messages.push(message) });
  let nextId = 1;
  const request = async (method, params = {}, ack = true) => {
    const id = nextId++;
    await core.handle('test', { jsonrpc: '2.0', id, method, params });
    const index = messages.findIndex((message) => message.id === id);
    assert.ok(index >= 0, `missing response ${id}`);
    const response = messages.splice(index, 1)[0];
    const meta = readRouterOperationMeta(response.result);
    if (ack && meta?.routerDeliveryAckRequired) {
      await core.acknowledgeResponse('test', { operationId: meta.routerOperationId, requestId: id });
    }
    return response;
  };
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await core.handle('test', { jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  return { core, journal, messages, request, stateFile, statusFile, projectKey: config.projects[0].key,
    call: (name, args = {}, ack = true) => request('tools/call', { name, arguments: args }, ack),
    events: async () => (await readFile(stateFile, 'utf8')).trim().split('\n').map(JSON.parse) };
}

test('Pipeline 1 async test keeps leases, permits reads/cancel, and forwards kebab args unchanged', async (t) => {
  const h = await fixture(t);
  const catalog = await h.request('tools/list');
  assert.ok(catalog.result.tools.some((tool) => tool.name === 'test_run'));
  assert.ok(!catalog.result.tools.some((tool) => tool.name === 'run_tests'));
  const args = { 'async-tests': true, delayMs: 10_000, marker: 'test-once' };
  const started = await h.call('test_run', args);
  const id = readRouterOperationMeta(started.result).routerOperationId;
  assert.equal(h.journal.get(id).state, 'RUNNING');
  assert.ok(h.core.leases.list().length > 0);
  const read = await h.call('console_get');
  assert.notEqual(read.result?.isError, true);
  const cancelled = await h.call('test_cancel');
  assert.equal(cancelled.result.structuredContent.status, 'cancelled');
  await waitUntil(() => h.journal.get(id).state === 'COMPLETED');
  assert.equal(h.core.asyncByProject.size, 0);
  assert.equal(h.core.leases.list().length, 0);
  const calls = (await h.events()).filter((event) => event.kind === 'call-start');
  assert.deepEqual(calls.filter((event) => event.wireName === 'test_run').map((event) => event.arguments), [args]);
  assert.equal(calls.filter((event) => event.wireName === 'test_cancel').length, 1);
});

test('Pipeline 1 recompile announces one catalog refresh after synchronous or async success', async (t) => {
  for (const mode of ['sync_success', 'async_success', 'failed']) {
    await t.test(mode, async (t) => {
      const h = await fixture(t);
      await h.request('tools/list');
      h.messages.length = 0;
      const reply = await h.call('script_recompile', { mode, delayMs: 40 });
      const id = readRouterOperationMeta(reply.result).routerOperationId;
      await waitUntil(() => h.journal.get(id).state === 'COMPLETED');
      assert.equal(h.core.leases.list().length, 0);
      const changed = h.messages.filter((message) => message.method === 'notifications/tools/list_changed');
      assert.equal(changed.length, mode === 'failed' ? 0 : 1);
      const calls = (await h.events()).filter((event) => event.kind === 'call-start');
      assert.equal(calls.filter((event) => event.wireName === 'script_recompile').length, 1);
      if (mode === 'async_success') assert.ok(calls.some((event) => event.wireName === 'script_recompile_status'));
    });
  }
});

test('modern build holds resources through terminal status until the trigger delivery is acknowledged', async (t) => {
  const h = await fixture(t);
  const reply = await h.call('build_run', { confirm: true, delayMs: 40 }, false);
  const id = readRouterOperationMeta(reply.result).routerOperationId;
  await waitUntil(() => h.core.asyncByProject.values().next().value?.terminalObserved);
  assert.equal(h.journal.get(id).state, 'RUNNING');
  assert.ok(h.core.leases.list().length > 0);
  await h.core.acknowledgeResponse('test', { operationId: id, requestId: reply.id });
  await waitUntil(() => h.journal.get(id).state === 'COMPLETED');
  assert.equal(h.core.leases.list().length, 0);
});

test('recovered modern jobs poll their exact status without replay and retain uncertain-delivery fences', async (t) => {
  for (const recovered of [
    { trigger: 'test_run', status: 'test_status' },
    { trigger: 'script_recompile', status: 'script_recompile_status' },
    { trigger: 'build_run', status: 'build_status', correlation: { buildId: 'original-build' } },
  ]) {
    await t.test(recovered.trigger, async (t) => {
      const h = await fixture(t, recovered);
      await waitUntil(() => h.journal.get('recovered').state === 'UNKNOWN_OUTCOME');
      assert.equal(h.core.recoveryFaults.size, 0);
      assert.equal(h.core.asyncByProject.size, 0);
      assert.ok(h.core.unknownByProject.size > 0);
      const calls = (await h.events()).filter((event) => event.kind === 'call-start');
      assert.ok(calls.some((event) => event.wireName === recovered.status));
      assert.equal(calls.filter((event) => event.wireName === recovered.trigger).length, 0);
    });
  }
});

// Unity CLI 1.0 keeps a test call open until the run ends, so every run longer
// than the router's call limit is cut while the Editor carries on.
const NO_RUN = { status: 'no_tests', message: 'No test run in progress' };
const EARLIER_RUN = { status: 'completed', result: 'Passed' };
const UNREACHABLE = {
  errorText: 'Error: Cannot connect to Unity Editor Pipeline server at 127.0.0.1:7800. Make sure Unity Editor is running with the Pipeline package installed.',
};
const NO_ANSWER = { hang: true };
const FAILED_RUN = {
  errorText: 'Error: Pipeline server returned 400 Bad Request: Command Execution Failed. 2 of 9 tests failed: A.B, A.C',
};
const ERRORED_RUN = {
  errorText: 'Error: Pipeline server returned 400 Bad Request: Command Execution Failed. Test run failed: A domain reload interrupted a synchronous test_run, so its results could not be returned (the editor may still be running the tests; test_cancel stops them).',
};
const testRunStarts = async (h) => (await h.events())
  .filter((event) => event.kind === 'call-start' && event.wireName === 'test_run')
  .map((event) => event.marker);
const statusAnswers = async (h) => (await h.events())
  .filter((event) => event.kind === 'call-end' && event.name === 'test_status')
  .map((event) => event.status);

test('a test call cut by the call limit is followed to the end of its run, then the project is free again', async (t) => {
  for (const [name, finalStatus] of [
    ['passing run', { status: 'completed', result: 'Passed' }],
    ['failing run reported as error text', {
      errorText: 'Error: Pipeline server returned 400 Bad Request: Command Execution Failed. 2 of 9 tests failed: A.B, A.C',
    }],
  ]) {
    await t.test(name, async (t) => {
      const h = await fixture(t, null, { toolTimeoutSec: 0.5, priorStatus: NO_RUN });
      await h.request('tools/list');
      const cut = await h.call('test_run', { 'async-tests': true, holdCall: true, delayMs: 3_000, finalStatus, marker: 'long-run' });
      assert.notEqual(cut.result.isError, true);
      assert.equal(cut.result.structuredContent.code, 'TEST_RUN_FOLLOWED');
      assert.equal(cut.result.structuredContent.statusTool, 'test_status');
      const id = readRouterOperationMeta(cut.result).routerOperationId;
      assert.equal(h.journal.get(id).state, 'RUNNING');
      assert.equal(h.core.unknownByProject.size, 0);
      assert.ok(h.core.leases.list().length > 0);

      const second = await h.call('test_run', { 'async-tests': true, marker: 'second-run' });
      assert.equal(second.result.structuredContent.code, 'PROJECT_ASYNC_OPERATION_FENCE');

      await waitUntil(() => h.journal.get(id).state === 'COMPLETED', 15_000);
      assert.equal(h.core.asyncByProject.size, 0);
      assert.equal(h.core.unknownByProject.size, 0);
      assert.equal(h.core.leases.list().length, 0);
      assert.deepEqual(await testRunStarts(h), ['long-run']);

      const next = await h.call('test_run', { 'async-tests': true, delayMs: 30, marker: 'next-run' });
      assert.notEqual(next.result.isError, true);
      const nextId = readRouterOperationMeta(next.result).routerOperationId;
      await waitUntil(() => h.journal.get(nextId).state === 'COMPLETED');
    });
  }
});

test('a followed run that is never seen in progress keeps the project fenced', async (t) => {
  for (const [name, options, args] of [
    // test_status still answers for the earlier run: finished, but not this one.
    ['status is still the earlier finished run', {}, { neverStarts: true }],
    ['Editor cannot be reached within the confirmation window', { asyncStartConfirmMs: 1_000 },
      { statusWhileHeld: UNREACHABLE }],
  ]) {
    await t.test(name, async (t) => {
      const h = await fixture(t, null, { toolTimeoutSec: 0.5, priorStatus: EARLIER_RUN, ...options });
      await h.request('tools/list');
      const cut = await h.call('test_run', { holdCall: true, delayMs: 20_000, marker: 'lost-run', ...args });
      const id = readRouterOperationMeta(cut.result).routerOperationId;
      assert.equal(cut.result.structuredContent.code, 'TEST_RUN_FOLLOWED');

      await waitUntil(() => h.journal.get(id).state === 'UNKNOWN_OUTCOME', 15_000);
      assert.deepEqual([...h.core.unknownByProject.get(h.projectKey)], [id]);
      assert.equal(h.core.asyncByProject.size, 0);
      assert.equal(h.core.leases.list().length, 0);
      assert.ok(!(await statusAnswers(h)).includes('running'));

      const refused = await h.call('test_run', { 'async-tests': true, marker: 'blind-retry' });
      assert.equal(refused.result.structuredContent.code, 'PROJECT_UNKNOWN_OUTCOME_FENCE');
      assert.deepEqual(await testRunStarts(h), ['lost-run']);
    });
  }
});

test('a cut test call is not followed unless the status was at rest right before it', async (t) => {
  for (const [name, priorStatus] of [
    // An earlier run still in progress would confirm, and later finish, the wrong dispatch.
    ['an earlier run is still in progress', { status: 'running' }],
    ['the status before dispatch is unknown', UNREACHABLE],
    ['the status before dispatch is not answered', NO_ANSWER],
  ]) {
    await t.test(name, async (t) => {
      const h = await fixture(t, null, { toolTimeoutSec: 0.5, asyncBaselineTimeoutMs: 300, priorStatus });
      await h.request('tools/list');
      const cut = await h.call('test_run', { 'async-tests': true, holdCall: true, neverStarts: true, delayMs: 20_000, marker: 'lost-run' });
      assert.equal(cut.result.isError, true);
      assert.equal(cut.result.structuredContent.state, 'UNKNOWN_OUTCOME');
      const id = cut.result.structuredContent.operationId;
      assert.equal(h.journal.get(id).state, 'UNKNOWN_OUTCOME');
      assert.equal(h.core.asyncByProject.size, 0);
      assert.equal(h.core.leases.list().length, 0);

      // The earlier run ending must not release the project either.
      await writeFile(h.statusFile, JSON.stringify(EARLIER_RUN));
      await h.call('test_status');
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(h.journal.get(id).state, 'UNKNOWN_OUTCOME');
      assert.deepEqual([...h.core.unknownByProject.get(h.projectKey)], [id]);
      assert.deepEqual(await testRunStarts(h), ['lost-run']);
    });
  }
});

test('a followed run whose reply never reached its client ends fenced, not released', async (t) => {
  const h = await fixture(t, null, { toolTimeoutSec: 0.5, priorStatus: NO_RUN });
  await h.request('tools/list');
  const cut = await h.call('test_run', { 'async-tests': true, holdCall: true, delayMs: 3_000, marker: 'unheard-run' }, false);
  const id = readRouterOperationMeta(cut.result).routerOperationId;
  assert.equal(h.journal.get(id).state, 'RUNNING');
  h.core.detach('test');

  await waitUntil(() => h.journal.get(id).state === 'UNKNOWN_OUTCOME', 15_000);
  assert.ok((await statusAnswers(h)).includes('running'));
  assert.deepEqual([...h.core.unknownByProject.get(h.projectKey)], [id]);
  assert.equal(h.core.asyncByProject.size, 0);
  assert.equal(h.core.leases.list().length, 0);
});

test('a followed run that Pipeline ends in an error stays fenced: the Editor may still be running it', async (t) => {
  const lost = 'A domain reload interrupted a synchronous test_run, so its results could not be returned (the editor may still be running the tests; test_cancel stops them).';
  for (const [name, finalStatus] of [
    ['error text from CLI 1.0', { errorText: `Error: Pipeline server returned 400 Bad Request: Command Execution Failed. Test run failed: ${lost}` }],
    ['error status', { status: 'error', message: lost }],
  ]) {
    await t.test(name, async (t) => {
      const h = await fixture(t, null, { toolTimeoutSec: 0.5, priorStatus: NO_RUN });
      await h.request('tools/list');
      const cut = await h.call('test_run', { holdCall: true, delayMs: 3_000, finalStatus, marker: 'interrupted-run' });
      const id = readRouterOperationMeta(cut.result).routerOperationId;
      assert.equal(cut.result.structuredContent.code, 'TEST_RUN_FOLLOWED');

      await waitUntil(() => h.journal.get(id).state === 'UNKNOWN_OUTCOME', 15_000);
      assert.ok((await statusAnswers(h)).includes('running'));
      assert.deepEqual([...h.core.unknownByProject.get(h.projectKey)], [id]);
      assert.equal(h.core.asyncByProject.size, 0);
      assert.equal(h.core.leases.list().length, 0);
    });
  }
});

test('a status that is not answered before a test run costs only its short wait: the run still goes out once', async (t) => {
  const h = await fixture(t, null, { toolTimeoutSec: 3, asyncBaselineTimeoutMs: 300, priorStatus: NO_ANSWER });
  await h.request('tools/list');
  const done = await h.call('test_run', { 'async-tests': true, holdCall: true, delayMs: 400, marker: 'within-limit' });
  assert.notEqual(done.result.isError, true);
  assert.equal(done.result.structuredContent.status, 'completed');
  const id = readRouterOperationMeta(done.result).routerOperationId;
  await waitUntil(() => h.journal.get(id).state === 'COMPLETED');
  assert.equal(h.core.unknownByProject.size, 0);
  assert.equal(h.core.asyncByProject.size, 0);
  assert.equal(h.core.leases.list().length, 0);
  assert.deepEqual(await testRunStarts(h), ['within-limit']);
  assert.deepEqual((await statusAnswers(h)).slice(0, 1), ['hang']);
});

test('a test run tracked from its own answer or after a restart keeps waiting on Pipeline\'s error sentence', async (t) => {
  // The fake Editor's record does not exist before its first call.
  const erroredAnswers = async (h) => (await statusAnswers(h).catch(() => []))
    .filter((status) => status === 'error-text').length;
  await t.test('tracked from its own answer', async (t) => {
    const h = await fixture(t);
    await h.request('tools/list');
    const started = await h.call('test_run', { 'async-tests': true, delayMs: 200, finalStatus: ERRORED_RUN, marker: 'native' });
    const id = readRouterOperationMeta(started.result).routerOperationId;
    assert.equal(h.journal.get(id).state, 'RUNNING');
    await waitUntil(async () => (await erroredAnswers(h)) >= 2);
    assert.equal(h.journal.get(id).state, 'RUNNING');
    assert.equal(h.core.asyncByProject.size, 1);
    assert.ok(h.core.leases.list().length > 0);

    // A sentence that says the run itself ended still ends it.
    await writeFile(h.statusFile, JSON.stringify(FAILED_RUN));
    await waitUntil(() => h.journal.get(id).state === 'COMPLETED');
    assert.equal(h.core.unknownByProject.size, 0);
    assert.equal(h.core.leases.list().length, 0);
  });

  await t.test('recovered after a restart', async (t) => {
    const h = await fixture(t, { trigger: 'test_run', status: 'test_status', fileStatus: ERRORED_RUN });
    await waitUntil(async () => (await erroredAnswers(h)) >= 2);
    assert.equal(h.journal.get('recovered').state, 'RUNNING');
    assert.equal(h.core.asyncByProject.size, 1);
    assert.equal(h.core.unknownByProject.size, 0);

    await writeFile(h.statusFile, JSON.stringify(FAILED_RUN));
    await waitUntil(() => h.journal.get('recovered').state === 'UNKNOWN_OUTCOME');
    assert.equal(h.core.asyncByProject.size, 0);
    assert.deepEqual([...h.core.unknownByProject.get(h.projectKey)], ['recovered']);
  });
});
