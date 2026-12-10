// "Unity 무인 모드": a dialog over the router's per-project unattended switch,
// so the user does not have to remember the admin command. JavaScript for
// Automation; install-unattended-app.sh compiles it into an applet.
//
// It only ever runs `unity-mcp-router-admin status` and
// `unity-mcp-router-admin unattended on|off PROJECT [--for-min N]`.
//
// With arguments it runs without dialogs, which is how its test drives it:
//   osascript -l JavaScript unattended-toggle.jxa.js --list ADMIN
//   osascript -l JavaScript unattended-toggle.jxa.js --apply ADMIN ACTION PROJECT...
//   osascript -l JavaScript unattended-toggle.jxa.js --ui ADMIN

ObjC.import('Foundation');

const TITLE = 'Unity 무인 모드';
const PROJECT_NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const ACTIONS = [
  { id: 'on-8h', label: '8시간 동안 켜기', enabled: true, forMin: 480 },
  { id: 'on-12h', label: '12시간 동안 켜기', enabled: true, forMin: 720 },
  { id: 'on-24h', label: '24시간 동안 켜기', enabled: true, forMin: 1440 },
  { id: 'on', label: '끌 때까지 켜기', enabled: true },
  { id: 'off', label: '끄기', enabled: false },
];

function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

// The admin command answers with one JSON line; a refusal before that (an
// older router that does not know the command, a broker that is down) is text.
function runAdmin(app, admin, args) {
  const output = app.doShellScript(
    `${[admin, ...args].map(shellQuote).join(' ')} 2>&1 || true`,
    { alteringLineEndings: false },
  );
  const line = output.split('\n').reverse().find((candidate) => candidate.trim().startsWith('{'));
  if (line) {
    try { return JSON.parse(line); } catch (error) { /* not the answer line */ }
  }
  return { ok: false, message: output.trim() || '라우터가 답하지 않았습니다.' };
}

function failureText(answer) {
  const result = answer.result || {};
  if (result.code === 'ADMIN_REQUIRED' || /rejected command|unattended/.test(answer.message || '')) {
    return '실행 중인 라우터가 아직 무인 모드를 모릅니다. 라우터를 새 버전으로 설치한 뒤 다시 시도하세요.';
  }
  return answer.message || result.code || '알 수 없는 오류';
}

function loadProjects(app, admin) {
  const answer = runAdmin(app, admin, ['status', '--timeout-sec', '10']);
  if (!answer.ok || !answer.result || !Array.isArray(answer.result.projects)) {
    throw new Error(`라우터 상태를 읽지 못했습니다.\n${failureText(answer)}`);
  }
  const projects = answer.result.projects
    .filter((project) => PROJECT_NAME.test(project.name || ''))
    .map((project) => ({ name: project.name, unattended: project.unattended || { enabled: false } }));
  // Projects that are on come first; the rest keep the router's order.
  return [...projects.filter((project) => project.unattended.enabled),
    ...projects.filter((project) => !project.unattended.enabled)];
}

function untilText(until, now) {
  if (until == null) return '끌 때까지';
  const end = new Date(until);
  const time = end.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  const days = Math.round(
    (new Date(end.getFullYear(), end.getMonth(), end.getDate())
      - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000,
  );
  const day = days === 0 ? '' : days === 1 ? '내일 ' : `${end.getMonth() + 1}/${end.getDate()} `;
  return `${day}${time}까지`;
}

function rowLabel(project, now) {
  return project.unattended.enabled
    ? `🟢 ${project.name} — ${untilText(project.unattended.until, now)}`
    : `⚪️ ${project.name}`;
}

function applyAction(app, admin, action, names) {
  return names.map((name) => {
    if (!PROJECT_NAME.test(name)) return { name, ok: false, message: '프로젝트 이름이 올바르지 않습니다.' };
    const answer = runAdmin(app, admin, [
      'unattended', action.enabled ? 'on' : 'off', name,
      ...(action.forMin ? ['--for-min', String(action.forMin)] : []),
    ]);
    return answer.ok && answer.result && answer.result.unattended
      ? { name, ok: true, unattended: answer.result.unattended }
      : { name, ok: false, message: failureText(answer) };
  });
}

function outcomeText(outcome, now) {
  return outcome.map((entry) => (entry.ok
    ? rowLabel(entry, now)
    : `⚠️ ${entry.name}: ${entry.message}`)).join('\n');
}

// A dialog of an app that is not in front waits, unseen, until the user comes
// back to it; every dialog here brings the app forward first.
function show(app, text, seconds) {
  try {
    app.activate();
    app.displayDialog(text, {
      withTitle: TITLE, buttons: ['확인'], defaultButton: '확인', givingUpAfter: seconds,
    });
  } catch (error) { /* closed */ }
}

function dialogs(app, admin) {
  let projects;
  try { projects = loadProjects(app, admin); } catch (error) { show(app, error.message, 0); return; }
  if (projects.length === 0) { show(app, '라우터에 등록된 프로젝트가 없습니다.', 0); return; }

  const now = new Date();
  const labels = projects.map((project) => rowLabel(project, now));
  app.activate();
  const picked = app.chooseFromList(labels, {
    withTitle: TITLE,
    withPrompt: '바꿀 프로젝트를 고르세요 (⌘클릭: 여러 개)\n🟢 켜짐   ⚪️ 꺼짐',
    multipleSelectionsAllowed: true,
    okButtonName: '다음',
    cancelButtonName: '닫기',
  });
  if (picked === false || picked.length === 0) return;
  const chosen = projects.filter((project, index) => picked.includes(labels[index]));

  const allOn = chosen.every((project) => project.unattended.enabled);
  app.activate();
  const actionLabel = app.chooseFromList(ACTIONS.map((action) => action.label), {
    withTitle: TITLE,
    withPrompt: `${chosen.map((project) => project.name).join(', ')}\n\n켜 두는 동안에는 에이전트가 이 프로젝트의 멈춘 작업 잠금을 스스로 풉니다.`,
    defaultItems: [ACTIONS.find((action) => action.id === (allOn ? 'off' : 'on-8h')).label],
    okButtonName: '적용',
    cancelButtonName: '취소',
  });
  if (actionLabel === false || actionLabel.length === 0) return;
  const action = ACTIONS.find((candidate) => candidate.label === actionLabel[0]);

  const outcome = applyAction(app, admin, action, chosen.map((project) => project.name));
  show(app, outcomeText(outcome, new Date()), outcome.every((entry) => entry.ok) ? 4 : 0);
}

function run(argv) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const args = argv || [];
  const admin = args[1] || `${ObjC.unwrap($.NSHomeDirectory())}/.unity-mcp-router/bin/unity-mcp-router-admin`;

  if (args[0] === '--list') {
    const now = new Date();
    return JSON.stringify(loadProjects(app, admin).map((project) => ({ ...project, label: rowLabel(project, now) })));
  }
  if (args[0] === '--apply') {
    const action = ACTIONS.find((candidate) => candidate.id === args[2]);
    if (!action) throw new Error(`unknown action: ${args[2]}`);
    return JSON.stringify(applyAction(app, admin, action, args.slice(3)));
  }
  if (args.length > 0 && args[0] !== '--ui') throw new Error(`unknown argument: ${args[0]}`);
  dialogs(app, admin);
  return undefined;
}
