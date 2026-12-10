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
import { UnattendedStore } from '../../lib/unattended-store.mjs';

const FAKE_UNITY = fileURLToPath(new URL('../fixtures/fake-unity.mjs', import.meta.url));
async function waitUntil(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('timed out waiting for fake Pipeline state');
}

async function fixture(t, recovered = null, {
  toolTimeoutSec, asyncStartConfirmMs, asyncBaselineTimeoutMs, priorStatus, unattendedStore, releaseProbeTimeoutMs,
} = {}) {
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
    ...(unattendedStore === undefined ? {} : { unattendedStore }),
    releaseSettleMs: 50, releaseCancelWaitMs: 2_000,
    ...(releaseProbeTimeoutMs === undefined ? {} : { releaseProbeTimeoutMs }),
  });
  t.after(async () => { await core.close(); await rm(root, { recursive: true, force: true }); });
  const adminMessages = [];
  const admin = async (name, args = {}) => {
    if (!core.connections.has('admin')) {
      core.attach({ clientId: 'admin', sessionNonce: 'admin-session', defaultProject: 'A', clientKind: 'unit-test',
        isAdmin: true, send: (message) => adminMessages.push(message) });
      await core.handle('admin', { jsonrpc: '2.0', id: 'initialize', method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'admin', version: '1' } } });
      await core.handle('admin', { jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    }
    const id = `admin-${adminMessages.length}`;
    await core.handle('admin', { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const response = adminMessages.find((message) => message.id === id);
    assert.ok(response?.result, `admin call got no result: ${JSON.stringify(response ?? adminMessages)}`);
    return response;
  };
  const otherMessages = [];
  const otherSession = async (name, args = {}) => {
    if (!core.connections.has('other')) {
      core.attach({ clientId: 'other', sessionNonce: 'other-session', defaultProject: 'A', clientKind: 'unit-test',
        send: (message) => otherMessages.push(message) });
      await core.handle('other', { jsonrpc: '2.0', id: 'initialize', method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'other', version: '1' } } });
      await core.handle('other', { jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    }
    const id = `other-${otherMessages.length}`;
    await core.handle('other', { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const response = otherMessages.find((message) => message.id === id);
    assert.ok(response?.result, `other session got no result: ${JSON.stringify(response ?? otherMessages)}`);
    return response;
  };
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
  return { core, journal, messages, request, stateFile, statusFile, projectKey: config.projects[0].key, admin, otherSession,
    // Lets the fake Editor give the answers it was told to hold (`held: true`).
    answerHeld: (tool = 'status') => writeFile(
      `${tool === 'editor_status' ? statusFile.replace(/\.async\.json$/, '.editor.json') : statusFile}.gate`, ''),
    // What the fake Editor answers to editor_status from now on.
    editorSays: (status) => writeFile(statusFile.replace(/\.async\.json$/, '.editor.json'), JSON.stringify(status)),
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

// Unattended mode: the user's switch that lets a session release a stuck lock
// itself. The broker still decides, from the Editor, whether it may.
const IDLE_EDITOR = { status: 'ready', compiling: false, domainReloadInProgress: false, playMode: 'stopped' };
const STALE_RUNNING = { status: 'running' };
const release = (h, operationId) => h.call('unity_router_operation_release', { operationId });
const cancelCalls = async (h) => (await h.events())
  .filter((event) => event.kind === 'call-start' && event.wireName === 'test_cancel').length;
// A run Pipeline reports as running for ever, the way a lost run leaves it.
async function stuckFollowedRun(t, options = {}) {
  const h = await fixture(t, null, { toolTimeoutSec: 0.5, priorStatus: NO_RUN, ...options });
  await h.request('tools/list');
  const cut = await h.call('test_run', {
    'async-tests': true, holdCall: true, delayMs: 20_000, statusWhileHeld: STALE_RUNNING, marker: 'stuck-run',
  });
  assert.equal(cut.result.structuredContent.code, 'TEST_RUN_FOLLOWED');
  const id = readRouterOperationMeta(cut.result).routerOperationId;
  await waitUntil(() => h.core.asyncByProject.get(h.projectKey)?.startUnconfirmed === false);
  assert.equal(h.journal.get(id).state, 'RUNNING');
  return { h, id };
}

test('unattended mode is the user\'s switch: off by default, and only an admin connection turns it on', async (t) => {
  const { h, id } = await stuckFollowedRun(t);
  await h.editorSays(IDLE_EDITOR);

  const refused = await release(h, id);
  assert.equal(refused.result.isError, true);
  assert.equal(refused.result.structuredContent.code, 'UNATTENDED_MODE_OFF');
  assert.equal(h.journal.get(id).state, 'RUNNING');
  assert.equal(await cancelCalls(h), 0);

  const selfServe = await h.call('unity_router_unattended', { project: 'A', enabled: true });
  assert.equal(selfServe.result.structuredContent.code, 'ADMIN_REQUIRED');
  const catalog = await h.request('tools/list');
  assert.ok(catalog.result.tools.some((tool) => tool.name === 'unity_router_operation_release'));
  assert.ok(!catalog.result.tools.some((tool) => tool.name === 'unity_router_unattended'));

  const status = async () => (await h.call('unity_router_status')).result.structuredContent.projects[0].unattended;
  assert.deepEqual(await status(), { enabled: false });
  const blocked = await h.call('test_run', { 'async-tests': true, marker: 'blocked' });
  assert.doesNotMatch(blocked.result.content[0].text, /unity_router_operation_release/);

  const on = await h.admin('unity_router_unattended', { project: 'A', enabled: true, forMin: 30 });
  assert.equal(on.result.structuredContent.unattended.enabled, true);
  assert.ok(Date.parse(on.result.structuredContent.unattended.until) > Date.now());
  assert.equal((await status()).enabled, true);
  const hinted = await h.call('test_run', { 'async-tests': true, marker: 'blocked-again' });
  assert.equal(hinted.result.structuredContent.code, 'PROJECT_ASYNC_OPERATION_FENCE');
  assert.match(hinted.result.content[0].text, /unity_router_operation_release/);

  for (const bad of [{ project: 'Nope', enabled: true }, { project: 'A', enabled: false, forMin: 5 },
    { project: 'A', enabled: true, forMin: 0 }, { project: 'A', enabled: 'yes' }]) {
    assert.equal((await h.admin('unity_router_unattended', bad)).result.isError, true, JSON.stringify(bad));
  }
  const off = await h.admin('unity_router_unattended', { project: 'A', enabled: false });
  assert.deepEqual(off.result.structuredContent.unattended, { enabled: false });
  assert.equal((await release(h, id)).result.structuredContent.code, 'UNATTENDED_MODE_OFF');
  assert.deepEqual(await testRunStarts(h), ['stuck-run']);
});

test('unattended release frees a test run that Pipeline reports as running while the Editor is idle', async (t) => {
  const { h, id } = await stuckFollowedRun(t);
  await h.editorSays(IDLE_EDITOR);
  await h.admin('unity_router_unattended', { project: 'A', enabled: true });

  const released = await release(h, id);
  assert.notEqual(released.result.isError, true);
  assert.equal(released.result.structuredContent.released, true);
  assert.equal(released.result.structuredContent.previousState, 'RUNNING');
  assert.equal(released.result.structuredContent.cancelledRun, true);
  assert.equal(await cancelCalls(h), 1);
  // The cancelled status lets the tracker end the record itself, or the
  // release ends it as abandoned: never as a confirmed result of its own.
  assert.ok(['COMPLETED', 'RESOLVED'].includes(h.journal.get(id).state));
  if (h.journal.get(id).state === 'RESOLVED') assert.equal(h.journal.get(id).resolution, 'abandoned');
  assert.equal(h.core.asyncByProject.size, 0);
  assert.equal(h.core.unknownByProject.size, 0);
  assert.equal(h.core.leases.list().length, 0);

  const next = await h.call('test_run', { 'async-tests': true, delayMs: 30, marker: 'next-run' });
  assert.notEqual(next.result.isError, true);
  const nextId = readRouterOperationMeta(next.result).routerOperationId;
  await waitUntil(() => h.journal.get(nextId).state === 'COMPLETED');
  assert.equal((await release(h, nextId)).result.structuredContent.code, 'OPERATION_NOT_LOCKED');
  assert.equal((await release(h, 'no-such-operation')).result.isError, true);
});

test('unattended release leaves the lock alone while the Editor is not provably at rest', async (t) => {
  for (const [name, editor, blocker] of [
    ['Play Mode is active', { ...IDLE_EDITOR, playMode: 'playing' }, 'PLAY_MODE_ACTIVE'],
    ['scripts are compiling', { ...IDLE_EDITOR, compiling: true }, 'EDITOR_COMPILING'],
    ['a domain reload is in progress', { ...IDLE_EDITOR, domainReloadInProgress: true }, 'EDITOR_IMPORTING_OR_RELOADING'],
    ['the status is another project\'s', { ...IDLE_EDITOR, projectPath: '/somewhere/else' }, 'PIPELINE_PROJECT_MISMATCH'],
    ['the Editor says nothing readable about itself', null, 'PIPELINE_NOT_READY'],
  ]) {
    await t.test(name, async (t) => {
      const { h, id } = await stuckFollowedRun(t);
      if (editor) await h.editorSays(editor);
      await h.admin('unity_router_unattended', { project: 'A', enabled: true });

      const refused = await release(h, id);
      assert.equal(refused.result.isError, true);
      assert.equal(refused.result.structuredContent.code, 'EDITOR_NOT_AT_REST');
      assert.ok(refused.result.structuredContent.blockers.includes(blocker), refused.result.content[0].text);
      assert.equal(refused.result.structuredContent.cancelledRun, false);
      assert.equal(await cancelCalls(h), 0);
      assert.equal(h.journal.get(id).state, 'RUNNING');
      assert.equal(h.core.asyncByProject.size, 1);
      assert.ok(h.core.leases.list().length > 0);
    });
  }
});

test('unattended release does not cancel or drop a build that its own status still reports in progress', async (t) => {
  const h = await fixture(t);
  await h.editorSays(IDLE_EDITOR);
  await h.admin('unity_router_unattended', { project: 'A', enabled: true });
  const started = await h.call('build_run', { confirm: true, delayMs: 20_000 });
  const id = readRouterOperationMeta(started.result).routerOperationId;
  assert.equal(h.journal.get(id).state, 'RUNNING');

  const refused = await release(h, id);
  assert.equal(refused.result.structuredContent.code, 'EDITOR_NOT_AT_REST');
  assert.deepEqual(refused.result.structuredContent.blockers, ['OPERATION_STATUS_ACTIVE']);
  assert.equal(h.journal.get(id).state, 'RUNNING');
  assert.equal(h.core.asyncByProject.size, 1);
});

test('unattended release clears an UNKNOWN_OUTCOME fence once the Editor is at rest, as abandoned', async (t) => {
  // A run that was never seen in progress: fenced, with nothing running.
  const h = await fixture(t, null, { toolTimeoutSec: 0.5, priorStatus: EARLIER_RUN });
  await h.request('tools/list');
  const cut = await h.call('test_run', { holdCall: true, delayMs: 20_000, neverStarts: true, marker: 'lost-run' });
  const id = readRouterOperationMeta(cut.result).routerOperationId;
  await waitUntil(() => h.journal.get(id).state === 'UNKNOWN_OUTCOME', 15_000);
  await h.editorSays(IDLE_EDITOR);
  await h.admin('unity_router_unattended', { project: 'A', enabled: true });
  const fenced = await h.call('test_run', { 'async-tests': true, marker: 'fenced' });
  assert.equal(fenced.result.structuredContent.code, 'PROJECT_UNKNOWN_OUTCOME_FENCE');
  assert.match(fenced.result.content[0].text, /unity_router_operation_release/);

  const released = await release(h, id);
  assert.notEqual(released.result.isError, true);
  assert.equal(released.result.structuredContent.previousState, 'UNKNOWN_OUTCOME');
  assert.equal(released.result.structuredContent.cancelledRun, false);
  assert.equal(await cancelCalls(h), 0);
  assert.equal(h.journal.get(id).state, 'RESOLVED');
  assert.equal(h.journal.get(id).resolution, 'abandoned');
  assert.equal(h.core.unknownByProject.size, 0);

  const next = await h.call('test_run', { 'async-tests': true, delayMs: 30, marker: 'next-run' });
  assert.notEqual(next.result.isError, true);
  assert.deepEqual(await testRunStarts(h), ['lost-run', 'next-run']);
});

test('unattended release is refused to a session while another one holds the project\'s validation turn', async (t) => {
  const h = await fixture(t, null, { toolTimeoutSec: 0.5, priorStatus: NO_RUN });
  await h.request('tools/list');
  await h.editorSays(IDLE_EDITOR);
  const begun = await h.call('unity_router_workspace_begin', { project: 'A' });
  assert.notEqual(begun.result.isError, true, begun.result.content[0].text);
  const cut = await h.call('test_run', {
    'async-tests': true, holdCall: true, delayMs: 20_000, statusWhileHeld: STALE_RUNNING, marker: 'stuck-run',
  });
  const id = readRouterOperationMeta(cut.result).routerOperationId;
  await waitUntil(() => h.core.asyncByProject.get(h.projectKey)?.startUnconfirmed === false);
  await h.admin('unity_router_unattended', { project: 'A', enabled: true });

  const outsider = await h.otherSession('unity_router_operation_release', { operationId: id });
  assert.equal(outsider.result.structuredContent.code, 'RELEASE_TURN_HELD_ELSEWHERE');
  assert.equal(h.journal.get(id).state, 'RUNNING');
  assert.equal(await cancelCalls(h), 0);

  const holder = await release(h, id);
  assert.equal(holder.result.structuredContent.released, true, holder.result.content[0].text);
  assert.equal(h.core.asyncByProject.size, 0);
});

test('a status that turns terminal while a resolution is being written does not end the record twice', async (t) => {
  const { h, id } = await stuckFollowedRun(t);
  const markResolved = h.journal.markResolved.bind(h.journal);
  h.journal.markResolved = async (...args) => {
    // The run ends just as the resolution starts; the poller reads that first.
    const seen = (await statusAnswers(h)).length;
    await writeFile(h.statusFile, JSON.stringify({ status: 'completed', result: 'Passed' }));
    await waitUntil(async () => (await statusAnswers(h)).slice(seen).includes('completed'));
    return markResolved(...args);
  };

  const resolved = await h.admin('unity_router_operation_resolve', {
    operationId: id, resolution: 'abandoned', confirmNoLongerRunning: true,
  });
  assert.notEqual(resolved.result.isError, true, resolved.result.content[0].text);
  assert.equal(h.journal.get(id).state, 'RESOLVED');
  assert.equal(h.core.draining, false);
  assert.equal(h.core.asyncByProject.size, 0);
  assert.equal(h.core.leases.list().length, 0);
});

// Calls the fake Editor has seen so far; none before its process has started.
const fakeCalls = async (h, kind, name) => (await h.events().catch(() => []))
  .filter((event) => event.kind === kind && event.name === name).length;

test('a status answer that arrives after its operation was resolved does not fence the project again', async (t) => {
  // A recovered build whose status tool answers late, and by then for another build.
  const h = await fixture(t, { trigger: 'build_run', status: 'build_status', correlation: { buildId: 'lost-build' },
    fileStatus: { status: 'completed', buildId: 'another-build', held: true } });
  await waitUntil(async () => await fakeCalls(h, 'call-start', 'build_status') > 0);
  const tracker = h.core.asyncByProject.get(h.projectKey);
  assert.equal(tracker.pollInFlight, true);

  const resolved = await h.admin('unity_router_operation_resolve', {
    operationId: 'recovered', resolution: 'abandoned', confirmNoLongerRunning: true,
  });
  assert.notEqual(resolved.result.isError, true, resolved.result.content[0].text);
  assert.equal(tracker.pollInFlight, true);
  // Only now does the status answer.
  await h.answerHeld();
  await waitUntil(() => tracker.pollInFlight === false);

  assert.equal(h.core.recoveryFaults.size, 0);
  assert.equal(h.journal.get('recovered').state, 'RESOLVED');
  const next = await h.call('mutate_once', { marker: 'after-resolution' });
  assert.notEqual(next.result.isError, true, next.result.content[0].text);
});

test('unattended release takes a status tool that keeps no status at all as rest', async (t) => {
  for (const recovered of [
    { trigger: 'build_run', status: 'build_status', correlation: { buildId: 'lost-build' } },
    { trigger: 'script_recompile', status: 'script_recompile_status' },
  ]) {
    await t.test(recovered.trigger, async (t) => {
      // Journaled as running, but Pipeline has nothing of the kind: it never started.
      const h = await fixture(t, { ...recovered, fileStatus: { status: 'idle' } });
      await h.editorSays(IDLE_EDITOR);
      await h.admin('unity_router_unattended', { project: 'A', enabled: true });
      await waitUntil(async () => await fakeCalls(h, 'call-end', recovered.status.replace('script_', '')) > 1);
      assert.equal(h.journal.get('recovered').state, 'RUNNING');
      assert.equal(h.core.asyncByProject.size, 1);

      const released = await release(h, 'recovered');
      assert.equal(released.result.structuredContent.released, true, released.result.content[0].text);
      assert.equal(released.result.structuredContent.cancelledRun, false);
      assert.equal(h.journal.get('recovered').resolution, 'abandoned');
      assert.equal(h.core.asyncByProject.size, 0);
      assert.equal(h.core.leases.list().length, 0);
    });
  }
});

test('unattended release does not wait behind a slow call for longer than its own limit', async (t) => {
  const h = await fixture(t, { trigger: 'test_run', status: 'test_status', fileStatus: STALE_RUNNING },
    { releaseProbeTimeoutMs: 150 });
  await h.admin('unity_router_unattended', { project: 'A', enabled: true });
  await waitUntil(async () => await fakeCalls(h, 'call-end', 'test_status') > 0);
  // An Editor that takes long over one read keeps the project's queue busy
  // until the test lets that read answer. What it is told to say stays as it
  // is: the fake reads it only after it has logged the call.
  await h.editorSays({ ...IDLE_EDITOR, held: true });
  const slow = h.otherSession('editor_status');
  await waitUntil(async () => await fakeCalls(h, 'call-start', 'editor_status') > 0);

  let giveUp;
  const refused = await Promise.race([
    release(h, 'recovered'),
    new Promise((resolve) => { giveUp = setTimeout(resolve, 10_000, null); }),
  ]).finally(() => clearTimeout(giveUp));
  await h.answerHeld('editor_status');
  assert.ok(refused, 'the release waited for the slow call to end');
  assert.equal(refused.result.structuredContent.code, 'EDITOR_NOT_AT_REST');
  assert.deepEqual(refused.result.structuredContent.blockers,
    ['EDITOR_STATUS_UNAVAILABLE', 'OPERATION_STATUS_UNAVAILABLE']);
  assert.equal(h.journal.get('recovered').state, 'RUNNING');
  assert.equal(h.core.releasesInFlight.size, 0);

  // Nothing of the release is left in the queue to go out late.
  assert.notEqual((await slow).result.isError, true);
  await waitUntil(async () => await fakeCalls(h, 'call-end', 'test_status') > 1);
  assert.equal(await fakeCalls(h, 'call-start', 'editor_status'), 1);
  assert.equal(await cancelCalls(h), 0);
});

test('unattended release takes only a status that says the operation is over', async (t) => {
  await t.test('a build whose status cannot be read stays locked and is not cancelled', async (t) => {
    for (const unreadable of [UNREACHABLE, { status: 'mystery' }]) {
      const h = await fixture(t);
      await h.editorSays(IDLE_EDITOR);
      await h.admin('unity_router_unattended', { project: 'A', enabled: true });
      const started = await h.call('build_run', { confirm: true, delayMs: 20_000 });
      const id = readRouterOperationMeta(started.result).routerOperationId;
      await writeFile(h.statusFile, JSON.stringify(unreadable));

      const refused = await release(h, id);
      assert.equal(refused.result.structuredContent.code, 'EDITOR_NOT_AT_REST');
      assert.deepEqual(refused.result.structuredContent.blockers, ['OPERATION_STATUS_UNREADABLE']);
      assert.equal(h.journal.get(id).state, 'RUNNING');
      assert.equal(h.core.asyncByProject.size, 1);
      assert.equal(await cancelCalls(h), 0);
    }
  });

  await t.test('a test run Pipeline lost track of is cancelled first, then released', async (t) => {
    const h = await fixture(t, null, { toolTimeoutSec: 0.5, priorStatus: NO_RUN });
    await h.request('tools/list');
    const cut = await h.call('test_run', { holdCall: true, delayMs: 1_500, finalStatus: ERRORED_RUN, marker: 'interrupted-run' });
    const id = readRouterOperationMeta(cut.result).routerOperationId;
    await waitUntil(() => h.journal.get(id).state === 'UNKNOWN_OUTCOME', 15_000);
    await h.editorSays(IDLE_EDITOR);
    await h.admin('unity_router_unattended', { project: 'A', enabled: true });

    const released = await release(h, id);
    assert.equal(released.result.structuredContent.released, true, released.result.content[0].text);
    assert.equal(released.result.structuredContent.cancelledRun, true);
    assert.equal(await cancelCalls(h), 1);
    assert.equal(h.journal.get(id).resolution, 'abandoned');
    assert.equal(h.core.unknownByProject.size, 0);
  });
});

test('unattended release never cancels the run that came after the one it was asked about', async (t) => {
  const { h, id } = await stuckFollowedRun(t);
  // The Editor answers slowly, so the first run is resolved and the next one
  // started while the release is still asking.
  await h.editorSays({ ...IDLE_EDITOR, delayMs: 400 });
  await h.admin('unity_router_unattended', { project: 'A', enabled: true });

  const releasing = release(h, id);
  await h.admin('unity_router_operation_resolve', {
    operationId: id, resolution: 'abandoned', confirmNoLongerRunning: true,
  });
  const next = await h.call('test_run', { 'async-tests': true, delayMs: 20_000, marker: 'next-run' });
  const nextId = readRouterOperationMeta(next.result).routerOperationId;
  assert.equal(h.journal.get(nextId).state, 'RUNNING');

  const answered = await releasing;
  assert.equal(answered.result.structuredContent.cancelledRun, false, answered.result.content[0].text);
  assert.equal(answered.result.structuredContent.state, 'RESOLVED');
  assert.equal(await cancelCalls(h), 0);
  assert.equal(h.journal.get(nextId).state, 'RUNNING');
  assert.equal(h.core.asyncByProject.get(h.projectKey).operationId, nextId);
});

test('unattended mode that ends while a release is being checked stops the release', async (t) => {
  const onlyTheFirstAnswerIsOn = (h) => {
    const store = h.core.unattended;
    const get = store.get.bind(store);
    let asked = 0;
    store.get = (...args) => (asked++ === 0 ? get(...args) : null);
  };
  await t.test('before the cancel goes out', async (t) => {
    const { h, id } = await stuckFollowedRun(t);
    await h.editorSays(IDLE_EDITOR);
    await h.admin('unity_router_unattended', { project: 'A', enabled: true });
    onlyTheFirstAnswerIsOn(h);

    const refused = await release(h, id);
    assert.equal(refused.result.isError, true);
    assert.equal(refused.result.structuredContent.cancelledRun, false);
    assert.equal(await cancelCalls(h), 0);
    assert.equal(h.journal.get(id).state, 'RUNNING');
  });
  await t.test('before the record is resolved', async (t) => {
    const h = await fixture(t, null, { toolTimeoutSec: 0.5, priorStatus: EARLIER_RUN });
    await h.request('tools/list');
    const cut = await h.call('test_run', { holdCall: true, delayMs: 20_000, neverStarts: true, marker: 'lost-run' });
    const id = readRouterOperationMeta(cut.result).routerOperationId;
    await waitUntil(() => h.journal.get(id).state === 'UNKNOWN_OUTCOME', 15_000);
    await h.editorSays(IDLE_EDITOR);
    await h.admin('unity_router_unattended', { project: 'A', enabled: true });
    onlyTheFirstAnswerIsOn(h);

    const refused = await release(h, id);
    assert.equal(refused.result.structuredContent.code, 'UNATTENDED_MODE_OFF');
    assert.equal(h.journal.get(id).state, 'UNKNOWN_OUTCOME');
    assert.equal(h.core.unknownByProject.size, 1);
  });
});

test('unattended release leaves the router\'s own records, a handoff\'s included, to the admin', async (t) => {
  const h = await fixture(t);
  await h.editorSays(IDLE_EDITOR);
  await h.admin('unity_router_unattended', { project: 'A', enabled: true });
  for (const method of ['unity_router_editor_open', 'unity_router_editor_use']) {
    const operationId = `internal-${method}`;
    await h.journal.recordReceived({ operationId, project: 'A', projectKey: h.projectKey, method, payload: {} });
    await h.journal.markQueued(operationId);
    await h.journal.markDispatching(operationId);
    await h.journal.markUnknownOutcome(operationId);

    const refused = await release(h, operationId);
    assert.equal(refused.result.structuredContent.code, 'RELEASE_NOT_SUPPORTED', method);
    assert.equal(h.journal.get(operationId).state, 'UNKNOWN_OUTCOME');
  }
});

test('unattended mode that has run out no longer releases anything', async (t) => {
  const unattendedStore = UnattendedStore.memory();
  const { h, id } = await stuckFollowedRun(t, { unattendedStore });
  await h.editorSays(IDLE_EDITOR);
  await unattendedStore.set(h.projectKey, { projectName: 'A', until: Date.now() + 60_000 }, Date.now() - 120_000);
  assert.equal(unattendedStore.get(h.projectKey)?.projectName, 'A');
  await unattendedStore.set(h.projectKey, { projectName: 'A', until: Date.now() - 1 }, Date.now() - 120_000);

  assert.equal((await release(h, id)).result.structuredContent.code, 'UNATTENDED_MODE_OFF');
  assert.equal(h.journal.get(id).state, 'RUNNING');
  assert.equal(await cancelCalls(h), 0);
});
