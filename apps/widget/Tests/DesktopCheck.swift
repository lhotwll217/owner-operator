// Watches the desktop while the widget tests run, and says whether the owner could have noticed them.
// It only reads.
//
//   swiftc -o /tmp/desktop-check Tests/DesktopCheck.swift
//   /tmp/desktop-check swift test
//
// About ten times a second until the command ends it reads the windows on screen that the command's
// processes own and their opacity (window server), the frontmost app (NSWorkspace), the process that
// receives typing, and the general clipboard's change count. The owner may switch apps or copy during
// a run, so each change is listed with the process it went to.
//
// The process that receives typing comes from SkyLight's private SLPSGetTypingFocusProcess, because a
// panel can take the keyboard without becoming frontmost and no public call reports that for every app.
// Accessibility reports it for some apps, given access for the terminal, and is compared when it does.

import AppKit

func parents() -> [pid_t: pid_t] {
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_ALL], size = 0
    sysctl(&mib, 3, nil, &size, nil, 0)
    var list = [kinfo_proc](repeating: kinfo_proc(), count: size / MemoryLayout<kinfo_proc>.stride + 32)
    size = list.count * MemoryLayout<kinfo_proc>.stride
    sysctl(&mib, 3, &list, &size, nil, 0)
    return Dictionary(list.prefix(size / MemoryLayout<kinfo_proc>.stride).map { ($0.kp_proc.p_pid, $0.kp_eproc.e_ppid) }, uniquingKeysWith: { a, _ in a })
}

let typingFocus = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
    .flatMap { dlsym($0, "SLPSGetTypingFocusProcess") }
    .map { unsafeBitCast($0, to: (@convention(c) () -> pid_t).self) }

func accessibilityFocus() -> pid_t? {
    var value: CFTypeRef?, pid: pid_t = 0
    guard AXUIElementCopyAttributeValue(AXUIElementCreateSystemWide(), kAXFocusedApplicationAttribute as CFString, &value) == .success,
          AXUIElementGetPid(value as! AXUIElement, &pid) == .success else { return nil }
    return pid
}

func name(_ pid: pid_t) -> String { "\(NSRunningApplication(processIdentifier: pid)?.localizedName ?? "process") (\(pid))" }

let command = Process()
command.executableURL = URL(fileURLWithPath: "/usr/bin/env")
command.arguments = Array(CommandLine.arguments.dropFirst())
let started = Date()
try command.run()

var ours: Set<pid_t> = [command.processIdentifier], samples = 0, compared = 0, agreed = 0, nextTree = Date()
var windows = Set<Int>(), visible: [String] = [], changes: [String] = [], taken = false
var front: pid_t?, focus: pid_t?
let clipboard = NSPasteboard.general.changeCount
var copies = clipboard

func note(_ what: String) { changes.append(String(format: "  %6.2f s  ", Date().timeIntervalSince(started)) + what) }

while command.isRunning {
    RunLoop.current.run(until: Date().addingTimeInterval(0.01))
    if Date() >= nextTree {
        let parent = parents()
        var grew = true
        while grew {
            let more = parent.filter { ours.contains($0.value) && !ours.contains($0.key) }.keys
            ours.formUnion(more)
            grew = !more.isEmpty
        }
        nextTree = Date().addingTimeInterval(0.1)
    }
    samples += 1
    for window in CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? [] {
        guard let owner = window[kCGWindowOwnerPID as String] as? pid_t, ours.contains(owner),
              let number = window[kCGWindowNumber as String] as? Int else { continue }
        windows.insert(number)
        let alpha = window[kCGWindowAlpha as String] as? Double ?? 1
        if alpha > 0 { visible.append("window \(number), opacity \(alpha), \(window[kCGWindowBounds as String] ?? "")") }
    }
    if let now = NSWorkspace.shared.frontmostApplication?.processIdentifier {
        if let front, front != now { note("frontmost app: \(name(front)) to \(name(now))") }
        if ours.contains(now) { taken = true }
        front = now
    }
    if let now = typingFocus?() {
        if let focus, focus != now { note("keyboard focus: \(name(focus)) to \(name(now))") }
        if ours.contains(now) { taken = true }
        focus = now
        if let other = accessibilityFocus() {
            compared += 1
            if other == now { agreed += 1 }
        }
    }
    let count = NSPasteboard.general.changeCount
    if count != copies { note("clipboard change count: \(copies) to \(count)") }
    copies = count
}

print("""

Desktop check: \(samples) samples in \(Int(Date().timeIntervalSince(started))) s, command exit \(command.terminationStatus)
  Test windows on screen: \(windows.count). Samples with a visible one: \(visible.count)\(visible.first.map { ", first \($0)" } ?? "")
  The tests held the front or the keyboard: \(taken ? "YES" : "never")
  Keyboard focus: \(focus == nil ? "NOT READ" : "read in every sample; Accessibility agreed in \(agreed) of \(compared) it could read")
  Clipboard change count: \(clipboard) before, \(copies) after
  Changes of front app, focus, or clipboard: \(changes.count)
""")
changes.forEach { print($0) }
exit(!visible.isEmpty || taken || focus == nil ? 1 : command.terminationStatus)
