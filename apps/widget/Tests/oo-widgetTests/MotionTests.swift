// What holds still while the owner switches around the widget, measured on the real WidgetRoot in
// the real FloatingPanel. The panel is transparent, ignores the mouse, and never takes the keyboard.

import AppKit
import SwiftUI
import Testing
@testable import oo_widget

@Suite("panel motion", .serialized)
@MainActor
struct MotionTests {
    private let chevron = NSPoint(x: 422, y: 22)
    private let sessionsTab = NSPoint(x: 82, y: 61), chatsTab = NSPoint(x: 220, y: 61), scheduledTab = NSPoint(x: 358, y: 61)

    @Test func theHeaderStaysPutNearTheBottomEdgeUntilThePanelCollapses() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        let bar = panel.placeAtBottom()
        await panel.click(chevron)
        await panel.click(chatsTab)
        let top = panel.frame.maxY
        #expect(top > bar.maxY + 300, "a tall list moves the panel up to fit")
        await panel.click(sessionsTab)
        #expect(panel.frame.maxY == top, "a short tab")
        await panel.click(scheduledTab)
        #expect(panel.frame.maxY == top, "another short tab")
        await panel.click(chatsTab)
        await panel.click(NSPoint(x: 100, y: 143))
        #expect(panel.frame.height < 200 && panel.frame.maxY == top, "a folded section")
        await panel.click(chevron)
        #expect(panel.frame == bar, "collapsing returns the bar to where the owner put it")
        await panel.click(chevron)
        await panel.click(sessionsTab)
        #expect(panel.frame.maxY < top, "a fresh open starts from the bar again")
    }

    @Test func movingTheOpenPanelSetsWhereItStays() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        panel.placeAtBottom()
        await panel.click(chevron)
        await panel.click(chatsTab)
        await panel.click(sessionsTab)
        let moved = NSPoint(x: panel.frame.minX - 40, y: panel.frame.maxY - 30)
        panel.window.setFrameTopLeftPoint(moved)
        await panel.click(scheduledTab)
        #expect(panel.frame.minX == moved.x && panel.frame.maxY == moved.y, "a tab that fits")
        await panel.click(chevron)
        #expect(panel.frame.minX == moved.x && panel.frame.maxY == moved.y, "the collapsed bar")
    }

    @Test func aSectionUnfoldsWithItsRowsAlreadyInPlace() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(chevron)
        await panel.click(chatsTab)
        let today = NSPoint(x: 100, y: 143)
        await panel.click(today)
        #expect(await panel.settlesInItsFirstFrame { panel.press(today) })
    }

    @Test func aSchedulesOtherRunsUnfoldAlreadyInPlace() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(chevron)
        await panel.click(scheduledTab)
        #expect(await panel.settlesInItsFirstFrame { panel.press(NSPoint(x: 18, y: 103)) })
    }

    @Test func markingASessionDoneClosesItsGapWithTheWindow() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(chevron)
        let done = NSPoint(x: 414, y: 135)
        await panel.hover(done)
        await panel.stub.set(sessions: HiddenPanel.sessions(2...3))
        #expect(await panel.settlesInItsFirstFrame { panel.press(done) })
        #expect(await panel.stub.posts.map(\.path) == ["/done"])
    }

    /// One test for three tickers, because each sits for 10 s before it scrolls.
    @Test func theTickerKeepsItsPlaceAndStaysReadable() async throws {
        let opened = try await HiddenPanel(fresh: true), changed = try await HiddenPanel(fresh: true)
        let still = try await HiddenPanel(fresh: true, reduceMotion: true)
        defer { for panel in [opened, changed, still] { panel.close() } }
        let start = opened.ticker, stillStart = still.ticker
        try await Task.sleep(for: .seconds(12))

        #expect((still.ticker == stillStart) == true, "Reduce Motion keeps the line still")

        let scrolling = opened.ticker
        #expect((scrolling != start) == true, "the line scrolls")
        opened.press(chevron)
        try await Task.sleep(for: .milliseconds(150))
        let shift = opened.ticker.shift(from: scrolling)
        #expect(shift.map { (-16...0).contains($0) } == true, "opening leaves the line scrolling from where it was, not \(String(describing: shift))")

        await changed.stub.set(sessions: HiddenPanel.sessions(fresh: true, summary: "A different and equally long status for this one session"))
        await changed.client.refresh()
        await changed.settle()
        #expect(changed.ticker.hasText, "a changed line shows from its start")
    }

    @Test(arguments: [false, true])
    func jumpToLatestScrollsOnlyWithoutReduceMotion(reduceMotion: Bool) async throws {
        let panel = try await HiddenPanel(reduceMotion: reduceMotion)
        defer { panel.close() }
        await panel.click(chevron)
        await panel.click(chatsTab)
        await panel.click(NSPoint(x: 200, y: 171))
        let thread = try #require(panel.scrollView)
        let latest = thread.contentView.bounds.minY
        thread.contentView.scroll(to: .zero)
        thread.reflectScrolledClipView(thread.contentView)
        await panel.settle()
        let away = thread.contentView.bounds.minY
        #expect(latest > away + 300)
        panel.press(NSPoint(x: 220, y: panel.frame.height - 60 - 6 - 14))
        var between = 0
        for _ in 0..<60 {
            try await Task.sleep(for: .milliseconds(8))
            let y = thread.contentView.bounds.minY
            if y > away + 1 && y < latest - 1 { between += 1 }
        }
        #expect(abs(thread.contentView.bounds.minY - latest) < 1)
        #expect(reduceMotion ? between == 0 : between > 0, "\(between) positions between")
    }
}

@MainActor
private final class HiddenPanel {
    let stub = StubChatGateway()
    let client: DaemonClient
    let window: FloatingPanel
    private let host: NSViewController

    var frame: NSRect { window.frame }

    /// The panel makes itself key on a click, which would take typing from the app in front. Only a
    /// transparent panel is kept from it, so other tests' panels behave as they ship.
    private static let neverTakesTheKeyboard: Void = {
        func override(_ name: String, _ make: (Selector, IMP) -> Any) {
            let selector = NSSelectorFromString(name), method = class_getInstanceMethod(NSWindow.self, selector)!
            let block = make(selector, method_getImplementation(method))
            class_addMethod(FloatingPanel.self, selector, imp_implementationWithBlock(block), method_getTypeEncoding(method))
        }
        override("isKeyWindow") { selector, original in
            let original = unsafeBitCast(original, to: (@convention(c) (NSWindow, Selector) -> Bool).self)
            return { $0.alphaValue == 0 || original($0, selector) } as @convention(block) (NSWindow) -> Bool
        }
        override("makeKeyWindow") { selector, original in
            let original = unsafeBitCast(original, to: (@convention(c) (NSWindow, Selector) -> Void).self)
            return { if $0.alphaValue > 0 { original($0, selector) } } as @convention(block) (NSWindow) -> Void
        }
    }()

    static func sessions(_ ids: ClosedRange<Int> = 1...3, fresh: Bool = false, summary: String = "Ready.") -> String {
        let since = fresh ? isoString(Date()) : "2026-01-01T00:00:00.000Z"
        return "[" + ids.map {
            #"{"id":"s\#($0)","repo":"alpha","app":"Claude","topic":"Session \#($0)","statusSummary":"\#(summary)","state":"needs-you","section":"needs-you","lastActive":"2 minutes ago","stateSince":"\#(since)"}"#
        }.joined(separator: ",") + "]"
    }

    init(fresh: Bool = false, reduceMotion: Bool = false) async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        _ = Self.neverTakesTheKeyboard
        let now = isoString(Date())
        await stub.set(sessions: fresh ? Self.sessions(fresh: true, summary: "Every check on the release branch has passed and it waits for you") : Self.sessions())
        await stub.set(chats: "[" + (0..<40).map { #"{"id":"c\#($0)","title":"Chat \#($0)","lastMessageAt":"\#(now)"}"# }.joined(separator: ",") + "]")
        await stub.set(transcript: #"{"chatId":"c0","activeTurnId":null,"turns":[{"turnId":"t0","question":"Q","answer":"\#((1...80).map { "Line \($0)" }.joined(separator: "\\n"))","state":"completed"}]}"#)
        await stub.set(
            schedules: #"[{"id":"ci","name":"Check CI","enabled":true,"trigger":{"kind":"every","everyMs":7200000,"anchorMs":0},"payload":{"kind":"command"},"nextRunAt":null}]"#,
            runs: "[" + (0..<4).map { #"{"id":"r\#($0)","scheduleId":"ci","status":"completed","startedAt":"\#(now)","finishedAt":"\#(now)","error":null,"preview":"Run \#($0)","unread":false}"# }.joined(separator: ",") + "]")
        client = ChatTests().client(stub)
        await client.refresh()
        let screen = PanelScreen()
        let root = WidgetRoot().environmentObject(client).environmentObject(screen)
        // `accessibilityReduceMotion` is read-only, and the system setting belongs to the owner.
        let host = NSHostingController(rootView: root.environment(\._accessibilityReduceMotion, reduceMotion))
        host.sizingOptions = [.preferredContentSize]
        self.host = host
        window = FloatingPanel(contentViewController: host, panelScreen: screen)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.showTopRight()
        await settle()
    }

    func close() { window.orderOut(nil); window.close() }

    func settle() async { try? await Task.sleep(for: .milliseconds(150)) }

    @discardableResult func placeAtBottom() -> NSRect {
        window.setFrameOrigin(NSPoint(x: 300, y: NSScreen.main!.visibleFrame.minY + 16))
        return window.frame
    }

    /// `at` is from the panel's top-left corner.
    func press(_ at: NSPoint) {
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            window.sendEvent(NSEvent.mouseEvent(with: type, location: NSPoint(x: at.x, y: frame.height - at.y), modifierFlags: [],
                                                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!)
        }
    }

    func click(_ at: NSPoint) async { press(at); await settle() }

    func hover(_ at: NSPoint) async {
        guard let area = host.view.trackingAreas.first(where: { $0.owner === host.view }) else { return }
        let location = NSPoint(x: at.x, y: frame.height - at.y), time = ProcessInfo.processInfo.systemUptime
        host.view.mouseEntered(with: NSEvent.enterExitEvent(
            with: .mouseEntered, location: location, modifierFlags: [], timestamp: time, windowNumber: window.windowNumber,
            context: nil, eventNumber: 1, trackingNumber: unsafeBitCast(area, to: Int.self), userData: nil)!)
        host.view.mouseMoved(with: NSEvent.mouseEvent(
            with: .mouseMoved, location: location, modifierFlags: [], timestamp: time, windowNumber: window.windowNumber,
            context: nil, eventNumber: 1, clickCount: 0, pressure: 0)!)
        await settle()
    }

    /// Whether the first picture after the panel changes height is also the last.
    func settlesInItsFirstFrame(after change: () -> Void) async -> Bool {
        let height = frame.height
        change()
        for _ in 0..<500 where frame.height == height { try? await Task.sleep(for: .milliseconds(2)) }
        guard frame.height != height else { return false }
        let first = picture()
        try? await Task.sleep(for: .milliseconds(500))
        return first == picture()
    }

    var scrollView: NSScrollView? {
        func all(_ view: NSView) -> [NSScrollView] { ((view as? NSScrollView).map { [$0] } ?? []) + view.subviews.flatMap(all) }
        return all(host.view).max { $0.frame.height < $1.frame.height }
    }

    /// The part of the ticker that shows whether the panel is open or collapsed.
    var ticker: Strip { Strip(picture(NSRect(x: 60, y: 14, width: 260, height: 16))) }

    /// What the panel draws, one pixel per point; `part` is from the top-left corner.
    private func picture(_ part: NSRect? = nil) -> Picture {
        let view = host.view, bounds = view.bounds
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(bounds.width), pixelsHigh: Int(bounds.height), bitsPerSample: 8,
                                   samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        view.cacheDisplay(in: bounds, to: rep)
        let part = part ?? NSRect(origin: .zero, size: bounds.size), data = rep.bitmapData!
        return (Int(part.minY)..<Int(part.maxY)).map { y in
            (Int(part.minX)..<Int(part.maxX)).map { x in data[y * rep.bytesPerRow + x * 4 + 1] }
        }
    }
}

private typealias Picture = [[UInt8]]

private struct Strip: Equatable {
    private let rows: Picture

    init(_ rows: Picture) { self.rows = rows }

    var hasText: Bool { rows.joined().contains { $0 > 150 } }

    /// How far this strip's middle moved sideways since `earlier`, or nil when it is not here.
    func shift(from earlier: Strip) -> Int? {
        let middle = 90..<170
        func difference(_ dx: Int) -> Int {
            zip(rows, earlier.rows).reduce(0) { sum, pair in
                middle.reduce(sum) { $0 + abs(Int(pair.0[$1 + dx]) - Int(pair.1[$1])) }
            }
        }
        let unmatched = earlier.rows.reduce(0) { sum, row in middle.reduce(sum) { $0 + Int(row[$1]) } }
        guard let best = (-80...80).min(by: { difference($0) < difference($1) }), difference(best) < unmatched / 2 else { return nil }
        return best
    }
}
