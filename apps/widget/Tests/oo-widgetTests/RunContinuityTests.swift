// Tests for leaving an open scheduled run and coming back: where its output is, and when its result
// counts as seen, driven through the whole widget in a real window.

import AppKit
import SwiftUI
import Testing
import Foundation
@testable import oo_widget

/// A daemon whose runs load when the test says so, even for a request the widget has given up on.
private actor RunGateway {
    struct Run {
        let id: String, schedule: String, hour: Int
        var running = false
        var unread: Bool

        var json: String {
            let at = "2026-12-01T\(hour)"
            return #"{"id":"\#(id)","scheduleId":"\#(schedule)","status":"\#(running ? "running" : "completed")","startedAt":"\#(at):00:00.000Z","finishedAt":\#(running ? "null" : "\"\(at):05:00.000Z\""),"error":null,"preview":"x","unread":\#(unread)}"#
        }
    }

    private let stub = StubChatGateway()
    private var runs: [Run]
    private var held: Set<String> = []
    private var waiting: [String: [CheckedContinuation<Void, Never>]] = [:]
    private(set) var seen: [String] = []

    /// Schedule A with an older result behind its latest, then schedule B. Every result is unread.
    init(latestRunning: Bool) {
        runs = [Run(id: "a1", schedule: "s-a", hour: 12, running: latestRunning, unread: !latestRunning),
                Run(id: "a0", schedule: "s-a", hour: 11, unread: true),
                Run(id: "b1", schedule: "s-b", hour: 10, unread: true)]
    }

    func finish(_ id: String) {
        for index in runs.indices where runs[index].id == id { (runs[index].running, runs[index].unread) = (false, true) }
    }

    /// A newer result of the same schedule takes this run's place in the list, as the daemon's limit does.
    func pushOffTheList(_ id: String) {
        for index in runs.indices where runs[index].id == id { runs[index] = Run(id: "a2", schedule: runs[index].schedule, hour: 13, unread: true) }
    }

    func unread(_ id: String) -> Bool { runs.contains { $0.id == id && $0.unread } }

    func hold(_ run: String) { held.insert(run) }
    func isLoading(_ run: String) -> Bool { waiting[run]?.isEmpty == false }
    func finishLoading(_ run: String) {
        held.remove(run)
        for request in waiting.removeValue(forKey: run) ?? [] { request.resume() }
    }

    func fetch(_ path: String) async throws -> Data {
        if path == "/schedules" {
            let rows = [("s-a", "Schedule A"), ("s-b", "Schedule B")].map {
                #"{"id":"\#($0.0)","name":"\#($0.1)","enabled":true,"trigger":{"kind":"every","everyMs":7200000,"anchorMs":0},"payload":{"kind":"command"},"nextRunAt":null}"#
            }
            return Data("[\(rows.joined(separator: ","))]".utf8)
        }
        if path == "/schedule-runs" { return Data("[\(runs.map(\.json).joined(separator: ","))]".utf8) }
        guard path.hasPrefix("/schedule-runs/") else { return try await stub.fetch(path) }
        let run = String(path.dropFirst("/schedule-runs/".count))
        if held.contains(run) { await withCheckedContinuation { waiting[run, default: []].append($0) } }
        let lines = (1...300).map { "\(run) line \($0) " + String(repeating: "#", count: $0 % 29) }.joined(separator: "\\n")
        return Data(#"{"id":"\#(run)","stdoutTail":"\#(lines)","stderrTail":null}"#.utf8)
    }

    /// As the daemon does: a seen run covers every result of its schedule that finished by then.
    func post(_ path: String) {
        guard path.hasPrefix("/schedule-runs/"), path.hasSuffix("/seen") else { return }
        seen.append(path.components(separatedBy: "/")[2])
        guard let run = runs.first(where: { $0.id == seen.last }) else { return }
        for index in runs.indices where runs[index].schedule == run.schedule && runs[index].hour <= run.hour { runs[index].unread = false }
    }
}

/// What each frame showed of the open run, from the moment recording starts.
@MainActor
private final class Frames {
    private(set) var offsets: [CGFloat] = []
    private(set) var first: Data?
    private var observer: CFRunLoopObserver?

    init(_ window: NativeChatWindow) {
        // Core Animation commits a frame from an observer of order 2000000, so this one follows it.
        observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 2_000_001) { [weak self, weak window] _, _ in
            MainActor.assumeIsolated {
                guard let self, let window else { return }
                let committed = window.frame.height
                window.fit()
                // A pass that resizes the window is not a frame: its content is laid out for the old size.
                guard committed == window.frame.height, window.frame.height == 760, let scroll = window.threadScrollView else { return }
                self.offsets.append(scroll.contentView.bounds.minY)
                if self.first == nil { self.first = window.output }
            }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
    }

    func stop() { CFRunLoopObserverInvalidate(observer) }
}

private extension NativeChatWindow {
    /// The pixels of the run's output, without the scroller at its right edge.
    var output: Data? {
        guard let view = contentView, let scroll = threadScrollView else { return nil }
        var area = scroll.convert(scroll.bounds, to: view)
        area.size.width -= 20
        guard let bitmap = view.bitmapImageRepForCachingDisplay(in: area) else { return nil }
        view.cacheDisplay(in: area, to: bitmap)
        return bitmap.tiffRepresentation
    }
}

@Suite("run continuity", .serialized)
@MainActor
struct RunContinuityTests {
    enum Absence: CaseIterable { case settled, reversed, collapsed }
    enum Exit: CaseIterable { case back, tab, collapse }

    private let sessionsX: CGFloat = 80, scheduledX: CGFloat = 360, tabTop: CGFloat = 44 + 17, chevron: CGFloat = 422

    private func open(holding held: String? = nil, latestRunning: Bool = false) async -> (gateway: RunGateway, client: DaemonClient, window: NativeChatWindow) {
        let gateway = RunGateway(latestRunning: latestRunning)
        if let held { await gateway.hold(held) }
        let client = DaemonClient(
            discover: { DaemonClient.Discovery(port: 1, authToken: "t") },
            fetchData: { path, _ in try await gateway.fetch(path) },
            postData: { path, _, _ in await gateway.post(path) },
            exchange: { _, _, _ in throw URLError(.badURL) },
            turnEvents: { _, _, _ in AsyncThrowingStream { $0.finish() } }
        )
        await client.refresh()
        let screen = PanelScreen()
        screen.visibleHeight = 900
        let window = NativeChatWindow(WidgetRoot().environmentObject(client).environmentObject(screen), fit: true)
        await window.settle()
        window.click(x: chevron, top: 22)
        await window.settle()
        window.click(x: scheduledX, top: tabTop)
        await window.settle()
        return (gateway, client, window)
    }

    /// Open a schedule's shown run from the list, which has one equal row per schedule.
    private func openRow(_ index: Int, in window: NativeChatWindow) async {
        let top: CGFloat = 44 + 36 + 6, row = (window.frame.height - top - 10) / 2
        window.click(x: 200, top: top + row * (CGFloat(index) + 0.5))
        await window.settle()
    }

    private func leave(_ exit: Exit, _ window: NativeChatWindow) {
        switch exit {
        case .back: window.click(x: 22, top: 44 + 36 + 20)
        case .tab: window.click(x: sessionsX, top: tabTop)
        case .collapse: window.click(x: chevron, top: 22)
        }
    }

    private func comeBack(from exit: Exit, _ window: NativeChatWindow) async {
        switch exit {
        case .back: return await openRow(0, in: window)
        case .tab: window.click(x: scheduledX, top: tabTop)
        case .collapse: window.click(x: chevron, top: 22)
        }
        await window.settle()
    }

    private func scrollOutput(to y: CGFloat, in window: NativeChatWindow) async throws {
        let scroll = try #require(window.threadScrollView)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
        scroll.reflectScrolledClipView(scroll.contentView)
        await window.settle()
        #expect(scroll.contentView.bounds.minY == y)
    }

    private func expectSeen(_ runs: [String], _ gateway: RunGateway, sourceLocation: SourceLocation = #_sourceLocation) async {
        let seen = await gateway.seen
        #expect(seen == runs, sourceLocation: sourceLocation)
    }

    @Test(arguments: Absence.allCases)
    func aReturnShowsTheSamePassageInTheSamePlaceFromItsFirstFrame(absence: Absence) async throws {
        let (_, _, window) = await open()
        defer { window.close() }
        await openRow(0, in: window)
        let top = try #require(window.output)
        try await scrollOutput(to: 500, in: window)
        let left = try #require(window.output)
        #expect(left != top, "the pixels tell one passage from another")

        let exit: Exit = absence == .collapsed ? .collapse : .tab
        leave(exit, window)
        if absence == .reversed {
            try await Task.sleep(for: .milliseconds(16))
            window.fit()
        } else {
            await window.settle()
        }
        let frames = Frames(window)
        defer { frames.stop() }
        await comeBack(from: exit, window)
        #expect(!frames.offsets.isEmpty && frames.offsets.allSatisfy { $0 == 500 }, "offset in each frame: \(frames.offsets)")
        #expect(frames.first == left, "the first frame shows what was left")
    }

    @Test func scrollingOnAfterAReturnHoldsItsPlaceAndIsWhatTheNextReturnShows() async throws {
        let (_, client, window) = await open()
        defer { window.close() }
        await openRow(0, in: window)
        try await scrollOutput(to: 500, in: window)
        leave(.tab, window)
        await window.settle()
        await comeBack(from: .tab, window)

        window.scrollUp()
        await window.settle()
        let reached = try #require(window.threadScrollView).contentView.bounds.minY
        #expect(reached < 500, "the wheel moved the output")
        client.drafts[DaemonClient.runDraft("a1")] = "a question\non\nfour\nlines"
        await client.refresh()
        await window.settle()
        #expect(window.threadScrollView?.contentView.bounds.minY == reached, "a taller composer moves nothing")

        leave(.tab, window)
        await window.settle()
        await comeBack(from: .tab, window)
        #expect(window.threadScrollView?.contentView.bounds.minY == reached)
    }

    @Test func aRunOpenedFreshFromTheListStartsAtItsTop() async throws {
        let (_, _, window) = await open()
        defer { window.close() }
        await openRow(0, in: window)
        let top = try #require(window.output)
        try await scrollOutput(to: 500, in: window)
        leave(.back, window)
        await window.settle()

        let frames = Frames(window)
        defer { frames.stop() }
        await openRow(0, in: window)
        #expect(!frames.offsets.isEmpty && frames.offsets.allSatisfy { $0 == 0 }, "offset in each frame: \(frames.offsets)")
        #expect(frames.first == top)
    }

    @Test func aRunLeftBeforeItLoadsStaysUnreadWhileAnotherIsOpen() async throws {
        let (gateway, client, window) = await open(holding: "a1")
        defer { window.close() }
        await openRow(0, in: window)
        #expect(await gateway.isLoading("a1"))
        leave(.back, window)
        await window.settle()
        await openRow(1, in: window)
        let composer = try #require(window.firstResponder as? NSTextView, "B is ready to type in")

        await gateway.finishLoading("a1")
        await ChatTests().until { client.runDetails["a1"] != nil }
        await window.settle()
        #expect(window.firstResponder === composer)
        window.press("x", code: 7)
        #expect(client.drafts[DaemonClient.runDraft("b1")] == "x")
        await expectSeen(["b1"], gateway)
        #expect(client.scheduleRun("a1")?.run.unread == true && client.scheduleRun("a0")?.run.unread == true)
    }

    @Test(arguments: Exit.allCases)
    func aRunLeftBeforeItLoadsIsSeenOnceWhenAReturnShowsIt(exit: Exit) async throws {
        let (gateway, client, window) = await open(holding: "a1")
        defer { window.close() }
        await openRow(0, in: window)
        #expect(await gateway.isLoading("a1"))
        leave(exit, window)
        await window.settle()
        await gateway.finishLoading("a1")
        await ChatTests().until { client.runDetails["a1"] != nil }
        await window.settle()
        await expectSeen([], gateway)
        #expect(client.scheduleRun("a1")?.run.unread == true && client.scheduleRun("a0")?.run.unread == true)

        await comeBack(from: exit, window)
        await ChatTests().until { await !gateway.seen.isEmpty }
        await window.settle()
        leave(.tab, window)
        await window.settle()
        await comeBack(from: .tab, window)
        await expectSeen(["a1"], gateway)
    }

    @Test(arguments: [Exit.tab, .collapse], [true, false])
    func aRunThatLeavesTheListBeforeItLoadsStaysOpenUntilBack(exit: Exit, loadsWhileAway: Bool) async throws {
        let (gateway, client, window) = await open(holding: "a1")
        defer { window.close() }
        await openRow(0, in: window)
        #expect(await gateway.isLoading("a1"))
        for (character, code) in [("a", 0), ("b", 11), ("c", 8), ("d", 2)] as [(String, UInt16)] { window.press(character, code: code) }
        try #require(window.firstResponder as? NSTextView).setSelectedRange(NSRange(location: 1, length: 2))

        leave(exit, window)
        await window.settle()
        await gateway.pushOffTheList("a1")
        await client.refresh()
        #expect(client.schedules.flatMap(\.runs).map(\.id).contains("a1") == false)
        if loadsWhileAway {
            await gateway.finishLoading("a1")
            await ChatTests().until { client.runDetails["a1"] != nil }
            await window.settle()
        }
        await expectSeen([], gateway)

        await comeBack(from: exit, window)
        let composer = try #require(window.firstResponder as? NSTextView, "the run is open")
        #expect(composer.selectedRange() == NSRange(location: 1, length: 2))
        window.press("X", code: 7)
        #expect(client.drafts[DaemonClient.runDraft("a1")] == "aXd")
        if !loadsWhileAway {
            await expectSeen([], gateway)
            await gateway.finishLoading("a1")
        }
        await ChatTests().until { await !gateway.seen.isEmpty }
        await window.settle()
        leave(exit, window)
        await window.settle()
        await comeBack(from: exit, window)
        await expectSeen(["a1"], gateway)
        #expect(await gateway.unread("a2"), "the newer result has not been shown")

        leave(.back, window)
        await window.settle()
        #expect(!(window.firstResponder is NSTextView), "the list is showing")
    }

    /// Open the run that is going. Its schedule's row opens the older result that waits, so this
    /// one is the first under it once unfolded.
    private func openRunning(_ client: DaemonClient, _ window: NativeChatWindow) async throws {
        let row = (window.frame.height - 96) / 2
        window.click(x: 15, top: 44 + 36 + 6 + 17)
        await window.settle()
        window.click(x: 200, top: 44 + 36 + 6 + row + 13)
        await window.settle()
        try #require(window.firstResponder is NSTextView && window.frame.height < 760 && client.runDetails["a0"] == nil)
    }

    @Test func aRunOpenedWhileItIsGoingIsSeenOnceItsResultShows() async throws {
        let (gateway, client, window) = await open(latestRunning: true)
        defer { window.close() }
        try await openRunning(client, window)
        await expectSeen([], gateway)

        await gateway.finish("a1")
        await client.refresh()
        await ChatTests().until { await !gateway.seen.isEmpty }
        await window.settle()
        await expectSeen(["a1"], gateway)
    }

    @Test func aResultThatLandedBeforeTheWidgetHeardStaysUnreadUntilItShows() async throws {
        let (gateway, client, window) = await open(holding: "a1", latestRunning: true)
        defer { window.close() }
        await gateway.finish("a1")
        try await openRunning(client, window)
        leave(.tab, window)
        await window.settle()
        #expect(await gateway.unread("a1"), "its output never showed")

        await gateway.finishLoading("a1")
        await client.refresh()
        await comeBack(from: .tab, window)
        await ChatTests().until { await !gateway.seen.isEmpty }
        await expectSeen(["a1"], gateway)
    }
}
