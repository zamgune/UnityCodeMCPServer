// Drives the "Unity 무인 모드" window's state handling (SwitchBoard) without a
// window, against the stand-in admin command in the directory given as its
// argument, and prints what it saw as JSON. unattended-switch.test.mjs compiles
// this together with the app's source and asserts on the output.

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
    func calls() -> [String] {
      ((try? String(contentsOfFile: "\(dir)/calls.log", encoding: .utf8)) ?? "")
        .split(separator: "\n").map(String.init)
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
    func row(_ name: String) -> SwitchBoard.Row? {
      board.rows.first { $0.name == name }
    }
    func on(_ name: String) -> Bool { row(name)?.enabled == true }
    func settled(_ names: String...) -> Bool {
      !board.loading && names.allSatisfy { row($0)?.busy == false }
    }
    let read = "status --timeout-sec 10"

    // A read asked for while one is under way follows it.
    board.refresh()
    board.refresh()
    _ = await until(15) { !board.loading && calls().count >= 2 }
    await wait(0.3)
    note("a read asked for during a read follows it", calls() == [read, read], "\(calls())")

    // A refusal stays when a switch that was already queued then succeeds.
    board.set("Refused", on: true, forMin: 480)
    board.set("Plain", on: true, forMin: 480)
    _ = await until(15) { settled("Refused", "Plain") }
    note("a refusal survives a switch that was already queued",
         (board.switchProblem ?? "").hasPrefix("Refused:") && on("Plain") && !on("Refused"),
         "problem=\(board.switchProblem ?? "nil") Plain=\(on("Plain")) Refused=\(on("Refused"))")

    // The next thing the user asks for takes it off.
    board.set("Other", on: true, forMin: nil)
    note("a new switch takes the refusal off", board.switchProblem == nil, "problem=\(board.switchProblem ?? "nil")")
    _ = await until(15) { settled("Other") }

    // An answer that was lost says nothing about the switch: the state is read.
    var mark = calls().count
    board.set("Lost", on: true, forMin: nil)
    _ = await until(15) { settled("Lost") && calls().count >= mark + 2 }
    note("a lost answer is followed by a read of the real state",
         on("Lost") && (board.switchProblem ?? "").hasPrefix("Lost:")
           && Array(calls().dropFirst(mark)) == ["unattended on Lost", read],
         "Lost=\(on("Lost")) problem=\(board.switchProblem ?? "nil") calls=\(Array(calls().dropFirst(mark)))")

    // The stand-in ends Brief after 4 s and Short after 12 s. The read at
    // Brief's expiry fails; Short's expiry must still be read.
    board.set("Brief", on: true, forMin: 480)
    board.set("Short", on: true, forMin: 480)
    _ = await until(15) { settled("Brief", "Short") }
    FileManager.default.createFile(atPath: "\(dir)/down", contents: nil)
    let failed = await until(15) { board.loadProblem != nil && !board.loading }
    note("a read that fails leaves the rows as they were", failed && on("Brief") && on("Short"),
         "failed=\(failed) Brief=\(on("Brief")) Short=\(on("Short"))")
    mark = calls().count
    try? FileManager.default.removeItem(atPath: "\(dir)/down")
    await wait(2.5)
    note("a router that is down is not asked in a loop", calls().count == mark,
         "calls after the failed read: \(Array(calls().dropFirst(mark)))")
    let caughtUp = await until(20) { board.loadProblem == nil && !on("Brief") && !on("Short") }
    note("the next expiry is still read after a failed one", caughtUp,
         "problem=\(board.loadProblem ?? "nil") Brief=\(on("Brief")) Short=\(on("Short"))")

    let data = (try? JSONSerialization.data(withJSONObject: seen)) ?? Data("[]".utf8)
    FileHandle.standardOutput.write(data + Data("\n".utf8))
  }
}
