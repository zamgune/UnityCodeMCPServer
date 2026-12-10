// Drives the "Unity 무인 모드" window's state handling (SwitchBoard) without a
// window, against the stand-in admin command in the directory given as its
// argument, and prints what it saw as JSON. unattended-switch.test.mjs compiles
// this together with the app's source and asserts on the output.
//
// The stand-in is steered with files in that directory: `status-fails` makes a
// read fail at once, `status-hangs` holds a read until the file is gone and
// then fails it, and `omit` names a project that a read leaves out.

import Foundation

@main
enum Driver {
  @MainActor static func main() async {
    let dir = CommandLine.arguments[1]
    let board = SwitchBoard(admin: Admin(path: "\(dir)/admin"))
    var seen: [[String: Any]] = []
    func note(_ label: String, _ ok: Bool, _ detail: String) {
      seen.append(["label": label, "ok": ok, "detail": detail])
    }
    func finish() -> Never {
      let data = (try? JSONSerialization.data(withJSONObject: seen)) ?? Data("[]".utf8)
      FileHandle.standardOutput.write(data + Data("\n".utf8))
      exit(0)
    }
    func put(_ file: String, _ text: String = "") {
      FileManager.default.createFile(atPath: "\(dir)/\(file)", contents: Data(text.utf8))
    }
    func drop(_ file: String) {
      try? FileManager.default.removeItem(atPath: "\(dir)/\(file)")
    }
    // The stand-in's log: when each command began, and its arguments.
    func log() -> [(at: Date, command: String)] {
      ((try? String(contentsOfFile: "\(dir)/calls.log", encoding: .utf8)) ?? "")
        .split(separator: "\n").compactMap { line in
          guard let space = line.firstIndex(of: " "), let ms = Double(line[..<space]) else { return nil }
          return (Date(timeIntervalSince1970: ms / 1000), String(line[line.index(after: space)...]))
        }
    }
    func calls(from start: Int = 0) -> [String] {
      log().dropFirst(start).map(\.command)
    }
    func wait(_ seconds: Double) async {
      try? await Task.sleep(for: .seconds(seconds))
    }
    // Waits for a state, not for a time: a busy machine only makes this slower.
    func until(_ limit: Double, _ reached: () -> Bool) async -> Bool {
      let end = Date().addingTimeInterval(limit)
      while !reached() {
        if Date() > end { return false }
        await wait(0.05)
      }
      return true
    }
    // The same for what a later step stands on: without it the run ends here,
    // so that nothing after it is judged on a state that was never reached.
    func need(_ what: String, _ limit: Double = 15, _ reached: () -> Bool) async {
      if await until(limit, reached) { return }
      note("setup: \(what)", false, "not within \(limit) s; calls=\(calls())")
      finish()
    }
    func row(_ name: String) -> SwitchBoard.Row? {
      board.rows.first { $0.name == name }
    }
    func on(_ name: String) -> Bool { row(name)?.enabled == true }
    func unsure(_ name: String) -> Bool { row(name)?.unsure == true }
    func answered(_ names: String...) -> Bool {
      !board.loading && names.allSatisfy { row($0)?.busy == false }
    }
    let read = "status --timeout-sec 10"

    // A read asked for while one is under way follows it.
    board.refresh()
    board.refresh()
    let followed = await until(15) { !board.loading && calls().count >= 2 }
    await wait(0.3)
    note("a read asked for during a read follows it", followed && calls() == [read, read], "\(calls())")
    await need("the list is read") { !board.loading && row("Plain") != nil }

    // A refusal stays when a switch that was already queued then succeeds.
    board.set("Refused", on: true, forMin: 480)
    board.set("Plain", on: true, forMin: 480)
    await need("Refused and Plain answered") { answered("Refused", "Plain") }
    note("a refusal survives a switch that was already queued",
         (board.switchProblem ?? "").hasPrefix("Refused:") && on("Plain") && !on("Refused") && !unsure("Refused"),
         "problem=\(board.switchProblem ?? "nil") Plain=\(on("Plain")) Refused=\(on("Refused")) unsure=\(unsure("Refused"))")

    // The next thing the user asks for takes it off.
    board.set("Other", on: true, forMin: nil)
    note("a new switch takes the refusal off", board.switchProblem == nil, "problem=\(board.switchProblem ?? "nil")")
    await need("Other is on") { answered("Other") && on("Other") }

    // An answer that was lost says nothing about the switch: the state is read.
    var mark = calls().count
    board.set("Lost", on: true, forMin: nil)
    await need("Lost answered") { answered("Lost") }
    note("a lost answer is followed by a read of the real state",
         on("Lost") && !unsure("Lost") && (board.switchProblem ?? "").hasPrefix("Lost:")
           && calls(from: mark) == ["unattended on Lost", read],
         "Lost=\(on("Lost")) unsure=\(unsure("Lost")) problem=\(board.switchProblem ?? "nil") calls=\(calls(from: mark))")

    // When that read fails too, the row says it is not sure, until a read works.
    put("status-fails")
    board.set("Lost", on: false, forMin: nil)
    await need("Lost answered again") { answered("Lost") }
    note("a switch that failed is unconfirmed while the router cannot be read",
         on("Lost") && unsure("Lost") && board.loadProblem != nil,
         "Lost=\(on("Lost")) unsure=\(unsure("Lost")) read problem=\(board.loadProblem ?? "nil")")
    drop("status-fails")
    board.reload()
    await need("the router is read again") { !board.loading }
    note("the next read settles it",
         !on("Lost") && !unsure("Lost") && board.loadProblem == nil && board.switchProblem == nil,
         "Lost=\(on("Lost")) unsure=\(unsure("Lost")) read problem=\(board.loadProblem ?? "nil")")

    // A read that does not list a row leaves it there while its switch is
    // under way: the read is asked for first, so it answers first.
    put("omit", "Other")
    mark = calls().count
    board.refresh()
    board.set("Other", on: false, forMin: nil)
    await need("the read and Other's switch answered") { !board.loading && row("Other")?.busy != true }
    note("a read that does not list a row leaves it while its switch is under way",
         row("Other") != nil && !on("Other") && calls(from: mark) == [read, "unattended off Other"],
         "row=\(row("Other") != nil) on=\(on("Other")) calls=\(calls(from: mark))")
    drop("omit")

    // The stand-in ends Brief after 4 s, Short after 10 s and Late after 15 s.
    // The read at Brief's deadline fails at once; the read at Short's is held
    // until Late's has passed, and then fails.
    put("status-fails")
    mark = calls().count
    board.set("Brief", on: true, forMin: 480)
    board.set("Short", on: true, forMin: 480)
    board.set("Late", on: true, forMin: 480)
    await need("the timed projects answered") { ["Brief", "Short", "Late"].allSatisfy { row($0)?.busy == false } }
    guard on("Brief"), let shortEnd = row("Short")?.until, let lateEnd = row("Late")?.until else {
      note("setup: the timed projects are on", false, "calls=\(calls(from: mark))")
      finish()
    }
    await need("the read at Brief's deadline failed", 20) { board.loadProblem != nil && !board.loading }
    note("a read that fails leaves the rows as they were",
         on("Brief") && on("Short") && on("Late") && calls(from: mark).filter { $0 == read }.count == 1,
         "Brief=\(on("Brief")) Short=\(on("Short")) Late=\(on("Late")) calls=\(calls(from: mark))")

    // Nothing is asked until Short's deadline, however long that takes here.
    mark = calls().count
    put("status-hangs")
    drop("status-fails")
    let asked = await until(20) { calls().count > mark }
    let next = log().dropFirst(mark).first
    note("a router that is down is not asked again before the next deadline",
         asked && next?.command == read && (next?.at ?? .distantPast) >= shortEnd,
         "asked=\(asked) call=\(next?.command ?? "nil") after Short's deadline by \(next.map { $0.at.timeIntervalSince(shortEnd) } ?? -1) s")
    await need("that read is under way") { board.loading && calls().count == mark + 1 }
    await need("Late's deadline passed during it", 20) { Date() > lateEnd.addingTimeInterval(0.3) }
    await need("it is still held", 1) { board.loading && calls().count == mark + 1 }
    drop("status-hangs")

    // Late's deadline passed while that read was under way: it gets one more.
    let caughtUp = await until(20) {
      board.loadProblem == nil && !board.loading && !on("Brief") && !on("Short") && !on("Late")
    }
    note("a deadline that passed during a failed read gets one more read",
         caughtUp && calls(from: mark) == [read, read],
         "problem=\(board.loadProblem ?? "nil") Brief=\(on("Brief")) Short=\(on("Short")) Late=\(on("Late")) calls=\(calls(from: mark))")
    finish()
  }
}
