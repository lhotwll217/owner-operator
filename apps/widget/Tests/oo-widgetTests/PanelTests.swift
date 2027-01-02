// Tests for the panel's three tabs: where navigation lands, how schedules and their runs read, and
// the run-seen and ask-about-a-run flows over stubbed Gateway seams and a real window.

import AppKit
import SwiftUI
import Testing
import Foundation
@testable import oo_widget

@Suite("panel navigation")
struct PanelNavTests {
    @Test func eachTabReopensAsItWasLeft() {
        var nav = PanelNav()
        nav.show(.chats)
        #expect(nav.open && nav.tab == .chats && nav.chat == nil, "the bubble opens the list, never a blank chat")
        nav.openChat("c1")
        nav.select(.scheduled)
        nav.openRun("r1")
        nav.select(.sessions)
        nav.open.toggle()
        nav.show(.chats)
        #expect(nav.chat == "c1")
        nav.select(.scheduled)
        #expect(nav.run == "r1")
        nav.back()
        #expect(nav.run == nil && nav.chat == "c1", "back leaves the other tab alone")
    }

    @Test func choosingTheShownTabReturnsToItsList() {
        var nav = PanelNav()
        nav.openChat("c1")
        nav.select(.chats)
        #expect(nav.chat == nil && nav.tab == .chats)
    }
}

private let schedulesJSON = """
[{"id":"never","name":"Dependency scan","enabled":true,"trigger":{"kind":"cron","expression":"10 18 * * 0","timeZone":"UTC"},"payload":{"kind":"prompt"},"nextRunAt":"2026-12-06T18:10:00.000Z"},
 {"id":"ci","name":"Check CI on main","enabled":true,"trigger":{"kind":"every","everyMs":7200000,"anchorMs":0},"payload":{"kind":"command"},"nextRunAt":"2026-12-01T12:00:00.000Z"},
 {"id":"am","name":"Morning summary","enabled":true,"trigger":{"kind":"future-kind"},"payload":{"kind":"prompt"},"nextRunAt":null}]
"""
private let runsJSON = """
[{"id":"am1","scheduleId":"am","status":"completed","startedAt":"2026-12-01T08:45:00.000Z","finishedAt":"2026-12-01T08:46:00.000Z","error":null,"preview":"**Two** sessions need a decision","unread":true},
 {"id":"am0","scheduleId":"am","status":"completed","startedAt":"2026-11-30T08:45:00.000Z","finishedAt":"2026-11-30T08:46:00.000Z","error":null,"preview":"Quiet night","unread":true},
 {"id":"ci1","scheduleId":"ci","status":"failed","startedAt":"2026-12-01T10:00:00.000Z","finishedAt":"2026-12-01T10:05:00.000Z","error":"timed out after 300s","preview":null,"unread":true}]
"""

@Suite("schedules")
struct ScheduleTests {
    private let now = parseISODate("2026-12-01T10:00:00.000Z")!
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/London")!
        calendar.locale = Locale(identifier: "en_US_POSIX")
        return calendar
    }

    private func schedule(_ trigger: String, next: String? = nil, enabled: Bool = true) throws -> ScheduleRow {
        let json = """
        {"id":"a","name":"n","enabled":\(enabled),"trigger":\(trigger),"payload":{"kind":"prompt"},"nextRunAt":\(next.map { "\"\($0)\"" } ?? "null")}
        """
        return try JSONDecoder().decode(ScheduleRow.self, from: Data(json.utf8))
    }

    private func run(_ status: ScheduleRunStatus, error: String? = nil, preview: String? = nil) -> ScheduleRunRow {
        ScheduleRunRow(id: "r", scheduleId: "a", status: status, startedAt: "2026-12-01T09:59:22.000Z",
                       finishedAt: nil, error: error, preview: preview, unread: false)
    }

    @Test(arguments: [
        ("45 8 * * 1-5", "Weekdays 8:45"), ("10 18 * * 0", "Sundays 18:10"), ("0 9 * * *", "Daily 9:00"), ("0 9 * * 6,0", "Weekends 9:00"),
        ("*/15 * * * *", "Every 15m"), ("5 * * * *", "Hourly at :05"), ("0 */4 * * *", "Every 4h"),
        ("0 9 1 * *", "0 9 1 * *"), ("0 9-17 * * *", "0 9-17 * * *"), ("0 9 * * 9", "0 9 * * 9"),
    ])
    func everydayCronShapesReadInWords(expression: String, label: String) {
        #expect(cronLabel(expression, timeZone: "Europe/London", now: now, calendar: calendar) == label)
    }

    @Test func aCronInAnotherTimeZoneNamesIt() {
        #expect(cronLabel("0 9 * * *", timeZone: "America/New_York", now: now, calendar: calendar) == "Daily 9:00 New York time")
    }

    @Test func cadenceSaysWhenAScheduleRunsAndRunsNext() throws {
        let label = { (row: ScheduleRow) in cadenceLabel(row, now: now, calendar: calendar) }
        let everyTwoHours = #"{"kind":"every","everyMs":7200000,"anchorMs":0}"#
        #expect(label(try schedule(everyTwoHours, next: "2026-12-01T10:39:30.000Z")) == "Every 2h, next in 40m")
        #expect(label(try schedule(everyTwoHours, next: "2026-12-01T13:50:00.000Z")) == "Every 2h, next in 4h")
        #expect(label(try schedule(everyTwoHours, enabled: false)) == "Every 2h, off")
        var once = try schedule(#"{"kind":"at","at":"2026-12-01T09:00:00.000Z"}"#, enabled: false)
        #expect(label(once) == "Once, off", "turned off before it ran")
        once.runs = [run(.completed)]
        #expect(label(once) == "Once", "a one-time schedule is off because it ran")
        #expect(label(try schedule(#"{"kind":"at","at":"2026-12-20T09:00:00.000Z"}"#, next: "2026-12-20T09:00:00.000Z")) == "Once, next 20 Dec")
        #expect(label(try schedule(#"{"kind":"needs-you"}"#)) == "When a session needs you")
        #expect(label(try schedule(#"{"kind":"later"}"#)) == "Scheduled")
    }

    @Test func aRunReadsAsItsOutcome() {
        #expect(runLine(run(.running), now: now) == "Running for 38s")
        #expect(runLine(run(.completed, preview: "# **All** `green`")) == "All green")
        #expect(runLine(run(.completed)) == "No output")
        #expect(runLine(run(.failed, error: "timed out after 300s", preview: "partial")) == "Failed. Timed out after 300s")
        #expect(runLine(run(.interrupted, error: "daemon restarted during execution")) == "Cut off. Daemon restarted during execution")
    }

    @Test func aFailedRunShowsItsErrorOutput() throws {
        let detail = try JSONDecoder().decode(ScheduleRunDetail.self, from: Data(#"{"id":"r","stdoutTail":"checked 3\n","stderrTail":"boom\n"}"#.utf8))
        #expect(detail.output(failed: true) == "checked 3\n\nboom")
        #expect(detail.output(failed: false) == "checked 3")
    }

    @Test func aQuestionAboutARunKeepsItsReferenceOutOfSight() {
        let prompt = RunQuestion.prompt("Why?\nReally", schedule: #"Check "CI" on main"#, runId: "r-1")
        #expect(RunQuestion(prompt).text == "Why?\nReally")
        #expect(RunQuestion(prompt).schedule == #"Check "CI" on main"#)
        #expect(RunQuestion("plain").text == "plain" && RunQuestion("plain").schedule == nil)
        #expect(RunQuestion.title(#"Why? (About the scheduled run of "Check C…"#) == "Why?")
        #expect(RunQuestion.title("Why? (About the sche…") == "Why?" && RunQuestion.title("Why (really)…") == "Why (really)…")
    }

    @Test func aWaitingRowShowsAndOpensTheResultThatWaits() throws {
        var row = try schedule(#"{"kind":"every","everyMs":300000,"anchorMs":0}"#)
        let quiet = ScheduleRunRow(id: "quiet", scheduleId: "a", status: .completed, startedAt: nil, finishedAt: nil, error: nil, preview: nil, unread: false)
        let failure = ScheduleRunRow(id: "failure", scheduleId: "a", status: .failed, startedAt: nil, finishedAt: nil, error: "x", preview: nil, unread: true)
        row.runs = [quiet, failure]
        #expect(row.waiting && row.headline?.id == "failure")
        row.runs[1].unread = false
        #expect(!row.waiting && row.headline?.id == "quiet")
    }

    @Test @MainActor func anOpenRunStaysOpenWhenItLeavesTheList() async throws {
        let stub = StubChatGateway()
        await stub.set(schedules: schedulesJSON, runs: runsJSON)
        await stub.set(runDetail: #"{"id":"ci1","stdoutTail":"x","stderrTail":null}"#)
        let client = ChatTests().client(stub)
        #expect(!client.schedulesLoaded)
        await client.refresh()
        #expect(client.schedulesLoaded)
        #expect(await client.loadRun("ci1"))
        await stub.set(schedules: schedulesJSON, runs: "[]")
        await client.refresh()
        #expect(client.scheduleRun("ci1")?.schedule.name == "Check CI on main" && client.scheduleRun("am1") == nil)
    }

    @Test @MainActor func schedulesListLastRunFirstAndOpeningTheLatestClearsTheOlder() async throws {
        let stub = StubChatGateway()
        await stub.set(schedules: schedulesJSON, runs: runsJSON)
        let client = ChatTests().client(stub)
        await client.refresh()
        #expect(client.schedules.map(\.id) == ["ci", "am", "never"])
        #expect(client.waitingSchedules == 2, "a schedule counts once however many results wait")

        await stub.failNextSeenWrite()
        client.markRunSeen("am1")
        #expect(client.scheduleRun("am0")?.run.unread == false && client.waitingSchedules == 1, "it clears before the daemon answers")
        await ChatTests().until { await stub.posts.count == 1 }
        await client.refresh()
        await ChatTests().until { await stub.posts.count == 2 }
        #expect(await stub.posts.map(\.path) == ["/schedule-runs/am1/seen", "/schedule-runs/am1/seen"], "a failed write is sent again")
    }

    @Test @MainActor func aDaemonWithoutScheduleRunsStillShowsSessionsAndChats() async {
        let stub = StubChatGateway()
        await stub.set(chats: #"[{"id":"c1","title":"t"}]"#)
        await stub.set(schedules: "no", runs: "no")
        let client = ChatTests().client(stub)
        await client.refresh()
        #expect(client.online && client.chatRows.count == 1 && client.schedules.isEmpty)
    }

    @Test @MainActor func askingAboutARunStartsAChatThatNamesIt() async throws {
        let stub = StubChatGateway()
        await stub.set(schedules: schedulesJSON, runs: runsJSON)
        await stub.set(scripts: [[(1, .end(.completed, text: "The build hung.", error: nil))]])
        let client = ChatTests().client(stub)
        await client.refresh()
        #expect(client.askAboutRun("ci1") == nil, "an empty question sends nothing")
        client.drafts[DaemonClient.runDraft("ci1")] = "Why did it time out?"
        let chat = try #require(client.askAboutRun("ci1"))
        #expect(client.drafts[DaemonClient.runDraft("ci1")] == "")
        #expect(client.chatRow(chat)?.title == "Why did it time out?")
        await ChatTests().until { client.chatTurns[chat]?.last?.isRunning == false }
        let prompt = try #require(await stub.sends.first?["prompt"])
        #expect(prompt.contains("ci1") && RunQuestion(prompt).schedule == "Check CI on main")
    }
}

@Suite("native panel", .serialized)
@MainActor
struct NativePanelTests {
    private let bubble: CGFloat = 371, chevron: CGFloat = 422

    private func window(_ client: DaemonClient) async -> NativeChatWindow {
        let screen = PanelScreen()
        screen.visibleHeight = 900
        let window = NativeChatWindow(WidgetRoot().environmentObject(client).environmentObject(screen), fit: true)
        await window.settle()
        return window
    }

    private func chats(_ count: Int) -> String {
        let at = isoString(Date())
        return "[" + (0..<count).map { #"{"id":"c\#($0)","title":"Chat \#($0)","lastMessageAt":"\#(at)"}"# }.joined(separator: ",") + "]"
    }

    @Test func theBubbleOpensTheListAndReopensTheChatItLeft() async throws {
        let stub = StubChatGateway()
        await stub.set(chats: chats(1))
        await stub.set(transcript: #"{"chatId":"c0","activeTurnId":null,"turns":[{"turnId":"t0","question":"Q","answer":"A short answer.","state":"completed"}]}"#)
        let client = ChatTests().client(stub)
        await client.refresh()
        let window = await window(client)
        defer { window.close() }

        window.click(x: bubble, top: 22)
        await window.settle()
        let list = window.frame.height
        #expect(list > 120 && client.chatTurns.isEmpty, "the bubble starts no chat")
        #expect(!(window.firstResponder is NSTextView))

        window.click(x: 200, top: 44 + 36 + 6 + 33 + 32 + 20) // the first row under New chat and Today
        await window.settle()
        let chat = window.frame.height
        #expect(client.chatTurns["c0"]?.count == 1 && window.firstResponder is NSTextView)
        #expect(chat == 760, "a short saved chat opens at the one height")

        window.click(x: chevron, top: 22)
        await window.settle()
        #expect(window.frame.height == 44)
        window.click(x: bubble, top: 22)
        await window.settle()
        #expect(window.frame.height == chat && window.firstResponder is NSTextView, "the same chat is back, ready to type")

        window.click(x: 22, top: 44 + 36 + 20)
        await window.settle()
        #expect(window.frame.height == list, "one click returns to the list")
    }

    @Test func anOpenChatKeepsOneHeightWhateverItHolds() async throws {
        let stub = StubChatGateway()
        await stub.set(scripts: [[(1, .end(.completed, text: "Two sessions need you.", error: nil))]])
        let client = ChatTests().client(stub)
        await client.refresh()
        let chat = client.newChat()
        var nav = PanelNav()
        nav.openChat(chat)
        let screen = PanelScreen()
        screen.visibleHeight = 900
        let window = NativeChatWindow(WidgetRoot(nav: nav).environmentObject(client).environmentObject(screen), fit: true)
        defer { window.close() }
        await window.settle()
        #expect(window.frame.height == 760, "a new chat")
        client.drafts[chat] = "Which sessions need me?"
        client.sendDraft(chat)
        await window.settle()
        #expect(window.frame.height == 760, "a chat being answered")
        await ChatTests().until { client.chatTurns[chat]?.last?.isRunning == false }
        await window.settle()
        #expect(window.frame.height == 760, "a chat with a short reply")
    }

    @Test func earlierUnfoldsFromItsHeader() async throws {
        let stub = StubChatGateway()
        await stub.set(chats: #"[{"id":"old","title":"Old","unread":true,"lastMessageAt":"2026-01-01T00:00:00.000Z"}]"#)
        let client = ChatTests().client(stub)
        await client.refresh()
        let window = await window(client)
        defer { window.close() }
        window.click(x: bubble, top: 22)
        await window.settle()
        let folded = window.frame.height
        window.click(x: 100, top: folded - 24)
        await window.settle()
        #expect(window.frame.height > folded + 40, "the earlier chat and its search show")
    }

    @Test func aListReopensWhereItWasScrolled() async throws {
        let stub = StubChatGateway()
        await stub.set(chats: chats(40))
        let client = ChatTests().client(stub)
        await client.refresh()
        let window = await window(client)
        defer { window.close() }
        window.click(x: bubble, top: 22)
        await window.settle()
        let scroll = try #require(window.threadScrollView)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: 400))
        scroll.reflectScrolledClipView(scroll.contentView)
        await window.settle()
        window.click(x: 80, top: 44 + 17)
        await window.settle()
        window.click(x: 220, top: 44 + 17)
        await window.settle()
        let offset = try #require(window.threadScrollView).contentView.bounds.minY
        #expect(abs(offset - 400) < 2, "reopened at \(offset)")
    }

    @Test func openingARunMarksItSeenOnceItsOutputShows() async throws {
        let stub = StubChatGateway()
        await stub.set(schedules: schedulesJSON, runs: runsJSON)
        let client = ChatTests().client(stub)
        await client.refresh()
        let run = try #require(client.scheduleRun("ci1"))
        let window = NativeChatWindow(RunPanel(visit: PanelVisit(run.run.id), schedule: run.schedule, run: run.run, onBack: {}, onAsked: { _ in }).environmentObject(client))
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(300))
        #expect(await stub.posts.isEmpty, "a run that has not loaded stays unread")
        await stub.set(runDetail: #"{"id":"ci1","stdoutTail":"checked 3 of 9","stderrTail":null}"#)
        await ChatTests().until { await !stub.posts.isEmpty }
        #expect(await stub.posts.first?.path == "/schedule-runs/ci1/seen")
    }

    @Test func aFocusedComposerKeepsTheCaretThroughARefresh() async throws {
        let stub = StubChatGateway()
        await stub.set(schedules: schedulesJSON, runs: runsJSON)
        await stub.set(runDetail: #"{"id":"ci1","stdoutTail":"x","stderrTail":null}"#)
        let client = ChatTests().client(stub)
        await client.refresh()
        let run = try #require(client.scheduleRun("ci1"))
        let window = NativeChatWindow(RunPanel(visit: PanelVisit(run.run.id), schedule: run.schedule, run: run.run, onBack: {}, onAsked: { _ in }).environmentObject(client))
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(200))
        let composer = try #require(window.firstResponder as? NSTextView, "a run opens ready to ask about, as a chat does")
        // Focus it as a click does. A test window that is not key swallows the click itself.
        window.makeFirstResponder(nil)
        window.makeFirstResponder(composer)
        await stub.set(schedules: "[]", runs: "[]")
        await client.refresh()
        try await Task.sleep(for: .milliseconds(200))
        #expect(window.firstResponder is NSTextView, "a refresh takes no focus from a composer not typed in yet")
    }

    @Test func setupRequiredReplacesTheTabs() async throws {
        let stub = StubChatGateway()
        await stub.set(setupRequired: true)
        let client = ChatTests().client(stub)
        await client.refresh()
        let window = await window(client)
        defer { window.close() }
        window.click(x: bubble, top: 22)
        await window.settle()
        let height = window.frame.height
        #expect(height > 44 && height < 150)
        #expect(!(window.firstResponder is NSTextView))
        window.click(x: chevron, top: 22)
        await window.settle()
        window.click(x: chevron, top: 22)
        await window.settle()
        #expect(window.frame.height == height)
        #expect(await stub.sends.isEmpty)
    }
}
