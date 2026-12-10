// "Unity 무인 모드": a window with one switch per router project over the
// per-project unattended switch, so the user does not have to remember the
// admin command. install-unattended-app.sh compiles this file into the app.
//
// It only ever runs `unity-mcp-router-admin status` and
// `unity-mcp-router-admin unattended on|off PROJECT [--for-min N]`.
//
// With arguments it runs without a window, which is how its test drives it:
//   unattended-switch --list ADMIN [--now ISO8601]
//   unattended-switch --apply ADMIN ACTION PROJECT...
//   unattended-switch --ui ADMIN

import AppKit
import Combine
import SwiftUI

let appTitle = "Unity 무인 모드"

// MARK: - The admin command

struct OnDuration: Identifiable, Sendable {
  let id: String
  let label: String
  let forMin: Int?
}

let onDurations = [
  OnDuration(id: "on-8h", label: "8시간", forMin: 480),
  OnDuration(id: "on-12h", label: "12시간", forMin: 720),
  OnDuration(id: "on-24h", label: "24시간", forMin: 1440),
  OnDuration(id: "on", label: "끌 때까지", forMin: nil),
]

struct ProjectState: Sendable {
  let name: String
  var enabled: Bool
  var until: Date?
}

struct AdminFailure: Error, Sendable {
  let message: String
}

// The names the router gives out; anything else is never passed to the command.
func isProjectName(_ name: String) -> Bool {
  let allowed = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")
  return !name.isEmpty && name.first != "-" && name.allSatisfy(allowed.contains)
}

func parseDate(_ value: Any?) -> Date? {
  guard let text = value as? String else { return nil }
  let precise = ISO8601DateFormatter()
  precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return precise.date(from: text) ?? ISO8601DateFormatter().date(from: text)
}

func untilText(_ until: Date?, now: Date) -> String {
  guard let until else { return "끌 때까지" }
  var calendar = Calendar(identifier: .gregorian)
  calendar.timeZone = .current
  let days = calendar.dateComponents(
    [.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: until)
  ).day ?? 0
  let time = DateFormatter()
  time.locale = Locale(identifier: "ko_KR")
  time.dateFormat = "a h:mm"
  let end = calendar.dateComponents([.month, .day], from: until)
  let day = days == 0 ? "" : days == 1 ? "내일 " : "\(end.month ?? 0)/\(end.day ?? 0) "
  return "\(day)\(time.string(from: until))까지"
}

// Projects that are on come first; the rest keep the router's order.
func onFirst(_ states: [ProjectState]) -> [ProjectState] {
  states.filter(\.enabled) + states.filter { !$0.enabled }
}

struct Admin: Sendable {
  let path: String

  // The admin command answers with one JSON line; a refusal before that (an
  // older router that does not know the command, a broker that is down) is text.
  private func run(_ arguments: [String]) -> [String: Any] {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = arguments
    let output = Pipe()
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = output
    do { try process.run() } catch {
      return ["ok": false, "message": "라우터 관리 명령을 실행하지 못했습니다.\n\(path)"]
    }
    // The command gives up by itself within a minute; this only ends one that hangs.
    let limit = DispatchWorkItem { process.terminate() }
    DispatchQueue.global().asyncAfter(deadline: .now() + 75, execute: limit)
    let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    process.waitUntilExit()
    limit.cancel()

    for line in text.split(separator: "\n").reversed()
    where line.trimmingCharacters(in: .whitespaces).hasPrefix("{") {
      if let answer = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] {
        return answer
      }
    }
    let said = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return ["ok": false, "message": said.isEmpty ? "라우터가 답하지 않았습니다." : said]
  }

  private func failureText(_ answer: [String: Any]) -> String {
    let code = (answer["result"] as? [String: Any])?["code"] as? String
    let message = answer["message"] as? String ?? ""
    if code == "ADMIN_REQUIRED" || message.contains("rejected command") || message.contains("rejected unattended") {
      return "실행 중인 라우터가 아직 무인 모드를 모릅니다. 라우터를 새 버전으로 설치한 뒤 다시 시도하세요."
    }
    if answer["offline"] as? Bool == true { return "라우터가 실행 중이 아닙니다." }
    if code == "UNATTENDED_PROJECT_NOT_CONFIGURED" { return "라우터에 등록되지 않은 프로젝트입니다." }
    return message.isEmpty ? (code ?? "알 수 없는 오류") : message
  }

  private func state(_ name: String, _ unattended: Any?) -> ProjectState {
    let fields = unattended as? [String: Any] ?? [:]
    let enabled = fields["enabled"] as? Bool == true
    return ProjectState(name: name, enabled: enabled, until: enabled ? parseDate(fields["until"]) : nil)
  }

  func projects() throws -> [ProjectState] {
    let answer = run(["status", "--timeout-sec", "10"])
    guard answer["ok"] as? Bool == true,
          let listed = (answer["result"] as? [String: Any])?["projects"] as? [[String: Any]]
    else {
      throw AdminFailure(message: "라우터 상태를 읽지 못했습니다.\n\(failureText(answer))")
    }
    var seen = Set<String>()
    return listed.compactMap { project in
      guard let name = project["name"] as? String, isProjectName(name), seen.insert(name).inserted
      else { return nil }
      return state(name, project["unattended"])
    }
  }

  func set(_ name: String, enabled: Bool, forMin: Int?) throws -> ProjectState {
    guard isProjectName(name) else { throw AdminFailure(message: "프로젝트 이름이 올바르지 않습니다.") }
    var arguments = ["unattended", enabled ? "on" : "off", name]
    if enabled, let forMin { arguments += ["--for-min", String(forMin)] }
    let answer = run(arguments)
    guard answer["ok"] as? Bool == true,
          let unattended = (answer["result"] as? [String: Any])?["unattended"]
    else {
      throw AdminFailure(message: failureText(answer))
    }
    return state(name, unattended)
  }
}

func failureMessage(_ error: Error) -> String {
  (error as? AdminFailure)?.message ?? String(describing: error)
}

// MARK: - Without a window

func commandLine(_ arguments: [String]) -> Int32 {
  func fail(_ text: String, _ code: Int32) -> Int32 {
    FileHandle.standardError.write(Data("\(text)\n".utf8))
    return code
  }
  func emit(_ rows: [[String: Any]]) -> Int32 {
    let data = (try? JSONSerialization.data(withJSONObject: rows, options: [.sortedKeys])) ?? Data("[]".utf8)
    FileHandle.standardOutput.write(data + Data("\n".utf8))
    return 0
  }
  func stamp(_ date: Date?) -> Any {
    guard let date else { return NSNull() }
    let precise = ISO8601DateFormatter()
    precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return precise.string(from: date)
  }
  let usage = "usage: unattended-switch [--ui ADMIN | --list ADMIN [--now ISO8601] | --apply ADMIN ACTION PROJECT...]"
  guard arguments.count >= 2 else { return fail(usage, 64) }
  let admin = Admin(path: arguments[1])

  if arguments[0] == "--list" {
    var now = Date()
    if arguments.count == 4, arguments[2] == "--now", let given = parseDate(arguments[3]) {
      now = given
    } else if arguments.count != 2 {
      return fail(usage, 64)
    }
    do {
      return emit(onFirst(try admin.projects()).map { project in
        ["name": project.name, "enabled": project.enabled, "until": stamp(project.until),
         "detail": project.enabled ? untilText(project.until, now: now) : ""]
      })
    } catch {
      return fail(failureMessage(error), 1)
    }
  }

  guard arguments[0] == "--apply", arguments.count >= 3 else { return fail(usage, 64) }
  let duration = onDurations.first { $0.id == arguments[2] }
  guard duration != nil || arguments[2] == "off" else { return fail("unknown action: \(arguments[2])", 64) }
  return emit(arguments.dropFirst(3).map { name in
    do {
      let project = try admin.set(name, enabled: duration != nil, forMin: duration?.forMin)
      return ["name": name, "ok": true, "enabled": project.enabled, "until": stamp(project.until)]
    } catch {
      return ["name": name, "ok": false, "message": failureMessage(error)]
    }
  })
}

// MARK: - The window

@MainActor
final class SwitchBoard: ObservableObject {
  struct Row: Identifiable {
    let name: String
    var enabled: Bool
    var until: Date?
    var busy = false
    // The last switch failed and the router has not been read since: the row
    // shows what was there before, which is not known to be what is there now.
    var unsure = false
    var id: String { name }
  }

  @Published private(set) var rows: [Row] = []
  // Why the last read of the router failed, and why the last switch did not
  // take. Reading again by itself does not take the second one off the screen.
  @Published private(set) var loadProblem: String?
  @Published private(set) var switchProblem: String?
  @Published private(set) var loading = false
  @Published private(set) var loadedOnce = false

  private let admin: Admin
  // One admin command at a time, in the order they were asked for.
  private let commands = DispatchQueue(label: "unattended-switch.admin")
  private var loadedAt = Date.distantPast
  private var readAgain = false
  private var expiry: Task<Void, Never>?
  private var dayChange: AnyCancellable?

  // Projects the user put out of sight in this app. The router knows nothing
  // of it, and a hidden project's switch works like any other.
  @Published private(set) var hidden: Set<String>
  private let settings = UserDefaults.standard
  private let hiddenKey = "hiddenProjects"

  init(admin: Admin) {
    self.admin = admin
    hidden = Set(settings.stringArray(forKey: hiddenKey) ?? [])
    // "내일" is only right until midnight: draw the rows again when the day changes.
    dayChange = NotificationCenter.default.publisher(for: .NSCalendarDayChanged)
      .sink { [weak self] _ in Task { @MainActor in self?.objectWillChange.send() } }
  }

  func setHidden(_ name: String, _ hide: Bool) {
    if hide { hidden.insert(name) } else { hidden.remove(name) }
    settings.set(hidden.sorted(), forKey: hiddenKey)
  }

  private func inBackground<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T {
    await withCheckedContinuation { continuation in
      commands.async { continuation.resume(returning: work()) }
    }
  }

  // `soon` is the app coming to the front: it does not ask again within moments.
  // Any other read that is asked for while one is under way follows it.
  func refresh(soon: Bool = false) {
    if loading {
      if !soon { readAgain = true }
      return
    }
    guard !soon || Date().timeIntervalSince(loadedAt) > 2 else { return }
    loading = true
    let began = Date()
    let admin = self.admin
    Task {
      let result = await inBackground { Result { try admin.projects() } }
      loading = false
      loadedOnce = true
      loadedAt = Date()
      switch result {
      case .success(let states):
        show(states)
        loadProblem = nil
      case .failure(let error):
        loadProblem = failureMessage(error)
      }
      watchExpiry(after: loadProblem == nil ? nil : began)
      if readAgain {
        readAgain = false
        refresh()
      }
    }
  }

  // The user asking for it.
  func reload() {
    switchProblem = nil
    refresh()
  }

  private func show(_ states: [ProjectState]) {
    if rows.isEmpty {
      rows = onFirst(states).map { Row(name: $0.name, enabled: $0.enabled, until: $0.until) }
      return
    }
    // Rows keep their place, so a switch does not move away under the pointer;
    // a row whose command is still running keeps what the user asked for.
    let current = Dictionary(states.map { ($0.name, $0) }, uniquingKeysWith: { first, _ in first })
    var next: [Row] = []
    for var row in rows {
      guard let state = current[row.name] else {
        // Gone from the router; one whose command is still running stays
        // until that command has answered.
        if row.busy { next.append(row) }
        continue
      }
      if !row.busy {
        row.enabled = state.enabled
        row.until = state.until
        row.unsure = false
      }
      next.append(row)
    }
    let shown = Set(rows.map(\.name))
    next += states.filter { !shown.contains($0.name) }
      .map { Row(name: $0.name, enabled: $0.enabled, until: $0.until) }
    rows = next
  }

  func set(_ name: String, on: Bool, forMin: Int?) {
    guard let index = rows.firstIndex(where: { $0.name == name }),
          !rows[index].busy, rows[index].enabled != on
    else { return }
    let before = rows[index]
    rows[index].busy = true
    rows[index].enabled = on
    // An earlier refusal stays on the screen until the user asks for something
    // new; a switch that was already under way does not take it off.
    switchProblem = nil
    let admin = self.admin
    Task {
      let result = await inBackground { Result { try admin.set(name, enabled: on, forMin: forMin) } }
      guard let index = rows.firstIndex(where: { $0.name == name }) else { return }
      switch result {
      case .success(let state):
        rows[index] = Row(name: name, enabled: state.enabled, until: state.until)
        watchExpiry()
      case .failure(let error):
        // A lost answer does not prove the switch did not take: the row is
        // not sure of itself until the router has been read.
        rows[index] = Row(name: name, enabled: before.enabled, until: before.until, unsure: true)
        switchProblem = "\(name): \(failureMessage(error))"
        watchExpiry()
        refresh()
      }
    }
  }

  // The router turns a timed project off by itself; ask again when the first
  // one is due, on a clock that keeps running while the Mac sleeps. One that
  // was already due when its state arrived is asked about again shortly.
  // After a read that failed, only what was still ahead when that read began
  // counts: each deadline gets one more try, and a router that is down is not
  // asked in a loop.
  private func watchExpiry(after failedRead: Date? = nil) {
    expiry?.cancel()
    let ahead = rows.compactMap { $0.enabled ? $0.until : nil }
      .filter { until in failedRead.map { until > $0 } ?? true }
    guard let next = ahead.min() else { return }
    let wait = max(next.timeIntervalSinceNow + 1, 2)
    expiry = Task { [weak self] in
      try? await Task.sleep(for: .seconds(wait), clock: .continuous)
      if !Task.isCancelled { self?.refresh() }
    }
  }
}

struct SwitchList: View {
  @ObservedObject var board: SwitchBoard
  @AppStorage("onDuration") private var durationID = onDurations[0].id
  @State private var showingHidden = false

  private var forMin: Int? {
    (onDurations.first { $0.id == durationID } ?? onDurations[0]).forMin
  }

  var body: some View {
    VStack(spacing: 0) {
      VStack(alignment: .leading, spacing: 10) {
        Text("켜 둔 프로젝트에서는 에이전트가 멈춘 작업의 잠금을 스스로 풉니다.")
          .font(.callout)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
        HStack {
          Text("켜 두는 시간")
          Picker("켜 두는 시간", selection: $durationID) {
            ForEach(onDurations) { Text($0.label).tag($0.id) }
          }
          .pickerStyle(.segmented)
          .labelsHidden()
        }
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      Divider()
      projects
      Divider()
      footer
    }
    .frame(minWidth: 360, idealWidth: 380, minHeight: 280, idealHeight: 640)
    .task { board.refresh() }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
      board.refresh(soon: true)
    }
  }

  @ViewBuilder private var projects: some View {
    if board.rows.isEmpty {
      VStack(spacing: 12) {
        if let problem = board.loadProblem {
          Text(problem).multilineTextAlignment(.center).textSelection(.enabled)
          Button("다시 시도") { board.reload() }.disabled(board.loading)
        } else if !board.loadedOnce {
          ProgressView()
        } else {
          Text("라우터에 등록된 프로젝트가 없습니다.").foregroundStyle(.secondary)
        }
      }
      .padding(24)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      let putAway = board.rows.filter { board.hidden.contains($0.name) }
      List {
        ForEach(board.rows.filter { !board.hidden.contains($0.name) }) { row in
          projectRow(row).contextMenu {
            Button("숨기기") { board.setHidden(row.name, true) }
          }
        }
        if !putAway.isEmpty {
          DisclosureGroup(isExpanded: $showingHidden) {
            ForEach(putAway) { row in
              projectRow(row).contextMenu {
                Button("다시 보이기") { board.setHidden(row.name, false) }
              }
            }
          } label: {
            // What is on stays in sight while the group is closed.
            let on = putAway.filter(\.enabled).count
            HStack(spacing: 8) {
              Text("숨긴 프로젝트 \(putAway.count)개").foregroundStyle(.secondary)
              if on > 0 { Text("\(on)개 켜짐").foregroundStyle(.orange) }
              Spacer()
            }
            .font(.callout)
            .contentShape(Rectangle())
            .onTapGesture { showingHidden.toggle() }
          }
        }
      }
      .listStyle(.inset(alternatesRowBackgrounds: true))
    }
  }

  private func projectRow(_ row: SwitchBoard.Row) -> some View {
    HStack(spacing: 8) {
      Text(row.name).lineLimit(1).truncationMode(.middle)
      Spacer(minLength: 8)
      if row.busy {
        ProgressView().controlSize(.small)
      } else if row.unsure {
        Text("확인 안 됨").font(.callout).foregroundStyle(.orange)
      } else if row.enabled {
        Text(untilText(row.until, now: Date())).font(.callout).foregroundStyle(.secondary)
      }
      Toggle(row.name, isOn: Binding(
        get: { row.enabled },
        set: { board.set(row.name, on: $0, forMin: forMin) }
      ))
      .toggleStyle(.switch)
      .controlSize(.small)
      .labelsHidden()
      .disabled(row.busy)
    }
  }

  private var footer: some View {
    HStack(spacing: 8) {
      if !board.rows.isEmpty, let problem = board.switchProblem ?? board.loadProblem {
        Label(problem, systemImage: "exclamationmark.triangle.fill")
          .font(.callout)
          .foregroundStyle(.red)
          .lineLimit(3)
          .textSelection(.enabled)
      } else if !board.rows.isEmpty {
        let count = board.rows.filter(\.enabled).count
        Text(count == 0 ? "모두 꺼짐" : "\(count)개 켜짐").font(.callout).foregroundStyle(.secondary)
      }
      Spacer()
      Button { board.reload() } label: { Image(systemName: "arrow.clockwise") }
        .buttonStyle(.borderless)
        .disabled(board.loading)
        .help("새로 고침 (⌘R)")
        .accessibilityLabel("새로 고침")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
  }
}

@MainActor var adminPath = "\(NSHomeDirectory())/.unity-mcp-router/bin/unity-mcp-router-admin"

// One window; closing it quits the app, opening the app again brings it back.
struct SwitchApp: App {
  @StateObject private var board = SwitchBoard(admin: Admin(path: adminPath))

  var body: some Scene {
    Window(appTitle, id: "switches") {
      SwitchList(board: board)
    }
    .defaultSize(width: 380, height: 640)
    .windowResizability(.contentMinSize)
    .commands {
      CommandGroup(after: .toolbar) {
        Button("새로 고침") { board.reload() }.keyboardShortcut("r")
      }
    }
  }
}

@main
enum Entry {
  @MainActor static func main() {
    let arguments = Array(CommandLine.arguments.dropFirst())
    switch arguments.first {
    case "--list", "--apply":
      exit(commandLine(arguments))
    case "--ui":
      guard arguments.count == 2 else { exit(commandLine([])) }
      adminPath = arguments[1]
    case .some(let other) where other.hasPrefix("--"):
      exit(commandLine([]))
    default:
      break
    }
    SwitchApp.main()
  }
}
