// What holds still while the owner switches around the widget, measured on the real WidgetRoot in
// the real FloatingPanel.

import AppKit
import SwiftUI
import Testing
@testable import oo_widget

@Suite("panel motion", .serialized)
@MainActor
struct MotionTests {
    private let chevron = NSPoint(x: 422, y: 22)
    private let sessionsTab = NSPoint(x: 82, y: 61), chatsTab = NSPoint(x: 220, y: 61), scheduledTab = NSPoint(x: 358, y: 61)

    @Test(arguments: [false, true])
    func firstExpansionAndReopenKeepTheBarAtTheBottom(reduced: Bool) async throws {
        let panel = try await HiddenPanel(reduceMotion: reduced)
        defer { panel.close() }
        let bar = panel.placeAtBottom()
        await panel.settle()
        let marker = panel.bottomMarker
        for button in [NSPoint(x: 371, y: 22), chevron, chevron] {
            let from = panel.frame.height
            panel.press(NSPoint(x: button.x, y: from - button.y))
            var heights = Set<CGFloat>()
            for _ in 0..<38 {
                try await Task.sleep(for: .milliseconds(10))
                #expect(panel.frame.origin == bar.origin)
                #expect((panel.bottomMarker == marker) == true)
                if panel.frame.height > 200 { #expect(panel.hasChatControls) }
                heights.insert(panel.frame.height)
            }
            let to = panel.frame.height
            #expect(abs(from - to) > 200)
            let between = heights.subtracting([from, to])
            #expect(reduced ? between.isEmpty : between.count > 2)
        }
    }

    @Test func reversingAnOpeningKeepsItsCurrentSizeAndReturnsToTheBar() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        let bar = panel.frame
        panel.press(NSPoint(x: 371, y: 22))
        for _ in 0..<100 where panel.frame.height < 130 { try await Task.sleep(for: .milliseconds(5)) }
        let middle = panel.frame
        #expect(middle.height > 44 && middle.height < 500)
        panel.press(chevron)
        #expect(panel.frame == middle)
        var previous = middle.height
        let deadline = ContinuousClock.now + .seconds(2)
        while panel.frame.height > bar.height && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(8))
            #expect(panel.frame.height <= previous)
            #expect(panel.frame.maxY == bar.maxY)
            previous = panel.frame.height
        }
        #expect(panel.frame == bar)
    }

    @Test func draggingTheBarSetsANewAnchor() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(chevron)
        let moved = NSPoint(x: panel.frame.minX - 40, y: panel.frame.maxY - 30)
        panel.window.placeBar(at: moved)
        await panel.click(scheduledTab)
        #expect(panel.frame.minX == moved.x && panel.frame.maxY == moved.y)
        await panel.click(chevron)
        #expect(panel.frame.minX == moved.x && panel.frame.maxY == moved.y)
    }

    @Test(arguments: [false, true])
    func aBottomFoldReversesAtTheSameScreenPoint(reduced: Bool) async throws {
        let panel = try await HiddenPanel(reduceMotion: reduced)
        defer { panel.close() }
        panel.placeAtBottom()
        await panel.settle()
        await panel.click(NSPoint(x: 371, y: 22))
        for _ in 0..<100 where panel.frame.height == 44 { try await Task.sleep(for: .milliseconds(5)) }
        await panel.settle()
        let open = panel.frame
        let initial = panel.newestChat
        let today = NSPoint(x: 100, y: 153)
        panel.pressFromBottom(today)
        for _ in 0..<100 where panel.frame.height >= open.height - 10 {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(panel.frame.height < open.height - 10)
        #expect(panel.hasChatControls)
        panel.pressFromBottom(today)
        await panel.settle()
        #expect(panel.frame == open)
        #expect((panel.newestChat == initial) == true)
        panel.pressFromBottom(today)
        // The previous height remains settled until SwiftUI delivers the new geometry.
        await ChatTests().until { panel.frame.height < open.height }
        await panel.settle()
        #expect(panel.frame.height < 200)
        panel.pressFromBottom(NSPoint(x: 422, y: 22))
        await panel.settle()
        #expect(panel.frame.height == 44)
    }

    @Test(arguments: [false, true])
    func childSummaryOpensAwayFromItsTitle(reduced: Bool) async throws {
        let panel = try await HiddenPanel(reduceMotion: reduced)
        defer { panel.close() }
        let summary = String(repeating: "A multiline status summary. ", count: 6)
        let child = HiddenPanel.sessions(1...1, summary: summary)
            .replacingOccurrences(of: "{", with: #"{"depth":1,"#)
        await panel.stub.set(sessions: child)
        await panel.client.refresh()
        panel.placeAtBottom()
        await panel.settle()
        panel.pressFromBottom(chevron)
        await panel.settle()
        let list = panel.frame
        let title = ("Session 1" as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 13)])
        let x = 6 + RowView.titleInset + 26 + title.width + 11
        let point = NSPoint(x: x, y: list.height - 13)
        panel.pressFromBottom(point)
        await panel.settle()
        #expect(panel.frame.height > list.height + 30)
        panel.pressFromBottom(point)
        await panel.settle()
        #expect(panel.frame == list)
    }

    @Test func interruptedCollapseRestoresTheSelection() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(NSPoint(x: 371, y: 22))
        await panel.click(NSPoint(x: 200, y: 171))
        await ChatTests().until { panel.window.firstResponder is NSTextView }
        let editor = try #require(panel.window.firstResponder as? NSTextView)
        editor.insertText("one two three", replacementRange: NSRange(location: 0, length: 0))
        editor.setSelectedRange(NSRange(location: 4, length: 3))
        let full = panel.frame
        panel.press(chevron)
        for _ in 0..<100 where panel.frame == full { try await Task.sleep(for: .milliseconds(5)) }
        #expect(panel.frame.height > 100 && panel.frame.height < full.height)
        panel.press(chevron)
        await panel.settle()
        let returned = try #require(panel.window.firstResponder as? NSTextView)
        returned.insertText("new", replacementRange: returned.selectedRange())
        #expect(returned.string == "one new three")
    }

    @Test func interruptedChatLeavesTheReplyUnread() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        let now = isoString(Date())
        await panel.stub.set(chats: #"[{"id":"c0","title":"Chat","lastMessageAt":"\#(now)","unread":true,"lastReplyAt":"\#(now)"}]"#)
        await panel.stub.set(transcript: #"{"chatId":"c0","activeTurnId":null,"turns":[{"turnId":"t0","question":"Q","answer":"A","replyAt":"\#(now)","state":"completed"}]}"#)
        await panel.client.refresh()
        await panel.click(NSPoint(x: 371, y: 22))
        let list = panel.frame
        let first = NSPoint(x: 200, y: 171)
        panel.press(first)
        for _ in 0..<100 where panel.frame == list { try await Task.sleep(for: .milliseconds(5)) }
        #expect(panel.frame.height > list.height)
        await panel.click(NSPoint(x: 22, y: 100))
        #expect(panel.frame == list)
        #expect(await panel.stub.posts.isEmpty)
        await panel.click(first)
        await ChatTests().until { await panel.stub.posts.contains { $0.path.hasSuffix("/seen") } }
        #expect(await panel.stub.posts.count == 1)
    }

    @Test func interruptedRunDoesNotFocusOrAcknowledgeHiddenOutput() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        let now = isoString(Date())
        await panel.stub.set(
            schedules: #"[{"id":"ci","name":"Check CI","enabled":true,"trigger":{"kind":"every","everyMs":7200000,"anchorMs":0},"payload":{"kind":"command"},"nextRunAt":null}]"#,
            runs: #"[{"id":"r1","scheduleId":"ci","status":"completed","startedAt":"\#(now)","finishedAt":"\#(now)","error":null,"preview":"Ready","unread":true}]"#)
        await panel.stub.set(runDetail: #"{"id":"r1","stdoutTail":"Ready","stderrTail":null}"#)
        await panel.client.refresh()
        await panel.click(chevron)
        await panel.click(scheduledTab)
        let list = panel.frame
        let run = NSPoint(x: 200, y: 111)
        panel.press(run)
        for _ in 0..<100 where panel.frame.height == list.height { try await Task.sleep(for: .milliseconds(5)) }
        #expect(panel.frame.height > list.height)
        #expect(!(panel.window.firstResponder is NSTextView))
        let interrupted = panel.frame.height
        panel.press(NSPoint(x: 22, y: 100))
        for _ in 0..<38 {
            try await Task.sleep(for: .milliseconds(10))
            #expect(panel.frame.height <= interrupted)
        }
        #expect(panel.frame == list)
        #expect(await panel.stub.posts.isEmpty)
        await panel.click(run)
        #expect(panel.frame.height < list.height + 160)
        await ChatTests().until { await panel.stub.posts.contains { $0.path.hasSuffix("/seen") } }
        #expect(await panel.stub.posts.map(\.path) == ["/schedule-runs/r1/seen"])
    }

    @Test func shorterTabKeepsOutgoingRowsUntilTheEdgePasses() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(NSPoint(x: 371, y: 22))
        let rows = panel.outgoingRows
        panel.press(sessionsTab)
        var samples = 0
        for _ in 0..<30 where panel.frame.height > 450 {
            let pixels = zip(panel.outgoingRows.joined(), rows.joined())
            let ink = pixels.filter { $0.0 > 100 || $0.1 > 100 }
            let matching = ink.filter { $0.0 > 100 && $0.1 > 100 }
            #expect(ink.count > 30 && matching.count * 2 > ink.count, "The same letters remain under the clip")
            samples += 1
            try await Task.sleep(for: .milliseconds(8))
        }
        #expect(samples > 1)
        await panel.settle()
        #expect(panel.frame.height < 300)
    }

    @Test func aSectionRevealsItsRowsAsThePanelGrows() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(chevron)
        await panel.click(chatsTab)
        let today = NSPoint(x: 100, y: 143)
        await panel.click(today)
        #expect(await panel.resizesInSteps { panel.press(today) })
    }

    @Test(arguments: [false, true])
    func aScheduleFoldsFromTheSamePointAboveTheBar(reduced: Bool) async throws {
        let panel = try await HiddenPanel(reduceMotion: reduced)
        defer { panel.close() }
        panel.placeAtBottom()
        await panel.settle()
        panel.pressFromBottom(chevron)
        await panel.settle()
        panel.pressFromBottom(scheduledTab)
        await panel.settle()
        let list = panel.frame
        let disclosure = NSPoint(x: 18, y: list.height - 23)
        panel.pressFromBottom(disclosure)
        for _ in 0..<100 where panel.frame.height <= list.height + 5 {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(panel.frame.height > list.height + 5)
        panel.pressFromBottom(disclosure)
        await panel.settle()
        #expect(panel.frame == list)
        panel.pressFromBottom(disclosure)
        await panel.settle()
        #expect(panel.frame.height > list.height + 60)
        panel.pressFromBottom(disclosure)
        await panel.settle()
        #expect(panel.frame == list)
    }

    @Test(arguments: [false, true], [false, true])
    func disclosuresStayUnderThePointer(above: Bool, reduced: Bool) async throws {
        let panel = try await HiddenPanel(reduceMotion: reduced, scheduleCount: 2)
        defer { panel.close() }
        if above { panel.placeAtBottom(); await panel.settle() }
        func click(_ point: NSPoint) async {
            if above { panel.pressFromBottom(point) } else { panel.press(point) }
            await panel.settle()
        }
        await click(chevron)
        await click(scheduledTab)
        let list = panel.frame.height
        await click(NSPoint(x: 18, y: above ? 143 : 103))
        let one = panel.frame.height
        #expect(one > list)
        let second = NSPoint(x: 18, y: one - (above ? 23 : 63))
        for expected in [one + one - list, one, one + one - list] {
            await click(second)
            #expect(panel.frame.height == expected)
        }
    }

    @Test(arguments: [false, true])
    func fullScheduleListKeepsItsDisclosure(reduced: Bool) async throws {
        let panel = try await HiddenPanel(reduceMotion: reduced, scheduleCount: 16)
        defer { panel.close() }
        panel.placeAtBottom()
        await panel.settle()
        for target in [chevron, scheduledTab] {
            panel.pressFromBottom(target)
            await panel.settle()
        }
        let list = panel.frame
        let rows = panel.newestChat
        let point = NSPoint(x: 18, y: 143)
        panel.pressFromBottom(point)
        await panel.settle()
        #expect(panel.frame == list)
        #expect((panel.newestChat != rows) == true)
        panel.pressFromBottom(point)
        await panel.settle()
        #expect((panel.newestChat == rows) == true)
    }

    @Test(arguments: [false, true])
    func calendarRedirectsCollapseWithoutClearingChats(above: Bool) async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        if above { panel.placeAtBottom(); await panel.settle() }
        func press(_ x: CGFloat) {
            let at = NSPoint(x: x, y: 22)
            if above { panel.pressFromBottom(at) } else { panel.press(at) }
        }
        press(371)
        await panel.settle()
        let full = panel.frame.height
        press(422)
        for _ in 0..<100 where panel.frame.height == full { try await Task.sleep(for: .milliseconds(5)) }
        press(396)
        var samples = 0
        for _ in 0..<30 where panel.frame.height > 450 {
            try await Task.sleep(for: .milliseconds(6))
            guard panel.frame.height > 450 else { break }
            #expect(panel.outgoingRows.joined().contains { $0 > 100 })
            samples += 1
        }
        #expect(samples > 1)
        await panel.settle()
        #expect(panel.frame.height == 166)
    }

    @Test func collapseDuringShrinkKeepsTheVisibleRows() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(NSPoint(x: 371, y: 22))
        let full = panel.frame
        panel.press(sessionsTab)
        for _ in 0..<100 where panel.frame == full { try await Task.sleep(for: .milliseconds(5)) }
        let shrinking = panel.frame.height
        try #require(shrinking < full.height && shrinking >= 405)
        let rows = panel.outgoingRows
        panel.press(chevron)
        await ChatTests().until { panel.frame.height < shrinking }
        let collapsing = panel.frame.height
        try #require(collapsing < shrinking && collapsing > 310)
        let visible = panel.outgoingRows
        #expect(visible == Array(rows.prefix(visible.count)))
        panel.press(chevron)
        await ChatTests().until { panel.frame.height != collapsing }
        let reopened = panel.outgoingRows
        #expect(!reopened.isEmpty && reopened == Array(rows.prefix(reopened.count)))
        await panel.settle()
        #expect(panel.frame.height > 100 && panel.frame.height < full.height)
    }

    @Test(arguments: [false, true])
    func shortRunKeepsTheDepartingScheduleRows(above: Bool) async throws {
        let panel = try await HiddenPanel(scheduleCount: 16)
        defer { panel.close() }
        await panel.stub.set(runDetail: #"{"id":"r0","stdoutTail":"Ready","stderrTail":null}"#)
        if above { panel.placeAtBottom(); await panel.settle() }
        func press(_ point: NSPoint) {
            if above { panel.pressFromBottom(point) } else { panel.press(point) }
        }
        press(chevron)
        await panel.settle()
        press(scheduledTab)
        await panel.settle()
        let list = panel.frame
        press(NSPoint(x: 200, y: above ? 143 : 103))
        for _ in 0..<100 where panel.frame.height == list.height {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(panel.frame.height < list.height)
        var samples = 0
        for _ in 0..<4 where panel.frame.height > 450 {
            #expect(panel.outgoingRows.joined().contains { $0 > 100 })
            samples += 1
            try await Task.sleep(for: .milliseconds(6))
        }
        #expect(samples > 1)
        press(NSPoint(x: 22, y: 100))
        await panel.settle()
        #expect(panel.frame == list)
    }

    @Test func arrivingOutputReclipsTheDepartingList() async throws {
        let panel = try await HiddenPanel(scheduleCount: 16)
        defer { panel.close() }
        await panel.click(chevron)
        await panel.click(scheduledTab)
        let list = panel.frame
        panel.press(NSPoint(x: 200, y: 111))
        await ChatTests().until { panel.frame.height < list.height }
        let strip = try #require(panel.window.contentView?.subviews.compactMap { $0 as? NSImageView }.first)
        let initial = strip.frame.height
        try #require(initial > 200)
        let lines = Array(repeating: "Output", count: 10).joined(separator: "\\n")
        await panel.stub.set(runDetail: #"{"id":"r0","stdoutTail":"\#(lines)","stderrTail":null}"#)
        let id = try #require(panel.client.schedules.first?.headline?.id)
        #expect(await panel.client.loadRun(id))
        await ChatTests().until { strip.frame.height < initial }
        #expect(strip.frame.height > 0 && strip.frame.height < initial - 60)
        await panel.click(NSPoint(x: 22, y: 100))
        #expect(panel.frame == list)
    }

    @Test func growingRunDraftKeepsTheEditorActive() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.stub.set(runDetail: #"{"id":"r0","stdoutTail":"Ready","stderrTail":null}"#)
        await panel.click(chevron)
        await panel.click(scheduledTab)
        await panel.click(NSPoint(x: 200, y: 111))
        await ChatTests().until { panel.window.firstResponder is NSTextView }
        let editor = try #require(panel.window.firstResponder as? NSTextView)
        let short = panel.frame.height
        editor.insertText("one\ntwo\n", replacementRange: editor.selectedRange())
        await ChatTests().until { panel.frame.height > short }
        #expect(panel.frame.height > short)
        for letter in "three" {
            try await Task.sleep(for: .milliseconds(10))
            try #require(panel.window.firstResponder === editor)
            editor.insertText(String(letter), replacementRange: editor.selectedRange())
        }
        #expect(editor.string == "one\ntwo\nthree")
        editor.insertText("short", replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
        await panel.settle()
        #expect(panel.window.firstResponder === editor)
        #expect(editor.string == "short")
        #expect(panel.frame.height == short)
    }

    @Test func aScheduleRevealsItsOtherRuns() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(chevron)
        await panel.click(scheduledTab)
        #expect(await panel.resizesInSteps { panel.press(NSPoint(x: 18, y: 103)) })
    }

    @Test(arguments: [false, true])
    func scrolledTodayKeepsItsDisclosure(reduced: Bool) async throws {
        let panel = try await HiddenPanel(reduceMotion: reduced)
        defer { panel.close() }
        let rows = (0..<48).map { i in
            let time = isoString(i < 6 ? Date() : Date().addingTimeInterval(-172800))
            return #"{"id":"c\#(i)","title":"Chat \#(i)","lastMessageAt":"\#(time)"}"#
        }
        await panel.stub.set(chats: "[" + rows.joined(separator: ",") + "]")
        await panel.client.refresh()
        panel.placeAtBottom()
        await panel.settle()
        for point in [NSPoint(x: 371, y: 22), NSPoint(x: 100, y: 153), NSPoint(x: 100, y: 185)] {
            panel.pressFromBottom(point)
            await panel.settle()
        }
        let scroll = try #require(panel.scrollView)
        let document = try #require(scroll.documentView)
        let folded = document.frame.height
        let y = folded - scroll.contentView.bounds.height - 32
        try #require(y > 0)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
        scroll.reflectScrolledClipView(scroll.contentView)
        await panel.settle()
        for expanding in [true, false] {
            panel.pressFromBottom(NSPoint(x: 100, y: 121))
            await panel.settle()
            #expect(expanding ? document.frame.height > folded : document.frame.height == folded)
            #expect(document.frame.height - scroll.contentView.bounds.maxY == 32)
        }
    }

    @Test(arguments: [false, true], [false, true])
    func filteringEarlierRetainsTheRowsUntilTheEdgePasses(above: Bool, reduced: Bool) async throws {
        let panel = try await HiddenPanel(reduceMotion: reduced)
        defer { panel.close() }
        let time = isoString(Date().addingTimeInterval(-172800))
        let rows = (0..<40).map { i in
            #"{"id":"c\#(i)","title":"Chat \#(i)","lastMessageAt":"\#(time)"}"#
        }
        await panel.stub.set(chats: "[" + rows.joined(separator: ",") + "]")
        await panel.client.refresh()
        if above { panel.placeAtBottom(); await panel.settle() }
        for point in [NSPoint(x: 371, y: 22), NSPoint(x: 100, y: above ? 153 : 143)] {
            if above { panel.pressFromBottom(point) } else { panel.press(point) }
            await panel.settle()
        }
        // A text field can track the mouse synchronously, blocking the synthetic mouse-up.
        func searchField(in view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable { return field }
            return view.subviews.lazy.compactMap { searchField(in: $0) }.first
        }
        let search = try #require(searchField(in: panel.window.contentView!))
        try #require(panel.window.makeFirstResponder(search))
        await panel.settle()
        let field = try #require(panel.window.firstResponder as? NSTextView)
        let tall = panel.frame
        let location = field.convert(field.bounds, to: nil).minY + tall.minY
        field.insertText("no match", replacementRange: field.selectedRange())
        await ChatTests().until { panel.frame.height < tall.height }
        if !reduced {
            try #require(panel.frame.height > 410 && panel.frame.height < tall.height)
            #expect(panel.outgoingRows.joined().contains { $0 > 100 })
        }
        field.insertText("", replacementRange: NSRange(location: 0, length: 8))
        await panel.settle()
        #expect(panel.frame == tall)
        #expect(field.convert(field.bounds, to: nil).minY + panel.frame.minY == location)
        #expect(field.visibleRect.height > 0 && panel.window.firstResponder === field)
        field.insertText("Chat", replacementRange: field.selectedRange())
        #expect(field.string == "Chat")
    }

    @Test(arguments: [false, true], [false, true])
    func refreshKeepsDepartingRowsAndCanReverse(above: Bool, offline: Bool) async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        let rows = HiddenPanel.sessions(1...20)
        await panel.stub.set(sessions: rows)
        await panel.client.refresh()
        if above { panel.placeAtBottom(); await panel.settle() }
        await panel.click(chevron)
        let tall = panel.frame
        await panel.stub.set(sessions: offline ? "invalid" : "[]")
        // Session rows change before refresh finishes fetching chats and schedules.
        let refresh = Task { await panel.client.refresh() }
        await ChatTests().until { panel.frame.height < tall.height }
        try #require(panel.frame.height > 410 && panel.frame.height < tall.height)
        #expect(panel.outgoingRows.joined().contains { $0 > 100 })
        await refresh.value
        await panel.stub.set(sessions: rows)
        await panel.client.refresh()
        await panel.settle()
        #expect(panel.frame == tall)
    }

    @Test func crossingTheMidpointDuringShrinkKeepsTheBarClear() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        let bounds = try #require(NSScreen.main).visibleFrame
        // An odd visible height puts the midpoint between pixels on a 1x display.
        let midpoint = bounds.midY.rounded()
        panel.window.placeBar(at: NSPoint(x: 100, y: midpoint + 28))
        await panel.settle()
        await panel.click(NSPoint(x: 371, y: 22))
        let tall = panel.frame
        panel.press(sessionsTab)
        await ChatTests().until { panel.frame.height < tall.height }
        let strip = try #require(panel.window.contentView?.subviews.compactMap { $0 as? NSImageView }.first)
        try #require(strip.frame.height > 0)
        panel.window.placeBar(at: NSPoint(x: 100, y: midpoint + 16))
        #expect(strip.frame.minY >= 80)
        await panel.settle()
        #expect(panel.frame.maxY > midpoint + 16)
        #expect(panel.frame.minY == midpoint + 16 - 44)
    }

    @Test func doneKeepsTheRemovedSubtreeUntilTheEdgePasses() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        let children = HiddenPanel.sessions(2...19).dropFirst().dropLast()
            .replacingOccurrences(of: "{", with: #"{"depth":1,"#)
        await panel.stub.set(sessions: HiddenPanel.sessions(1...1).dropLast() + "," + children + "]")
        await panel.client.refresh()
        await panel.click(chevron)
        await panel.stub.set(sessions: "[]")
        let tall = panel.frame
        panel.client.markDone("s1")
        await ChatTests().until { panel.frame.height < tall.height }
        try #require(panel.frame.height > 410 && panel.frame.height < tall.height)
        let brightest = panel.outgoingRows.joined().max() ?? 0
        #expect(brightest > 60)
        await panel.settle()
        #expect(panel.frame.height < 200)
    }

    @Test func markingASessionDoneClosesItsGapWithTheWindow() async throws {
        let panel = try await HiddenPanel()
        defer { panel.close() }
        await panel.click(chevron)
        let done = NSPoint(x: 414, y: 135)
        await panel.hover(done)
        await panel.stub.set(sessions: HiddenPanel.sessions(2...3))
        #expect(await panel.resizesInSteps { panel.press(done) })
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
    let screen = PanelScreen()
    private let host: NSViewController

    var frame: NSRect { window.frame }

    static func sessions(_ ids: ClosedRange<Int> = 1...3, fresh: Bool = false, summary: String = "Ready.") -> String {
        let since = fresh ? isoString(Date()) : "2026-01-01T00:00:00.000Z"
        return "[" + ids.map {
            #"{"id":"s\#($0)","repo":"alpha","app":"Claude","topic":"Session \#($0)","statusSummary":"\#(summary)","state":"needs-you","section":"needs-you","lastActive":"2 minutes ago","stateSince":"\#(since)"}"#
        }.joined(separator: ",") + "]"
    }

    init(fresh: Bool = false, reduceMotion: Bool = false, scheduleCount: Int = 1) async throws {
        let now = isoString(Date())
        await stub.set(sessions: fresh ? Self.sessions(fresh: true, summary: "Every check on the release branch has passed and it waits for you") : Self.sessions())
        await stub.set(chats: "[" + (0..<40).map { #"{"id":"c\#($0)","title":"Chat \#($0)","lastMessageAt":"\#(now)"}"# }.joined(separator: ",") + "]")
        await stub.set(transcript: #"{"chatId":"c0","activeTurnId":null,"turns":[{"turnId":"t0","question":"Q","answer":"\#((1...80).map { "Line \($0)" }.joined(separator: "\\n"))","state":"completed"}]}"#)
        let ids = ["ci"] + (1..<scheduleCount).map { "schedule-\($0)" }
        let schedules = ids.map { id in #"{"id":"\#(id)","name":"Check CI","enabled":true,"trigger":{"kind":"every","everyMs":7200000,"anchorMs":0},"payload":{"kind":"command"},"nextRunAt":null}"# }
        let runs = ids.flatMap { id in
            (0..<4).map { #"{"id":"r\#($0)\#(id == "ci" ? "" : id)","scheduleId":"\#(id)","status":"completed","startedAt":"\#(now)","finishedAt":"\#(now)","error":null,"preview":"Run \#($0)","unread":false}"# }
        }
        await stub.set(schedules: "[" + schedules.joined(separator: ",") + "]",
                       runs: "[" + runs.joined(separator: ",") + "]")
        client = ChatTests().client(stub)
        await client.refresh()
        let root = WidgetRoot().environmentObject(client).environmentObject(screen)
        // `accessibilityReduceMotion` is read-only, and the system setting belongs to the owner.
        let host = NSHostingController(rootView: root.environment(\._accessibilityReduceMotion, reduceMotion))
        host.sizingOptions = [.preferredContentSize]
        self.host = host
        window = FloatingPanel(contentViewController: host, panelScreen: screen)
        window.isReleasedWhenClosed = false
        window.hideFromOwner()
        window.showTopRight()
        await settle()
    }

    func close() { window.orderOut(nil); window.close() }

    func settle() async {
        try? await Task.sleep(for: .milliseconds(150))
        let deadline = ContinuousClock.now + .seconds(3)
        while screen.settledHeight == nil && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(screen.settledHeight == frame.height)
        try? await Task.sleep(for: .milliseconds(50))
    }

    @discardableResult func placeAtBottom() -> NSRect {
        window.placeBar(at: NSPoint(x: 300, y: NSScreen.main!.visibleFrame.minY + 16 + frame.height))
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

    func pressFromBottom(_ at: NSPoint) {
        press(NSPoint(x: at.x, y: frame.height - at.y))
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

    var outgoingRows: Picture {
        picture(NSRect(x: 40, y: 310, width: 145, height: 95))
    }

    var newestChat: Picture {
        picture(NSRect(x: 38, y: frame.height - 207, width: 140, height: 100))
    }

    var hasChatControls: Bool {
        let part = NSRect(x: 18, y: frame.height - 128, width: 95, height: 33)
        return picture(part).joined().contains { $0 > 160 }
    }

    var bottomMarker: Picture {
        picture(NSRect(x: 13, y: frame.height - 32, width: 20, height: 20))
    }

    func resizesInSteps(after change: () -> Void) async -> Bool {
        let start = frame
        change()
        var heights = Set<CGFloat>()
        for _ in 0..<40 {
            try? await Task.sleep(for: .milliseconds(10))
            guard frame.maxY == start.maxY else { return false }
            heights.insert(frame.height)
        }
        return heights.subtracting([start.height, frame.height]).count > 2 && frame.height != start.height
    }

    var scrollView: NSScrollView? {
        func all(_ view: NSView) -> [NSScrollView] { ((view as? NSScrollView).map { [$0] } ?? []) + view.subviews.flatMap(all) }
        return all(host.view).max { $0.frame.height < $1.frame.height }
    }

    /// The part of the ticker that shows whether the panel is open or collapsed.
    var ticker: Strip { Strip(picture(NSRect(x: 60, y: 14, width: 260, height: 16))) }

    /// What the panel draws, one pixel per point; `part` is from the top-left corner.
    private func picture(_ part: NSRect? = nil) -> Picture {
        let view = window.contentView!, bounds = view.bounds
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(bounds.width), pixelsHigh: Int(bounds.height), bitsPerSample: 8,
                                   samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        view.cacheDisplay(in: bounds, to: rep)
        let bitmap = NSRect(x: 0, y: 0, width: rep.pixelsWide, height: rep.pixelsHigh)
        let part = (part ?? bitmap).intersection(bitmap)
        guard !part.isEmpty else { return [] }
        let data = rep.bitmapData!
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
