// Tests for leaving an open chat or run and coming back: where the next keystroke lands in its
// composer, driven through the whole widget in a real window.

import AppKit
import SwiftUI
import Testing
import Foundation
@testable import oo_widget

@Suite("visits", .serialized)
@MainActor
struct VisitTests {
    enum Place: CaseIterable {
        case chat, run

        var draft: String { self == .chat ? "c0" : DaemonClient.runDraft("r0") }
        var tabX: CGFloat { self == .chat ? 220 : 360 }
        /// The middle of the first row in the tab's list, from the top of the panel.
        var rowTop: CGFloat { self == .chat ? 44 + 36 + 6 + 33 + 32 + 20 : 44 + 36 + 6 + 20 }
    }

    enum Absence: CaseIterable { case settled, reversed, collapsed }

    private let tabTop: CGFloat = 44 + 17, sessionsX: CGFloat = 80, chevron: CGFloat = 422

    private func open(_ place: Place) async throws -> (client: DaemonClient, window: NativeChatWindow) {
        let stub = StubChatGateway()
        await stub.set(chats: #"[{"id":"c0","title":"Chat","lastMessageAt":"\#(isoString(Date()))"}]"#)
        await stub.set(transcript: #"{"chatId":"c0","activeTurnId":null,"turns":[{"turnId":"t0","question":"Q","answer":"A","state":"completed"}]}"#)
        await stub.set(schedules: #"[{"id":"s0","name":"Check CI","enabled":true,"trigger":{"kind":"every","everyMs":7200000,"anchorMs":0},"payload":{"kind":"command"},"nextRunAt":null}]"#,
                       runs: #"[{"id":"r0","scheduleId":"s0","status":"completed","startedAt":"2026-12-01T10:00:00.000Z","finishedAt":"2026-12-01T10:05:00.000Z","error":null,"preview":"x","unread":false}]"#)
        await stub.set(runDetail: #"{"id":"r0","stdoutTail":"x","stderrTail":null}"#)
        let client = ChatTests().client(stub)
        await client.refresh()
        let screen = PanelScreen()
        screen.visibleHeight = 900
        let window = NativeChatWindow(WidgetRoot().environmentObject(client).environmentObject(screen), fit: true)
        await window.settle()
        window.click(x: chevron, top: 22)
        await window.settle()
        window.click(x: place.tabX, top: tabTop)
        await window.settle()
        window.click(x: 200, top: place.rowTop)
        await window.settle()
        return (client, window)
    }

    private func composer(_ window: NativeChatWindow) throws -> NSTextView {
        try #require(window.firstResponder as? NSTextView, "typing goes to the composer")
    }

    private func draftWithSelection(_ window: NativeChatWindow) throws {
        for (character, code) in [("a", 0), ("b", 11), ("c", 8), ("d", 2), ("e", 14), ("f", 3)] as [(String, UInt16)] {
            window.press(character, code: code)
        }
        try composer(window).setSelectedRange(NSRange(location: 2, length: 2))
    }

    private func leaveAndReturn(_ absence: Absence, to place: Place, in window: NativeChatWindow) async {
        let (away, back) = absence == .collapsed
            ? ((x: chevron, top: CGFloat(22)), (x: chevron, top: CGFloat(22)))
            : ((x: sessionsX, top: tabTop), (x: place.tabX, top: tabTop))
        window.click(x: away.x, top: away.top)
        if absence == .reversed {
            try? await Task.sleep(for: .milliseconds(16))
            window.fit()
        } else {
            await window.settle()
        }
        window.click(x: back.x, top: back.top)
        await window.settle()
    }

    @Test(arguments: Place.allCases, Absence.allCases)
    func typingAfterAReturnReplacesWhatWasSelected(place: Place, absence: Absence) async throws {
        let (client, window) = try await open(place)
        defer { window.close() }
        try draftWithSelection(window)
        #expect(client.drafts[place.draft] == "abcdef")

        await leaveAndReturn(absence, to: place, in: window)
        #expect(try composer(window).selectedRange() == NSRange(location: 2, length: 2))
        window.press("X", code: 7)
        #expect(try composer(window).string == "abXef")
        #expect(client.drafts[place.draft] == "abXef")
    }

    @Test(arguments: Place.allCases)
    func aFreshOpenFromTheListKeepsTheDraftWithTheCaretAtItsEnd(place: Place) async throws {
        let (client, window) = try await open(place)
        defer { window.close() }
        try draftWithSelection(window)

        window.click(x: 22, top: 44 + 36 + 20) // back
        await window.settle()
        #expect(!(window.firstResponder is NSTextView), "the list is showing")
        window.click(x: 200, top: place.rowTop)
        await window.settle()
        #expect(try composer(window).selectedRange() == NSRange(location: 6, length: 0))
        window.press("X", code: 7)
        #expect(client.drafts[place.draft] == "abcdefX")
    }

    @Test func returningToARunAfterAskingAboutItStartsAnEmptyQuestion() async throws {
        let (client, window) = try await open(.run)
        defer { window.close() }
        try draftWithSelection(window)
        window.press("\r", code: 36)
        await window.settle()
        #expect(client.drafts[Place.run.draft] == "")

        window.click(x: Place.run.tabX, top: tabTop)
        await window.settle()
        #expect(try composer(window).string == "")
        window.press("X", code: 7)
        #expect(client.drafts[Place.run.draft] == "X")
    }

    @Test func aSelectionPastTheEndOfAChangedDraftFallsToItsEnd() async throws {
        let (client, window) = try await open(.chat)
        defer { window.close() }
        try draftWithSelection(window)
        window.click(x: sessionsX, top: tabTop)
        await window.settle()
        client.drafts[Place.chat.draft] = "abc"
        window.click(x: Place.chat.tabX, top: tabTop)
        await window.settle()
        window.press("X", code: 7)
        #expect(client.drafts[Place.chat.draft] == "abcX")
    }
}
