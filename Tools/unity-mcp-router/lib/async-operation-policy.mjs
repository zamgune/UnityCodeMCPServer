// Pipeline's build, target switch and recompile status tools answer `idle`
// while they keep no status at all. With an Editor that answers `ready` that
// is rest: each of these writes its status before it starts, and while one
// runs the Editor is compiling or its main thread is taken. It is not an end,
// so no tracker completes on it. Package operations are left out: UPM works in
// the background of a ready Editor, and an add or remove writes its status
// only after the request has started.
const NOTHING_STARTED = Object.freeze(['idle']);
const BUILD = Object.freeze({ statusTool: 'build_status', active: ['queued', 'building'], terminal: ['completed', 'failed', 'cancelled', 'error'], resting: NOTHING_STARTED, exclusive: true });
const SWITCH = Object.freeze({ active: ['switching'], terminal: ['completed', 'failed', 'error'], resting: NOTHING_STARTED, exclusive: true });
const RECOMPILE = Object.freeze({ active: ['triggered', 'compiling'], terminal: ['completed', 'up_to_date', 'failed', 'error'], resting: NOTHING_STARTED });
// Unity CLI 1.0 answers test_status for a finished run that Pipeline judges
// unsuccessful with a plain error sentence and no status field. These are the
// sentences of Pipeline 1.0.1's TestRunVerdict.JudgeStatus that say the run
// itself ended; a run that is still going, or an Editor that cannot be
// reached, never produces them.
const TEST_FINISHED_TEXT = Object.freeze([
  /\b\d+ of \d+ tests failed\b/,
  /\bNo selected tests found\./,
  /\bThe test run was cancelled\./,
]);
// Pipeline's `error` status ("Test run failed: ...") ends the status, not
// necessarily the run: it is also what a synchronous run interrupted by a
// domain reload leaves behind while the Editor may still be running the tests.
// Only the tracker of a lost call reads this sentence, and then as an end it
// cannot trust. Every other tracker keeps waiting on it, as it always did.
const TEST_ERRORED_TEXT = Object.freeze([/\bTest run failed: /]);
const TEST = Object.freeze({ statusTool: 'test_status', active: ['running', 'in_progress'], terminal: ['completed', 'cancelled', 'failed', 'error', 'no_tests'], terminalText: TEST_FINISHED_TEXT });
const PACKAGE = Object.freeze({ statusTool: 'package_status', active: ['in_progress'], terminal: ['completed', 'failed', 'error'], when: (args) => args.wait !== true && args.dry_run !== true && args['dry-run'] !== true });

// Exact wire names, not a request-rewriting layer. Keep the pre-0.9 names for
// older projects and durable journals; Pipeline 1.0 only advertises grouped names.
const SPECS = Object.freeze({
  build: BUILD,
  build_run: BUILD,
  switch_build_target: Object.freeze({ ...SWITCH, statusTool: 'switch_build_target_status' }),
  build_target_switch: Object.freeze({ ...SWITCH, statusTool: 'build_target_switch_status' }),
  recompile: Object.freeze({ ...RECOMPILE, statusTool: 'recompile_status' }),
  script_recompile: Object.freeze({ ...RECOMPILE, statusTool: 'script_recompile_status' }),
  run_tests: Object.freeze({ ...TEST, when: (args) => args.async_tests === true, allowedMutations: ['cancel_tests'] }),
  test_run: Object.freeze({ ...TEST, when: (args) => args['async-tests'] === true, allowedMutations: ['test_cancel'] }),
  package_add: PACKAGE,
  package_remove: PACKAGE,
  package_resolve: Object.freeze({ statusTool: 'package_status', active: ['in_progress', 'queued'], terminal: ['completed', 'failed', 'error'], assumeActiveOnSuccess: true }),
});

function collectStatuses(value, output, depth = 0) {
  if (depth > 8 || value == null) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { collectStatuses(JSON.parse(trimmed), output, depth + 1); } catch { /* ordinary text */ }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStatuses(item, output, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if ((key.toLowerCase() === 'status' || key.toLowerCase() === 'result') && typeof child === 'string') {
      output.add(child.toLowerCase());
    }
    collectStatuses(child, output, depth + 1);
  }
}

function collectNamedStrings(value, fieldName, output, depth = 0) {
  if (depth > 8 || value == null) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { collectNamedStrings(JSON.parse(trimmed), fieldName, output, depth + 1); } catch { /* ordinary text */ }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNamedStrings(item, fieldName, output, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key.toLowerCase() === fieldName.toLowerCase() && typeof child === 'string' && child) output.add(child);
    collectNamedStrings(child, fieldName, output, depth + 1);
  }
}

function collectRecompileCompletions(value, state, depth = 0) {
  if (depth > 8 || value == null || state.invalid) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 64 * 1024 || !['{', '[', '"'].includes(trimmed[0])) return;
    try {
      collectRecompileCompletions(JSON.parse(trimmed), state, depth + 1);
    } catch {
      // JSON-looking completion evidence is not safe to ignore: a valid
      // sibling plus malformed text would otherwise make the result
      // ambiguous and could announce a schema refresh on a failed compile.
      state.invalid = true;
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRecompileCompletions(item, state, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  if (state.seen.has(value)) return;
  state.seen.add(value);

  const keys = Object.keys(value);
  const hasCompletionField = keys.some((key) => ['status', 'failed', 'errors'].includes(key.toLowerCase()));
  if (hasCompletionField) {
    state.candidates += 1;
    if (
      value.status !== 'completed' ||
      value.failed !== false ||
      !Array.isArray(value.errors) ||
      value.errors.length !== 0
    ) state.invalid = true;
  }

  for (const child of Object.values(value)) {
    collectRecompileCompletions(child, state, depth + 1);
  }
}

export function responseStatuses(response) {
  const statuses = new Set();
  collectStatuses(response, statuses);
  return statuses;
}

function responseText(response) {
  const parts = [];
  if (typeof response?.error?.message === 'string') parts.push(response.error.message);
  for (const item of Array.isArray(response?.result?.content) ? response.result.content : []) {
    if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('\n');
}

export function asyncSpecFor(toolName, args = {}) {
  const spec = Object.hasOwn(SPECS, toolName) ? SPECS[toolName] : null;
  if (!spec || (spec.when && !spec.when(args))) return null;
  return Object.freeze({
    triggerTool: toolName,
    statusTool: spec.statusTool,
    active: Object.freeze([...spec.active]),
    terminal: Object.freeze([...spec.terminal]),
    terminalText: spec.terminalText ?? Object.freeze([]),
    resting: Object.freeze([...(spec.resting ?? [])]),
    erroredStatuses: Object.freeze([]),
    erroredText: Object.freeze([]),
    exclusive: spec.exclusive === true,
    assumeActiveOnSuccess: spec.assumeActiveOnSuccess === true,
    allowedMutations: Object.freeze([...(spec.allowedMutations ?? [])]),
  });
}

export function isRecompileTool(toolName) {
  return toolName === 'recompile' || toolName === 'script_recompile';
}

export function isBuildTool(toolName) {
  return toolName === 'build' || toolName === 'build_run';
}

export function isTestRunTool(toolName) {
  return toolName === 'run_tests' || toolName === 'test_run';
}

// RUNNING journal entries already prove an async dispatch. Arguments are not
// persisted, so reconstruct only the known trigger's own async flag.
export function asyncSpecForRecovery(toolName) {
  return asyncSpecFor(toolName, toolName === 'test_run'
    ? { 'async-tests': true }
    : toolName === 'run_tests' ? { async_tests: true } : {});
}

// A test call the router stopped waiting for is still a test run inside the
// Editor, whatever its own async flag said: Unity CLI 1.0 keeps the call open
// until the run ends either way. Only tests are followed like this; a build
// cannot be told apart from an earlier one without the buildId its lost
// response carried.
//
// With the call's own answer lost, the status tool is the only witness of how
// the run ended, so this spec also names the ends that do not prove it did.
export function asyncSpecForInterruptedCall(toolName) {
  if (!isTestRunTool(toolName)) return null;
  const spec = asyncSpecForRecovery(toolName);
  return Object.freeze({
    ...spec,
    terminalText: Object.freeze([...spec.terminalText, ...TEST_ERRORED_TEXT]),
    erroredStatuses: Object.freeze(['error']),
    erroredText: TEST_ERRORED_TEXT,
  });
}

export function responseStartsAsync(spec, response) {
  if (!spec || response?.error || response?.result?.isError === true) return false;
  const statuses = responseStatuses(response);
  if ([...statuses].some((status) => spec.terminal.includes(status))) return false;
  if ([...statuses].some((status) => spec.active.includes(status))) return true;
  return spec.assumeActiveOnSuccess;
}

// The status tool itself says the operation is in progress right now.
export function responseIsActive(spec, response) {
  if (!spec || response?.error || response?.result?.isError === true) return false;
  const statuses = responseStatuses(response);
  if ([...statuses].some((status) => spec.terminal.includes(status))) return false;
  return [...statuses].some((status) => spec.active.includes(status));
}

export function responseIsTerminal(spec, response) {
  if (!spec) return false;
  const statuses = responseStatuses(response);
  if ([...statuses].some((status) => spec.terminal.includes(status))) return true;
  if (spec.terminalText.length === 0) return false;
  const text = responseText(response);
  return spec.terminalText.some((pattern) => pattern.test(text));
}

// The status tool keeps no status of this kind, for the tools where that
// shows, together with a ready Editor, that none is in progress.
export function responseIsResting(spec, response) {
  if (!spec || response?.error || response?.result?.isError === true) return false;
  const statuses = [...responseStatuses(response)];
  if (statuses.some((status) => spec.active.includes(status) || spec.terminal.includes(status))) return false;
  return statuses.some((status) => spec.resting.includes(status));
}

// A terminal status that does not say how the operation itself ended.
export function responseIsErroredTerminal(spec, response) {
  if (!spec) return false;
  const statuses = responseStatuses(response);
  if (spec.erroredStatuses.some((status) => statuses.has(status))) return true;
  if (spec.erroredText.length === 0) return false;
  const text = responseText(response);
  return spec.erroredText.some((pattern) => pattern.test(text));
}

export function isSuccessfulRecompileCompletion(response) {
  if (
    response == null ||
    typeof response !== 'object' ||
    response.transportFailure === true ||
    response.error != null ||
    response.result?.isError === true
  ) return false;

  const state = { candidates: 0, invalid: false, seen: new WeakSet() };
  collectRecompileCompletions(response.result, state);
  return state.candidates > 0 && state.invalid === false;
}

export function asyncCorrelationFor(spec, response) {
  if (!isBuildTool(spec?.triggerTool)) return null;
  const buildIds = new Set();
  collectNamedStrings(response, 'buildId', buildIds);
  const buildId = [...buildIds][0];
  return buildId ? Object.freeze({ buildId }) : null;
}

export function responseMatchesAsyncCorrelation(correlation, response) {
  if (!correlation) return true;
  if (correlation.buildId) {
    const buildIds = new Set();
    collectNamedStrings(response, 'buildId', buildIds);
    return buildIds.has(correlation.buildId);
  }
  return true;
}

export function asyncSpecByStatusTool(statusTool) {
  for (const [triggerTool] of Object.entries(SPECS)) {
    const spec = asyncSpecForRecovery(triggerTool);
    if (spec?.statusTool === statusTool) return spec;
  }
  return null;
}
