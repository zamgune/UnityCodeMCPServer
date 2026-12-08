import { execFile } from 'node:child_process';
import path from 'node:path';

export const PROCESS_AUDIT_TIMEOUT_MS = 2_000;
// One slow `ps` under import/compile load used to fail the whole audit closed
// and block every project. A single longer retry absorbs that without ever
// running two process-table children at once.
export const PROCESS_AUDIT_RETRY_TIMEOUT_MS = 5_000;
const PROCESS_AUDIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export function parseProcessTable(text) {
  const processes = [];
  for (const line of String(text ?? '').split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    processes.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
  }
  return processes;
}

// The project flag as an argument of its own: at the start of a word, never
// in the middle of another argument's value such as `/tmp/-projectPath=/x`.
const PROJECT_FLAG_SOURCE = String.raw`(?<=^|\s)(?:--project-path|-projectpath)(?:\s+|=)`;
const PROJECT_FLAG_MAX_OCCURRENCES = 8;

function projectArgumentValue(command) {
  const match = command.match(new RegExp(`${PROJECT_FLAG_SOURCE}(?:"([^"]+)"|'([^']+)'|(\\S+))`, 'i'));
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3];
}

// How many places the path could end at are examined before giving up. A real
// Unity launch has a few dozen words after the flag at most.
const PROJECT_PATH_MAX_CUTS = 256;

// The flag text can also turn up inside another argument's value when that
// value contains whitespace, and `ps` cannot show which occurrence is the real
// argument. Every occurrence is read, and they have to agree.
function projectArgument(command, configuredPaths = []) {
  const readings = new Set();
  let occurrences = 0;
  for (const flag of command.matchAll(new RegExp(PROJECT_FLAG_SOURCE, 'gi'))) {
    occurrences += 1;
    if (occurrences > PROJECT_FLAG_MAX_OCCURRENCES) return null;
    readings.add(readProjectPath(command.slice(flag.index + flag[0].length), configuredPaths));
  }
  return readings.size === 1 ? [...readings][0] : null;
}

// `ps` joins the arguments with single spaces and drops their quoting, so the
// argument boundaries are gone: a path that contains whitespace arrives as
// several words and could end at any whitespace character or at the end of
// the line. Each such cut is a candidate path. A candidate is plausible when
// what follows it is nothing or a word starting with "-", which is how
// Unity's own arguments begin.
// A configured project is accepted only when it is the single configured path
// the text can plausibly mean. When two fit, or when there are more cuts than
// are examined, nothing here can tell which one is meant and the path is
// unknown. So an open Editor whose argument resolves to a configured project
// is read as that project or as unknown, never as another configured project.
// `rest` is the text that follows one occurrence of the flag.
function readProjectPath(rest, configuredPaths) {
  const first = rest.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  if (!first) return null;
  const raw = first[1] ?? first[2] ?? first[3];
  // `ps` does not expose the observed process's working directory, so a
  // relative value such as `-projectPath .` cannot be attributed to a project.
  // Resolving it against the broker's own cwd would invent a path under the
  // router install. Report it as unknown instead.
  if (!path.isAbsolute(raw)) return null;
  // Process auditing runs in the broker. Never dereference a configured or
  // observed external-volume path here: a stalled mount could otherwise hang
  // status/doctor before the bounded project-access helper gets a chance to
  // classify it.
  const firstWordPath = path.resolve(raw);
  // Explicit quoting keeps the boundary.
  if (first[3] == null) return firstWordPath;

  const configured = configuredPaths instanceof Set ? configuredPaths : new Set(configuredPaths);
  if (configured.size === 0) return firstWordPath;
  const possible = new Set();
  const plausible = new Set();
  let cuts = 0;
  for (let index = 0; index <= rest.length; index += 1) {
    // The path may end with whitespace of its own, so every whitespace
    // character is a cut, not only the first one of a run.
    if (index < rest.length && !/\s/.test(rest[index])) continue;
    if (cuts === PROJECT_PATH_MAX_CUTS) return null;
    cuts += 1;
    const candidate = path.resolve(rest.slice(0, index));
    if (!configured.has(candidate)) continue;
    possible.add(candidate);
    const next = rest.slice(index + 1).trimStart();
    if (next === '' || next.startsWith('-')) plausible.add(candidate);
  }
  if (plausible.size === 1) return [...plausible][0];
  if (plausible.size > 1) return null;
  // No configured project fits cleanly. Keep the first-word reading unless a
  // different configured project could still be the real path behind it.
  for (const candidate of possible) {
    if (candidate !== firstWordPath) return null;
  }
  return firstWordPath;
}

function relativeProjectArgument(command) {
  const value = projectArgumentValue(command);
  return value != null && !path.isAbsolute(value) ? value : null;
}

function commandWords(command) {
  const words = [];
  let word = '';
  let quote = null;
  let escaping = false;
  for (const char of String(command ?? '')) {
    if (escaping) {
      word += char;
      escaping = false;
    } else if (char === '\\' && quote !== "'") {
      escaping = true;
    } else if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      if (word) {
        words.push(word);
        word = '';
      }
    } else {
      word += char;
    }
  }
  if (word) words.push(word);
  return words;
}

function executableName(words) {
  return words[0] ? path.basename(words[0]) : '';
}

function nodeScript(words) {
  if (executableName(words) !== 'node') return null;
  const evalFlags = new Set(['-e', '--eval', '-p', '--print', '-c', '--check']);
  const optionsWithValue = new Set([
    '-r', '--require', '--loader', '--experimental-loader', '--import',
    '--conditions', '--input-type', '--inspect-port', '--title',
  ]);
  let index = 1;
  while (index < words.length) {
    const value = words[index];
    if (value === '--') return words[index + 1] ?? null;
    const optionName = value.split('=', 1)[0];
    if (evalFlags.has(optionName)) return null;
    if (!value.startsWith('-')) return value;
    if (optionsWithValue.has(optionName) && !value.includes('=')) index += 2;
    else index += 1;
  }
  return null;
}

const UNITY_GLOBAL_OPTIONS_WITH_VALUE = new Set(['--format', '--proxy']);

function unitySubcommand(words) {
  let index = 1;
  while (index < words.length) {
    const value = words[index];
    if (value === '--') return words[index + 1] ?? null;
    if (!value.startsWith('-')) return value;
    const optionName = value.split('=', 1)[0];
    if (UNITY_GLOBAL_OPTIONS_WITH_VALUE.has(optionName) && !value.includes('=')) index += 2;
    else index += 1;
  }
  return null;
}

function isUnityMcp(command) {
  const words = commandWords(command);
  return executableName(words).toLowerCase() === 'unity' && unitySubcommand(words) === 'mcp';
}

function isUnityEditor(command) {
  const words = commandWords(command);
  return /Unity\.app\/Contents\/MacOS\/Unity$/.test(words[0] ?? '');
}

function isBeeBackend(command) {
  const executable = executableName(commandWords(command)).toLowerCase();
  return executable === 'bee_backend' || executable === 'bee_backend.exe';
}

function isBrokerDaemon(command) {
  const words = commandWords(command);
  return path.basename(nodeScript(words) ?? '') === 'broker-daemon.mjs' ||
    executableName(words) === 'broker-daemon.mjs';
}

function isRouterAdapter(command) {
  const words = commandWords(command);
  const executable = executableName(words);
  const script = path.basename(nodeScript(words) ?? '');
  if (script === 'unity-mcp-router.mjs' || executable === 'unity-mcp-router.mjs') return true;
  if (executable === 'unity-code-mcp-stdio') return true;
  return executable === 'uv' && words.includes('unity-code-mcp-stdio');
}

// Asset import workers reuse the Editor executable and repeat -projectPath,
// but they are helper children of one Editor session rather than additional
// routable Editors or licence seats. Counting them would make every normally
// importing project look like a duplicate-Editor violation.
function isUnityEditorHelper(command) {
  return /(?:^|\s)-adb2(?:\s|$)/.test(command) ||
    /(?:^|\s)-name(?:\s+|=)(?:"|')?(?:AssetImportWorker\d*|AssetImport)(?:"|'|\s|$)/i.test(command);
}

// A headless `Unity -batchmode` build/test run is a Unity instance, so it
// still counts toward the licence seat total. It is not an Editor the router
// can route to or hand off, though, and must never be mistaken for one.
function isUnityBatchmode(command) {
  return /(?:^|\s)-batchmode(?:\s|$)/i.test(command);
}

function findAncestorEditorPid(proc, processByPid, editorPids) {
  const visited = new Set([proc.pid]);
  let ancestorPid = proc.ppid;
  while (Number.isSafeInteger(ancestorPid) && ancestorPid > 0 && !visited.has(ancestorPid)) {
    if (editorPids.has(ancestorPid)) return ancestorPid;
    visited.add(ancestorPid);
    const ancestor = processByPid.get(ancestorPid);
    if (!ancestor) break;
    ancestorPid = ancestor.ppid;
  }
  return null;
}

export function auditProcessTable(processes, {
  brokerPid = process.pid,
  childPids = [],
  adapterPids = [],
  configuredProjectPaths = [],
  maxConcurrentEditors = 1,
} = {}) {
  const managedChildren = new Set(childPids.filter(Number.isSafeInteger));
  const managedAdapters = new Set(adapterPids.filter(Number.isSafeInteger));
  const configured = new Set(configuredProjectPaths.map((value) => path.resolve(value)));
  const processByPid = new Map(processes.map((proc) => [proc.pid, proc]));
  const findings = [];
  const editors = [];
  const batchProcesses = [];
  const relativeEditorArguments = new Map();
  const beeProcesses = [];

  for (const proc of processes) {
    if (proc.pid !== brokerPid && isBrokerDaemon(proc.command)) {
      findings.push({ severity: 'error', kind: 'duplicate_broker', pid: proc.pid });
    }
    if (isUnityMcp(proc.command) && !managedChildren.has(proc.pid)) {
      findings.push({
        severity: 'error',
        kind: 'direct_unmanaged_unity_mcp',
        pid: proc.pid,
        projectPath: projectArgument(proc.command, configured),
      });
    }
    if (!managedAdapters.has(proc.pid) && isRouterAdapter(proc.command)) {
      findings.push({ severity: 'error', kind: 'legacy_or_unattached_adapter', pid: proc.pid });
    }
    if (isUnityEditor(proc.command) && !isUnityEditorHelper(proc.command)) {
      const instance = { pid: proc.pid, projectPath: projectArgument(proc.command, configured) };
      const relative = relativeProjectArgument(proc.command);
      if (isUnityBatchmode(proc.command)) {
        batchProcesses.push(Object.freeze(relative == null
          ? instance
          : { ...instance, projectPathArgument: relative }));
      } else {
        editors.push(instance);
        if (relative != null) relativeEditorArguments.set(proc.pid, relative);
      }
    }
    if (isBeeBackend(proc.command)) beeProcesses.push(proc);
  }

  const editorPids = new Set(editors.map((editor) => editor.pid));
  const batchPids = new Set(batchProcesses.map((batch) => batch.pid));
  const instancePids = new Set([...editorPids, ...batchPids]);
  const beeBackends = beeProcesses.map((proc) => {
    // The nearest Unity instance above the compiler owns it. A batchmode run
    // started by an Editor compiles for itself, not for that Editor, and a
    // bee backend compiling for a batchmode run has a live owner: it is not
    // orphaned, and it is not a second routable Editor session either.
    const ownerPid = findAncestorEditorPid(proc, processByPid, instancePids);
    const editorPid = editorPids.has(ownerPid) ? ownerPid : null;
    const batchPid = batchPids.has(ownerPid) ? ownerPid : null;
    return Object.freeze(batchPid == null
      ? { pid: proc.pid, ppid: proc.ppid, editorPid }
      : { pid: proc.pid, ppid: proc.ppid, editorPid, batchPid });
  });
  const orphanedBeePids = beeBackends
    .filter((bee) => bee.editorPid == null && bee.batchPid == null)
    .map((bee) => bee.pid);
  if (orphanedBeePids.length > 0) {
    findings.push({
      severity: 'error',
      kind: 'orphaned_bee_backend',
      pids: orphanedBeePids,
    });
  }
  // A compile session belongs to an interactive Editor or to a batchmode run.
  // Two at once are reported whichever kind they are: keeping batch runs out
  // of the routable Editor list must not hide their compiler from this check.
  const beeSessionPids = [...new Set(beeBackends
    .map((bee) => bee.editorPid ?? bee.batchPid)
    .filter(Number.isSafeInteger))];
  if (beeSessionPids.length > 1) {
    findings.push({
      severity: 'error',
      kind: 'bee_backend_multiple_editor_sessions',
      editorPids: beeSessionPids,
      pids: beeBackends
        .filter((bee) => bee.editorPid != null || bee.batchPid != null)
        .map((bee) => bee.pid),
    });
  }

  const byProject = new Map();
  for (const editor of editors) {
    if (!editor.projectPath) {
      const relative = relativeEditorArguments.get(editor.pid);
      findings.push(relative == null
        ? { severity: 'error', kind: 'editor_project_unknown', pid: editor.pid }
        : { severity: 'error', kind: 'editor_project_unknown', pid: editor.pid, projectPathArgument: relative });
      continue;
    }
    if (!byProject.has(editor.projectPath)) byProject.set(editor.projectPath, []);
    byProject.get(editor.projectPath).push(editor.pid);
    if (!configured.has(editor.projectPath)) {
      // Never dereference this path in the broker: a symlink may live on a
      // stalled removable volume. Require Editors to be opened with the exact
      // installer-canonical path so an alias cannot bypass duplicate-project
      // detection when a floating licence allows two processes.
      findings.push({ severity: 'error', kind: 'unconfigured_editor', pid: editor.pid, projectPath: editor.projectPath });
    }
  }
  for (const [projectPath, pids] of byProject) {
    if (pids.length > 1) findings.push({ severity: 'error', kind: 'duplicate_project_editor', projectPath, pids });
  }
  for (const batch of batchProcesses) {
    // Informational: the seat total below decides whether this is a problem.
    findings.push({ severity: 'warning', kind: 'batchmode_unity_process', ...batch });
  }
  const instanceCount = editors.length + batchProcesses.length;
  if (instanceCount > maxConcurrentEditors) {
    findings.push({
      severity: 'error',
      kind: 'editor_seat_limit_exceeded',
      editorCount: instanceCount,
      interactiveEditorCount: editors.length,
      batchCount: batchProcesses.length,
      // Editors the router can actually route to. When this alone is within
      // the limit, the overflow comes from instances outside the router's
      // control and must not take an already-open project Editor down with it.
      routableEditorCount: editors.filter((editor) => configured.has(editor.projectPath)).length,
      maxConcurrentEditors,
      pids: [...editors, ...batchProcesses].map((instance) => instance.pid),
    });
  }
  return Object.freeze({
    ok: !findings.some((finding) => finding.severity === 'error'),
    findings: Object.freeze(findings),
    editors: Object.freeze(editors),
    batchProcesses: Object.freeze(batchProcesses),
    beeBackends: Object.freeze(beeBackends),
  });
}

export function listProcesses({
  execFileImpl = execFile,
  timeoutMs = PROCESS_AUDIT_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      '/bin/ps',
      ['-axo', 'pid=,ppid=,command='],
      {
        maxBuffer: PROCESS_AUDIT_MAX_BUFFER_BYTES,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(parseProcessTable(stdout));
      },
    );
  });
}

export async function auditSystemProcesses(options = {}, {
  listProcessesImpl = listProcesses,
  retryTimeoutMs = PROCESS_AUDIT_RETRY_TIMEOUT_MS,
} = {}) {
  let processes;
  try {
    processes = await listProcessesImpl();
  } catch {
    try {
      processes = await listProcessesImpl({ timeoutMs: retryTimeoutMs });
    } catch (error) {
      return Object.freeze({
        ok: false,
        findings: Object.freeze([{ severity: 'error', kind: 'process_audit_failed', message: error.message }]),
        editors: Object.freeze([]),
        batchProcesses: Object.freeze([]),
        beeBackends: Object.freeze([]),
      });
    }
  }
  return auditProcessTable(processes, options);
}
