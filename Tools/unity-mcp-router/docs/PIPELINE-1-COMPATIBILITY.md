# CLI 1.0.1 / Pipeline 1.0 compatibility

The broker recognizes the official grouped MCP names without rewriting a caller's
tool name or arguments. Earlier projects and their persisted async journals retain
their original contracts. Unknown and `global_*` custom commands remain mutations
unless an exact project-owned policy explicitly says otherwise.

| Operation | Pipeline 1.0 MCP trigger | Completion query |
| --- | --- | --- |
| Tests | `test_run` with `"async-tests": true` | `test_status` |
| Recompile | `script_recompile` | `script_recompile_status` |
| Build | `build_run` | `build_status`, matching `buildId` |
| Target switch | `build_target_switch` | `build_target_switch_status` |
| Package add/remove | `package_add` / `package_remove` | `package_status` |

The test tracker permits `test_cancel` while retaining its existing leases.
Package `wait: true` and both old `dry_run: true` and new `"dry-run": true` do not
start async tracking. Compile success refreshes the catalog once. After a broker
restart, known jobs are observed using their exact status name; no mutation is
replayed and uncertain trigger delivery still produces an `UNKNOWN_OUTCOME` fence.

### Test runs longer than the call limit

Unity CLI 1.0.1 keeps a `test_run` call open until the run ends, with or without
`"async-tests": true`, so the broker never receives a `running` response to track
and every run longer than `toolTimeoutSec` (300 s) is cut. The run itself carries
on inside the Editor. The broker therefore follows a cut `test_run` / `run_tests`
call through `test_status` instead of fencing the project at once:

- Right before it dispatches a test run the broker asks `test_status` once. The
  run can be followed only if that answer is at rest (finished, cancelled or no
  run). `test_status` keeps answering for the previous run until a new one
  begins, so without this an earlier run still in progress could pass for the
  new one. It is asked once: if the answer is `running`, an error that is not
  itself the verdict of a finished run (an Editor still reloading, a stale
  token), or does not arrive within 5 s, a cut call ends as `UNKNOWN_OUTCOME`
  exactly as before. The wait comes out of the run's own call limit. Check
  `editor_status` is ready before starting a long run.
- A followed call returns a non-error result with `code: TEST_RUN_FOLLOWED` and
  `routerOperationState: RUNNING`. The run must not be started again; poll
  `test_status` for the results. `test_cancel` stays allowed.
- After the cut the broker first has to see the run in progress. A status that
  is already finished, or about 120 s without an in-progress status (an
  unreachable Editor, or a synchronous run blocking its main thread), ends as
  `UNKNOWN_OUTCOME` with the project fenced. A status call already under way
  when the 120 s pass is still heard.
- Once the run was seen in progress and `test_status` becomes terminal, the
  operation is `COMPLETED` and the project accepts mutations again without
  `unity_router_operation_resolve`. A finished run with failing tests arrives as
  error text (`N of M tests failed`), which counts as terminal; `timed out` and
  `Cannot connect` answers do not.
- A run that Pipeline ends in its `error` status (`Test run failed: ...`) is
  the exception: Pipeline also reports a run it lost track of that way while
  the Editor may still be running the tests, so a followed run ending like that
  is `UNKNOWN_OUTCOME` and stays fenced.
- As for every tracked operation, the release needs the reply to have reached
  its client. If the adapter disconnected before acknowledging the reply, did
  not acknowledge it within 5 s, or the broker restarted while following, the
  operation ends `UNKNOWN_OUTCOME` at the terminal status and has to be
  resolved. After a restart the run is followed as any recovered operation: to
  its terminal status, however long that takes. A recovered run does not read
  `Test run failed: ...` as an end and stays `RUNNING` on it.
- Trust the results in `test_status` only once `unity_router_operation_status`
  reports the operation `COMPLETED`. `UNKNOWN_OUTCOME` means the broker could
  not establish that this run was in progress, ended normally and was reported
  to its client; `test_status` may then describe an earlier run.
- The heavy and source-refresh leases stay held while the run is followed, as
  for any tracked operation, and the validation turn cannot end during that
  time (`WORKSPACE_ASYNC_ACTIVE`). Keep heartbeating the turn while waiting.
  When the broker gives up on a run (`UNKNOWN_OUTCOME`) it releases the leases
  and keeps only the project's fence, even though the Editor may still be
  running the tests.
- If the Editor dies after the run was seen in progress, or the broker
  restarted and the status can no longer be read, the status never becomes
  terminal and the operation stays `RUNNING` with its leases. Resolve it with
  `confirmNoLongerRunning=true` after confirming the Editor process is gone.
- Pipeline answers `running` whenever a test request file exists without a
  status file, so a run that never started (for example a `test_run` sent just
  as the Editor reloads) reads as in progress for ever while the Editor sits
  idle, and the followed operation stays `RUNNING`. `test_cancel` clears it.
  In unattended mode a session may ask for that itself with
  `unity_router_operation_release` (see OPERATIONS.md); otherwise it is the
  user's `operation resolve`.

Builds, recompiles and other mutations cut by the call limit are unchanged: their
outcome is unknown and the project is fenced until resolved. A test run tracked
from its own `running` answer now also ends on the sentences that say the run
itself finished (`N of M tests failed`, `No selected tests found.`,
`The test run was cancelled.`); it keeps waiting on `Test run failed: ...`.

Known grouped scene, hierarchy, console, test-list and completion queries receive
the existing safe-read policy. Script execution, Play Mode, build and test mutations
remain subject to ownership and serialization. No Editor lifecycle, licensing or
project selection setting is changed by this compatibility update.

## Unsaved-scene guard

The maintained source is `scripts/unity_dialog_guard.py`. On this workstation it is
installed at `~/.claude/tools/unity_dialog_guard.py`, beside the existing
`unity_fence_heal.py` managed-adapter client. The guard imports only that client's
`Adapter` on a real probe; it does not invoke its fence-recovery routine. The stable
Router adapter is connect-only. Neither `--self-test` nor the tests below contact a
broker or start Unity.

The guard discovers `scene_list_open` from the complete tool catalog, falling back
to `list_open_scenes` only when the catalog advertises that legacy name. It accepts
both the new scene array and the old `{ "scenes": [...] }` response. Malformed,
conflicting or unavailable results are never reported as a clean scene check.

It recognizes `test_run`, `script_eval` (inline code or a file), and `script_run`, as
well as the old names. Relative script files use the selected project's root from
the installed Router config; a missing file does not fall back to a different
same-named file in the agent's working directory.

Before replacing the installed file, back it up and preserve its permissions. In
Claude's existing `PreToolUse` entry for this guard, retain the command and timeout
and extend its matcher to:

```text
mcp__unity__run_tests|mcp__unity__eval|mcp__unity__eval_file|mcp__unity__run_script|mcp__unity__test_run|mcp__unity__script_eval|mcp__unity__script_run
```

`--check PROJECT` exits **0** for clean, **2** for dirty, and **1** for unavailable or
invalid evidence. Hook mode retains its earlier fail-open behavior with an explicit
unchecked note when a probe fails. The guard never saves or discards a scene, clears
a Router fence, closes an Editor, or retries a mutation.

## Editor-free validation

From `Tools/unity-mcp-router`:

```sh
node --test test/unit/*.test.mjs
python3 -B -m unittest discover -s test/python -v
python3 -B scripts/unity_dialog_guard.py --self-test
```

The existing full integration and installer suites also start isolated **broker
processes**, even though they use a fake Unity CLI and never start an Editor. Run
`node --test test/integration/broker-adapter.test.mjs` and
`node --test test/installer/*.test.mjs` only in an isolated environment or a separate
maintenance window. A production broker's machine-wide duplicate-broker audit can
detect these fixtures and temporarily block other sessions. A private temporary
prefix alone does not isolate the process audit. Do not disable that audit to run
tests beside active project work.

The new broker tests use a fake CLI 1.0.1 catalog containing only grouped command
names and exercise cancellation, delivery acknowledgement, compile notifications,
restart recovery and non-replay. The guard tests use injected adapters and temporary
files. Installer staging uses a private temporary prefix and never contacts live
launchd. Follow the existing installation/rollback procedure; retain the active
config and installed local changes, and do not restart a broker with another
session's workspace turn or unresolved operation.

These checks do not establish actual Editor import, compilation, scene handling,
Play Mode or device behavior. Validate those in each project during its next
authorized Unity session. Historical live canary/soak scripts retain their original
legacy catalog contract; they are not part of these Editor-free checks.

Command contracts were checked against the downloaded official
`com.unity.pipeline@1.0.0` source (`CommandNames.cs`, `TestCommands.cs`,
`RecompileCommand.cs`, build/package/scene commands and `CodeEvalCommand.cs`) and
the [Unity command naming conventions](https://docs.unity.com/en-us/unity-cli/command-name-conventions).
