// Live proof of the Drawer chat against a running daemon. It drives the real WidgetRoot with
// clicks, typing, and scroll-wheel events, saves a screenshot of each state, and renders video
// frames of sending, streaming, stopping, and reopening. It kills the daemon mid-reply and runs
// the restart command, and forces a turn error by pointing the Operator at a model that does not
// exist, restoring the settings after.
//
// Build it as its own SwiftPM executable over the widget's sources minus main.swift:
//   mkdir -p /tmp/chat-proof/Sources/chat-proof && cd /tmp/chat-proof
//   for f in <widget>/Sources/oo-widget/*.swift; do [ "$(basename $f)" = main.swift ] || ln -sf $f Sources/chat-proof/; done
//   ln -sf <widget>/Sources/oo-widget/Resources Sources/chat-proof/Resources
//   ln -sf <widget>/Tests/ChatProof.swift Sources/chat-proof/
//   a Package.swift with one executableTarget "chat-proof", resources [.process("Resources")], platform macOS 15
//   swift build -c release
// Run against a fresh private temp directory with an onboarded daemon fixture and isolated HOME:
//   root=$(mktemp -d /tmp/wc4-proof.XXXXXX)
//   mkdir "$root/home" "$root/oo"
//   # Prepare "$root/oo" with test onboarding and model settings, then run:
//   HOME="$root/home" OO_HOME="$root/oo" OO_PORT=47791 chat-proof "$root/media" /absolute/repo/oo
// Check the home guard with check-chat-proof-home.sh /absolute/path/to/chat-proof.

import AppKit
import SwiftUI

@main
struct ChatProof {
    @MainActor static func main() throws {
        let arguments = CommandLine.arguments
        let environment = ProcessInfo.processInfo.environment
        guard let home = disposableHome(environment) else {
            FileHandle.standardError.write(Data("ChatProof requires HOME and OO_HOME inside a fresh private /tmp/wc4-proof.* directory.\n".utf8))
            exit(2)
        }
        if arguments.dropFirst() == ["--check-home"] { return }
        guard arguments.count == 3 else {
            FileHandle.standardError.write(Data("Pass a new output directory and the absolute path to the checkout's oo executable.\n".utf8))
            exit(2)
        }
        setvbuf(stdout, nil, _IOLBF, 0)
        let out = URL(fileURLWithPath: arguments[1], isDirectory: true).standardizedFileURL
        let frames = out.appendingPathComponent("frames")
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: false)
        try FileManager.default.createDirectory(at: frames, withIntermediateDirectories: false)
        let discoveryFile = home.appendingPathComponent("daemon.json")
        let settings = home.appendingPathComponent("pi/settings.json")

        func startDaemon() throws -> Process {
            let daemon = Process()
            daemon.executableURL = URL(fileURLWithPath: arguments[2])
            daemon.arguments = ["daemon"]
            daemon.environment = environment.filter { !["OO_AGENT", "OO_AGENT_RUN_LEASE_ID"].contains($0.key) }
            try daemon.run()
            return daemon
        }
        func ownsDiscovery(_ daemon: Process) -> Bool {
            guard daemon.isRunning, let data = try? Data(contentsOf: discoveryFile),
                  let discovery = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
            return discovery["pid"] as? Int32 == daemon.processIdentifier
        }
        var daemon = try startDaemon()
        defer { if daemon.isRunning { daemon.terminate() } }

        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let client = DaemonClient.shared
        let panelScreen = PanelScreen()
        panelScreen.visibleHeight = 900
        let host = NSHostingView(rootView: WidgetRoot().environmentObject(client).environmentObject(panelScreen))
        let window = KeyWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 44), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(red: 0.29, green: 0.32, blue: 0.36, alpha: 1)
        window.contentView = host
        window.setFrameOrigin(.zero)
        window.orderFrontRegardless()
        window.makeKey()

        func fit() {
            let size = host.fittingSize
            if window.frame.size != size { window.setContentSize(size); window.setFrameOrigin(.zero) }
        }
        func render() -> NSBitmapImageRep {
            let image = host.bitmapImageRepForCachingDisplay(in: host.bounds)!
            host.cacheDisplay(in: host.bounds, to: image)
            return image
        }

        // Video frames: the panel on a fixed desk, top-aligned, so every frame has one size.
        var recording = false
        var frameCount = 0
        let desk = NSSize(width: 480, height: 840)
        let recorder = Timer(timeInterval: 0.1, repeats: true) { _ in
            MainActor.assumeIsolated {
                guard recording else { return }
                fit()
                let panel = render()
                let canvas = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(desk.width * 2), pixelsHigh: Int(desk.height * 2),
                                              bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                              colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
                canvas.size = desk
                NSGraphicsContext.saveGraphicsState()
                NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: canvas)
                NSColor(red: 0.29, green: 0.32, blue: 0.36, alpha: 1).setFill()
                NSRect(origin: .zero, size: desk).fill()
                panel.draw(in: NSRect(x: 20, y: desk.height - 20 - host.bounds.height, width: host.bounds.width, height: host.bounds.height))
                NSGraphicsContext.restoreGraphicsState()
                let name = String(format: "%05d.png", frameCount)
                frameCount += 1
                try? canvas.representation(using: .png, properties: [:])!.write(to: frames.appendingPathComponent(name))
            }
        }
        RunLoop.current.add(recorder, forMode: .common)

        func settle(_ seconds: TimeInterval) {
            let end = Date().addingTimeInterval(seconds)
            while Date() < end {
                RunLoop.current.run(until: min(end, Date().addingTimeInterval(0.05)))
                fit()
            }
        }
        func wait(_ what: String, _ seconds: TimeInterval = 240, _ condition: () -> Bool) {
            let deadline = Date().addingTimeInterval(seconds)
            while !condition() && Date() < deadline { settle(0.1) }
            precondition(condition(), "timed out waiting: \(what)")
        }
        func shot(_ name: String) throws {
            fit()
            settle(0.3)
            try render().representation(using: .png, properties: [:])!.write(to: out.appendingPathComponent("\(name).png"))
            print("SHOT \(name).png \(Int(host.bounds.width))×\(Int(host.bounds.height))")
        }
        /// A click at a point measured from the panel's top-left.
        func click(_ x: CGFloat, top y: CGFloat) {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                window.sendEvent(NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: host.bounds.height - y), modifierFlags: [],
                                                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                    context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!)
            }
            settle(0.4)
        }
        func click(_ x: CGFloat, bottom y: CGFloat) { click(x, top: host.bounds.height - y) }
        func hover(_ x: CGFloat, top y: CGFloat) {
            window.sendEvent(NSEvent.mouseEvent(with: .mouseMoved, location: NSPoint(x: x, y: host.bounds.height - y), modifierFlags: [],
                                                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                context: nil, eventNumber: 1, clickCount: 0, pressure: 0)!)
            settle(0.3)
        }
        let bubble: CGFloat = 387, chevron: CGFloat = 414
        func composer() -> NSTextView {
            guard let field = window.firstResponder as? NSTextView else { fatalError("the composer has focus") }
            return field
        }
        func type(_ text: String, paced: Bool = false) {
            let field = composer()
            if paced {
                for character in text {
                    field.insertText(String(character), replacementRange: NSRange(location: NSNotFound, length: 0))
                    settle(0.03)
                }
            } else {
                field.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
            }
        }
        func send(_ text: String, paced: Bool = false) {
            type(text, paced: paced)
            let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                                         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                         context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)!
            window.sendEvent(event)
        }
        func turns(_ chat: String) -> [ChatTurn] { client.chatTurns[chat] ?? [] }
        func thread() -> NSScrollView? {
            func all(_ view: NSView) -> [NSScrollView] { (view as? NSScrollView).map { [$0] } ?? [] + view.subviews.flatMap(all) }
            return all(host).filter { $0.documentView != nil }.max { $0.frame.height < $1.frame.height }
        }
        /// A trackpad scroll the reader makes: began, changed, ended, each phase as its own event.
        func readerScroll(up points: Int32) {
            guard let screen = NSScreen.screens.first else { return }
            let inside = CGPoint(x: 220, y: screen.frame.height - 300)
            for (phase, delta) in [(1, 0), (2, points / 4), (2, points / 4), (2, points / 4), (2, points / 4), (4, 0)] as [(Int64, Int32)] {
                let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: delta, wheel2: 0, wheel3: 0)!
                event.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                event.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
                event.location = inside
                window.sendEvent(NSEvent(cgEvent: event)!)
                settle(0.05)
            }
            settle(0.4)
        }

        wait("the proof daemon owns the discovery file", 20) { ownsDiscovery(daemon) }
        client.start()
        wait("the widget reaches the daemon", 20) { client.online && !client.setupRequired }
        try shot("00-collapsed")

        // Empty, sending, working, answered.
        recording = true
        click(bubble, top: 22)
        precondition(window.firstResponder is NSTextView, "the bubble opens a chat with the composer focused")
        let chatA = client.chatTurns.first { $0.value.isEmpty }!.key
        try shot("01-empty")
        send("Which runs are live right now? Answer in two short sentences.", paced: true)
        // The acknowledgement lands within milliseconds, so this frame renders after one layout pass.
        RunLoop.current.run(until: Date().addingTimeInterval(0.01))
        if turns(chatA).last?.phase == .sending {
            try render().representation(using: .png, properties: [:])!.write(to: out.appendingPathComponent("02-sending.png"))
            print("SHOT 02-sending.png")
        } else {
            print("NOTE the acknowledgement landed before the sending frame")
        }
        wait("the turn runs") { turns(chatA).last?.phase == .running }
        settle(1.5)
        try shot("03-working")
        wait("the reply streams in") { !(turns(chatA).last?.reply.isEmpty ?? true) || turns(chatA).last?.isRunning == false }
        wait("the answer") { turns(chatA).last?.isRunning == false }
        precondition(turns(chatA).last?.phase == .ended(.completed, error: nil), "the first turn completes")
        precondition(turns(chatA).last?.answer.isEmpty == false, "the terminal event carries the final reply")
        settle(1)
        try shot("04-answered")
        print("PASS send: ids returned, reply streamed, answered \(turns(chatA).last!.reply.prefix(80))")

        // A follow-up anchors near the top with the previous turn peeking.
        send("Now ask me one yes-or-no question about which of those runs to look at first. Ask only the question.")
        settle(0.8)
        try shot("05-continue")
        wait("the follow-up answer") { turns(chatA).last?.isRunning == false }
        recording = false
        wait("the attention check marks the chat waiting", 90) { client.chatRow(chatA)?.needsYou == true }
        settle(0.5)
        try shot("05-waiting")
        print("PASS waiting: the follow-up asked the owner and the chat needs you")

        // Scroll up while a long reply streams: the view holds and jump to latest shows.
        send("List 40 numbered one-line tips for reviewing a pull request.")
        wait("the long reply passes a screen") { turns(chatA).last?.reply.count ?? 0 > 1400 || turns(chatA).last?.isRunning == false }
        precondition(turns(chatA).last?.isRunning == true, "the long reply is still streaming")
        settle(0.1)
        func gapToLiveEdge() -> CGFloat {
            let scroll = thread()!
            return scroll.documentView!.frame.height - scroll.contentView.bounds.maxY
        }
        precondition(gapToLiveEdge() < ScrollFollow.tolerance + 2, "reply growth follows the live edge")
        print("PASS live edge: reply growth kept the thread at the bottom")
        readerScroll(up: 400)
        let held = thread()!.contentView.bounds.origin.y
        let length = turns(chatA).last!.reply.count
        settle(2.5)
        let after = thread()!.contentView.bounds.origin.y
        try shot("06-scroll-release")
        precondition(turns(chatA).last!.reply.count > length || turns(chatA).last?.isRunning == false, "the reply kept streaming")
        precondition(abs(after - held) < 1, "the released view holds its place while the reply streams (\(held) → \(after))")
        print("PASS scroll release: view held at \(held) while the reply grew \(length) → \(turns(chatA).last!.reply.count)")
        click(220, bottom: 78)
        settle(1.5)
        let gap = gapToLiveEdge()
        precondition(gap < ScrollFollow.tolerance + 2, "jump to latest returns to the live edge (gap \(gap))")
        try shot("06-jump-to-latest")
        wait("the long reply ends") { turns(chatA).last?.isRunning == false }

        // A new chat, stopped mid-reply with a draft typed meanwhile.
        recording = true
        click(440 - 8 - 16, top: 44 + 22)
        let chatB = client.chatTurns.first { $0.value.isEmpty }!.key
        send("Write a 600-word essay about lighthouses.", paced: true)
        wait("the essay streams") { turns(chatB).last?.reply.count ?? 0 > 150 }
        type("draft kept", paced: true)
        try shot("07-stopping")
        click(408, bottom: 32)
        wait("the stop lands", 30) { turns(chatB).last?.isRunning == false }
        precondition(turns(chatB).last?.phase == .ended(.stopped, error: nil), "Stop ends the turn stopped")
        precondition(composer().string == "draft kept", "the draft stays after Stop")
        settle(1)
        try shot("07-stopped")
        recording = false
        print("PASS stop: the turn ended stopped and the draft stayed")
        composer().string = ""
        client.drafts[chatB] = ""

        // An error: the Operator's model does not exist.
        let saved = try Data(contentsOf: settings)
        var broken = try JSONSerialization.jsonObject(with: saved) as! [String: Any]
        broken["defaultModel"] = "no-such-model"
        try JSONSerialization.data(withJSONObject: broken).write(to: settings, options: .atomic)
        click(440 - 8 - 16, top: 44 + 22)
        let chatC = client.chatTurns.first { $0.value.isEmpty }!.key
        send("Why did the nightly schedule fail?")
        wait("the turn fails", 120) { turns(chatC).last?.isRunning == false }
        try saved.write(to: settings, options: .atomic)
        settle(0.5)
        try shot("08-error")
        guard case .ended(let end, let error) = turns(chatC).last!.phase, end != .completed else { fatalError("the turn errors without a model") }
        print("PASS error: \(end) \(error ?? "")")

        // Unread: collapse before a reply lands; the bubble counts the chat and the session counts stay.
        // A fresh chat, since the failed chat's session keeps the missing model.
        let counts = (client.needsYou, client.working)
        click(440 - 8 - 16, top: 44 + 22)
        let chatE = client.chatTurns.first { $0.value.isEmpty }!.key
        send("Reply with one word: ready.")
        click(bubble, top: 22)
        wait("the reply lands unread", 120) { client.chatRow(chatE)?.unread == true && turns(chatE).last?.isRunning == false }
        try shot("09-unread-collapsed")
        let chatCount = client.chatAttentionCount()
        precondition(chatCount == client.chatAttentionCount(except: chatE) + 1, "an unread reply adds one to the bubble")
        precondition((client.needsYou, client.working) == counts, "the session counts ignore chats")
        print("PASS unread: bubble shows \(chatCount), session counts unchanged \(counts)")

        // History, Done, and reopen.
        click(bubble, top: 22)
        click(24, top: 44 + 22)
        try shot("10-history")
        let rowsShown = groupChats(client.chatRows, running: client.runningChats).flatMap(\.rows).map(\.id)
        precondition(Set([chatA, chatB, chatC, chatE]).isSubset(of: rowsShown), "every chat is in the Drawer")
        // Open the first Needs you chat, the first row under the Drawer's search and its group label,
        // then use its thread's Mark done. Synthetic mouse moves never reach SwiftUI's hover
        // tracking, so the row's hover control is left to a real cursor.
        let waitingChat = groupChats(client.chatRows, running: client.runningChats).first { $0.kind == .needsYou }!.rows[0].id
        click(200, top: 44 + 44 + 33 + 25)
        settle(1)
        try shot("11-waiting-chat")
        click(203, bottom: 75)
        wait("Done lands", 20) { client.chatRow(waitingChat)?.done == true }
        settle(0.5)
        try shot("11-done")
        click(24, top: 44 + 22)
        try shot("11-history-done")
        let doneGroup = groupChats(client.chatRows, running: []).first { $0.rows.contains { $0.id == waitingChat } }!
        precondition(doneGroup.kind == .today, "a Done chat stays in history")
        click(420, top: 300)
        precondition(window.firstResponder is NSTextView, "the scrim closes the Drawer back to the chat")
        print("PASS done: \(waitingChat) marked Done from its thread, listed in \(doneGroup.kind.title)")

        // Reconnecting: kill the daemon mid-reply, then restart it.
        recording = true
        click(bubble, top: 22)
        click(bubble, top: 22)
        let chatD = client.chatTurns.first { $0.value.isEmpty }!.key
        send("Count from 1 to 60, one number per line.", paced: true)
        wait("the count streams") { turns(chatD).last?.reply.count ?? 0 > 20 }
        precondition(ownsDiscovery(daemon), "only the daemon the proof launched may be killed")
        kill(daemon.processIdentifier, SIGKILL)
        daemon.waitUntilExit()
        wait("the widget sees the daemon gone", 20) { !client.online }
        settle(1)
        try shot("12-reconnecting")
        precondition(turns(chatD).last?.isRunning == true, "the turn still reads as running on Owner Operator")
        daemon = try startDaemon()
        wait("the daemon is back", 90) { ownsDiscovery(daemon) && client.online }
        wait("the cut-off turn settles", 60) { turns(chatD).last?.isRunning == false }
        settle(1)
        try shot("13-after-restart")
        print("PASS reconnect: \(turns(chatD).last!.phase) after restart")

        // The chevron collapses the chat and reopens to the session list.
        click(chevron, top: 22)
        precondition(host.bounds.height < 60, "the chevron collapses the chat")
        click(chevron, top: 22)
        settle(0.5)
        try shot("14-reopen")
        let chatIds = Set(client.chatRows.map(\.id))
        precondition(!client.snapshot.rows.contains { chatIds.contains($0.id) }, "the session list holds no widget chat")
        precondition(host.bounds.height > 60 && window.firstResponder as? NSTextView == nil, "reopening lands on the session list")
        settle(1)
        recording = false
        print("PASS reopen: the session list shows, no widget chat among \(client.snapshot.rows.count) rows")
        print("FRAMES \(frameCount)")
    }

    private static func disposableHome(_ environment: [String: String]) -> URL? {
        guard let configured = environment["OO_HOME"], configured.hasPrefix("/"),
              configured == configured.trimmingCharacters(in: .whitespacesAndNewlines),
              let userHome = environment["HOME"], userHome.hasPrefix("/") else { return nil }
        let home = URL(fileURLWithPath: configured, isDirectory: true).resolvingSymlinksInPath()
        let root = home.deletingLastPathComponent()
        let temporary = URL(fileURLWithPath: "/tmp", isDirectory: true).resolvingSymlinksInPath()
        let isolatedUser = URL(fileURLWithPath: userHome, isDirectory: true).resolvingSymlinksInPath()
        let manager = FileManager.default
        let settings = home.appendingPathComponent("pi/settings.json")
        guard settings.resolvingSymlinksInPath() == settings, root.deletingLastPathComponent() == temporary, root.lastPathComponent.hasPrefix("wc4-proof."),
              home.lastPathComponent == "oo", isolatedUser == root.appendingPathComponent("home", isDirectory: true),
              let attributes = try? manager.attributesOfItem(atPath: root.path),
              attributes[.ownerAccountID] as? UInt32 == getuid(),
              attributes[.posixPermissions] as? Int == 0o700,
              !manager.fileExists(atPath: home.appendingPathComponent("daemon.json").path),
              (try? home.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true,
              (try? isolatedUser.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else { return nil }
        return home
    }

}

/// A borderless window refuses key status by default, and the composer needs it to take typing.
final class KeyWindow: NSWindow {
    override var canBecomeKey: Bool { true }
}
