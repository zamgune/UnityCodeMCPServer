import assert from 'node:assert/strict';
import test from 'node:test';

import {
  asyncCorrelationFor,
  asyncSpecFor,
  asyncSpecForInterruptedCall,
  asyncSpecForRecovery,
  isSuccessfulRecompileCompletion,
  responseIsActive,
  responseIsErroredTerminal,
  responseIsResting,
  responseIsTerminal,
  responseMatchesAsyncCorrelation,
  responseStartsAsync,
  responseStatuses,
} from '../../lib/async-operation-policy.mjs';

test('recognizes async triggers only when their arguments and response start background work', () => {
  const build = asyncSpecFor('build', {});
  assert.equal(responseStartsAsync(build, { result: { content: [{ type: 'text', text: '{"status":"queued"}' }] } }), true);
  assert.equal(responseStartsAsync(build, { result: { structuredContent: { status: 'dry_run' } } }), false);
  assert.equal(asyncSpecFor('run_tests', { async_tests: false }), null);
  assert.equal(asyncSpecFor('run_tests', { async_tests: true }).statusTool, 'test_status');
  assert.equal(asyncSpecFor('package_add', { wait: true }), null);
});

test('correlates a build trigger and status by buildId across nested JSON text', () => {
  const spec = asyncSpecFor('build');
  const correlation = asyncCorrelationFor(spec, {
    result: { content: [{ type: 'text', text: '{"status":"queued","buildId":"build-123"}' }] },
  });
  assert.deepEqual(correlation, { buildId: 'build-123' });
  assert.equal(responseMatchesAsyncCorrelation(correlation, {
    result: { structuredContent: { status: 'completed', buildId: 'build-123' } },
  }), true);
  assert.equal(responseMatchesAsyncCorrelation(correlation, {
    result: { structuredContent: { status: 'completed', buildId: 'newer-build' } },
  }), false);
});

test('extracts nested or JSON-text statuses and recognizes terminal state', () => {
  assert.deepEqual([...responseStatuses({ content: [{ text: '{"status":"completed"}' }] })], ['completed']);
  assert.equal(responseIsTerminal(asyncSpecFor('recompile'), { result: { status: 'up_to_date' } }), true);
  assert.equal(responseIsTerminal(asyncSpecFor('build'), { result: { status: 'building' } }), false);
});

test('a status tool that keeps no status is rest for builds, switches and recompiles only, and never an end', () => {
  const idle = { result: { content: [{ type: 'text', text: '{"status":"idle"}' }] } };
  for (const tool of ['build', 'build_run', 'switch_build_target', 'build_target_switch', 'recompile', 'script_recompile']) {
    const spec = asyncSpecForRecovery(tool);
    assert.equal(responseIsResting(spec, idle), true, tool);
    assert.equal(responseIsTerminal(spec, idle), false, tool);
    assert.equal(responseIsActive(spec, idle), false, tool);
  }
  // UPM works behind a ready Editor, and a test status has its own word for no run.
  for (const tool of ['package_add', 'package_remove', 'package_resolve', 'test_run', 'run_tests']) {
    assert.equal(responseIsResting(asyncSpecForRecovery(tool), idle), false, tool);
  }
  const build = asyncSpecForRecovery('build_run');
  assert.equal(responseIsResting(build, { result: { status: 'building' } }), false);
  assert.equal(responseIsResting(build, { result: { status: 'completed' } }), false);
  assert.equal(responseIsResting(build, { result: { status: 'mystery' } }), false);
  assert.equal(responseIsResting(build, { result: { isError: true, content: [{ type: 'text', text: '{"status":"idle"}' }] } }), false);
  assert.equal(responseIsResting(build, { error: { message: 'idle' } }), false);
  assert.equal(responseIsResting(null, idle), false);
});

test('accepts only an exact successful recompile completion, including equivalent nested JSON text', () => {
  const completion = { status: 'completed', failed: false, errors: [], isCompiling: false };
  assert.equal(isSuccessfulRecompileCompletion({
    result: {
      isError: false,
      structuredContent: completion,
      content: [{ type: 'text', text: JSON.stringify(completion) }],
    },
  }), true);
  assert.equal(isSuccessfulRecompileCompletion({
    result: { content: [{ type: 'text', text: JSON.stringify(JSON.stringify(completion)) }] },
  }), true);
});

test('fails closed for non-successful, incomplete, conflicting, malformed, or transport recompile results', () => {
  const result = (value) => ({ result: { structuredContent: value } });
  for (const value of [
    { status: 'up_to_date', failed: false, errors: [] },
    { status: 'compiling', failed: false, errors: [] },
    { status: 'failed', failed: true, errors: ['Compiler error'] },
    { status: 'error', failed: true, errors: ['Transport-independent command error'] },
    { status: 'completed', failed: true, errors: [] },
    { status: 'completed', failed: false, errors: ['Compiler error'] },
    { status: 'completed', failed: false },
    { failed: false, errors: [] },
  ]) assert.equal(isSuccessfulRecompileCompletion(result(value)), false, JSON.stringify(value));

  assert.equal(isSuccessfulRecompileCompletion({
    result: {
      structuredContent: { status: 'completed', failed: false, errors: [] },
      content: [{ type: 'text', text: '{"status":"failed"}' }],
    },
  }), false);
  assert.equal(isSuccessfulRecompileCompletion({
    result: {
      structuredContent: { status: 'completed', failed: false, errors: [] },
      content: [{ type: 'text', text: '{malformed-json}' }],
    },
  }), false);
  assert.equal(isSuccessfulRecompileCompletion({ transportFailure: true, result: result }), false);
  assert.equal(isSuccessfulRecompileCompletion({ error: { message: 'offline' }, result: result }), false);
  assert.equal(isSuccessfulRecompileCompletion({ result: { isError: true, structuredContent: result } }), false);
});

test('only a test call is followed after the router stops waiting for it', () => {
  for (const tool of ['test_run', 'run_tests']) {
    const spec = asyncSpecForInterruptedCall(tool);
    assert.equal(spec.statusTool, 'test_status');
    assert.equal(spec.triggerTool, tool);
  }
  for (const tool of ['build_run', 'script_recompile', 'package_add', 'script_eval']) {
    assert.equal(asyncSpecForInterruptedCall(tool), null);
  }
});

test('a finished test run reported as Pipeline error text is terminal; an unreachable Editor is not', () => {
  const errorText = (text) => ({ result: { content: [{ type: 'text', text }], isError: true } });
  for (const spec of [asyncSpecFor('test_run', { 'async-tests': true }), asyncSpecForInterruptedCall('test_run')]) {
    for (const text of [
      'Error: Pipeline server returned 400 Bad Request: Command Execution Failed. 6 of 194 tests failed: A.B, A.C',
      'Error: Pipeline server returned 400 Bad Request: Command Execution Failed. 1 of 3 tests failed (no test names reported, likely a fixture setup failure)',
      'Error: Pipeline server returned 400 Bad Request: Parameter Validation Failed. No selected tests found.',
      'Error: The test run was cancelled.',
    ]) {
      assert.equal(responseIsTerminal(spec, errorText(text)), true, text);
      assert.equal(responseIsActive(spec, errorText(text)), false, text);
    }
  }
  const spec = asyncSpecForInterruptedCall('test_run');
  for (const response of [
    errorText("Error: Pipeline command 'test_status' timed out after 60000ms"),
    errorText('Error: Cannot connect to Unity Editor Pipeline server at 127.0.0.1:7800. Make sure Unity Editor is running with the Pipeline package installed.'),
    errorText("Error: Failed to execute command 'test_status': Network error: An error occurred while sending the request."),
    { transportFailure: true, dispatched: true, error: { code: -32071, message: 'Timed out after 300s waiting for tools/call on project "A".' } },
  ]) {
    assert.equal(responseIsTerminal(spec, response), false);
    assert.equal(responseIsActive(spec, response), false);
  }
  // The sentences belong to tests only.
  assert.equal(responseIsTerminal(asyncSpecFor('build_run'), errorText('2 of 9 tests failed: A.B')), false);
});

test('a status counts as in progress only when it says so itself', () => {
  const spec = asyncSpecFor('run_tests', { async_tests: true });
  const text = (value) => ({ result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
  assert.equal(responseIsActive(spec, text({ status: 'running' })), true);
  assert.equal(responseIsActive(spec, text({ status: 'running', isRunning: false })), true);
  assert.equal(responseIsActive(spec, text({ status: 'completed', summary: { total: 1 } })), false);
  assert.equal(responseIsActive(spec, text({ status: 'no_tests', message: 'No test run in progress' })), false);
  assert.equal(responseIsActive(spec, text({ status: 'idle' })), false);
  assert.equal(responseIsActive(spec, { result: { content: [{ type: 'text', text: '{"status":"running"}' }], isError: true } }), false);
  assert.equal(responseIsActive(null, text({ status: 'running' })), false);
});

test('only the spec of a lost test call reads an errored end, and as one that does not say the run ended', () => {
  const lostCall = asyncSpecForInterruptedCall('test_run');
  const erroredText = { result: { content: [{ type: 'text', text: 'Error: Pipeline server returned 400 Bad Request: Command Execution Failed. Test run failed: A domain reload interrupted a synchronous test_run' }], isError: true } };
  const erroredStatus = { result: { content: [{ type: 'text', text: '{"status":"error","message":"Tests did not complete"}' }] } };
  for (const response of [erroredText, erroredStatus]) {
    assert.equal(responseIsTerminal(lostCall, response), true);
    assert.equal(responseIsErroredTerminal(lostCall, response), true);
  }
  for (const response of [
    { result: { content: [{ type: 'text', text: '{"status":"completed","summary":{"total":3,"failed":0}}' }] } },
    { result: { content: [{ type: 'text', text: 'Error: Pipeline server returned 400 Bad Request: Command Execution Failed. 2 of 9 tests failed: A.B, A.C' }], isError: true } },
    { result: { content: [{ type: 'text', text: '{"status":"cancelled","message":"Test run cancelled."}' }] } },
    { result: { content: [{ type: 'text', text: '{"status":"running"}' }] } },
  ]) {
    assert.equal(responseIsErroredTerminal(lostCall, response), false);
  }

  // A run tracked from its own answer, or recovered after a restart, is judged
  // as before: the sentence is not an end, the status field is an ordinary one.
  for (const spec of [asyncSpecFor('test_run', { 'async-tests': true }), asyncSpecFor('run_tests', { async_tests: true }), asyncSpecForRecovery('test_run')]) {
    assert.equal(responseIsTerminal(spec, erroredText), false);
    assert.equal(responseIsTerminal(spec, erroredStatus), true);
    assert.equal(responseIsErroredTerminal(spec, erroredText), false);
    assert.equal(responseIsErroredTerminal(spec, erroredStatus), false);
  }
  assert.equal(responseIsErroredTerminal(asyncSpecFor('build_run'), { result: { structuredContent: { status: 'error' } } }), false);
  assert.equal(responseIsErroredTerminal(null, erroredText), false);
});
