// Unit tests for widget chats: the Gateway's chat payloads, the Chats tab's preview, waiting, and
// grouping rules, the Message Scroller follow rule, and the client's send, stream, reattach, and
// retry flow over stubbed Gateway seams.

import AppKit
import SwiftUI
import Testing
import Foundation
@testable import oo_widget

actor StubChatGateway {
    var chats = Data("[]".utf8)
    var sessions = Data("[]".utf8)
    var schedules = Data("[]".utf8)
    var scheduleRuns = Data("[]".utf8)
    var runDetail: Data?
    var transcript: Data?
    private(set) var sends: [[String: String]] = []
    private(set) var posts: [(path: String, body: [String: Any])] = []
    private(set) var streamAfters: [Int] = []
    var setupRequired = false
    var busyTurnId: String?
    var sendUnreachable = false
    var seenFailures = 0
    /// Each stream request plays the next script; a script ending without `end` drops the stream.
    var scripts: [[(Int, ChatTurnEvent)]] = []

    func fetch(_ path: String) throws -> Data {
        switch path {
        case "/ready": return Data("{\"setupRequired\":\(setupRequired)}".utf8)
        case "/session-state": return sessions
        case "/chats": return chats
        case "/schedules": return schedules
        case "/schedule-runs": return scheduleRuns
        default:
            if path.hasPrefix("/chats/"), let transcript { return transcript }
            if path.hasPrefix("/schedule-runs/"), let runDetail { return runDetail }
            throw URLError(.badURL)
        }
    }

    func post(_ path: String, _ body: Data) throws {
        posts.append((path, (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]))
        if path.hasSuffix("/seen"), seenFailures > 0 {
            seenFailures -= 1
            throw URLError(.badServerResponse)
        }
    }

    func exchange(_ path: String, _ body: Data) throws -> (status: Int, body: Data) {
        if path.hasSuffix("/stop") { posts.append((path, [:])); return (200, Data(#"{"ok":true}"#.utf8)) }
        if sendUnreachable { throw URLError(.cannotConnectToHost) }
        sends.append((try JSONSerialization.jsonObject(with: body) as? [String: String]) ?? [:])
        if let busyTurnId {
            return (409, Data(#"{"chatId":"c9","turnId":"\#(busyTurnId)","error":"chat c9 already has a running turn"}"#.utf8))
        }
        return (202, Data(#"{"chatId":"c1","turnId":"t1"}"#.utf8))
    }

    func nextScript(after: Int) -> [(Int, ChatTurnEvent)] {
        streamAfters.append(after)
        return scripts.isEmpty ? [] : scripts.removeFirst()
    }

    func set(setupRequired: Bool) { self.setupRequired = setupRequired }
    func set(sessions: String) { self.sessions = Data(sessions.utf8) }
    func set(schedules: String, runs: String) { (self.schedules, scheduleRuns) = (Data(schedules.utf8), Data(runs.utf8)) }
    func set(runDetail: String) { self.runDetail = Data(runDetail.utf8) }
    func set(chats: String) { self.chats = Data(chats.utf8) }
    func set(transcript: String) { self.transcript = Data(transcript.utf8) }
    func set(scripts: [[(Int, ChatTurnEvent)]]) { self.scripts = scripts }
    func set(sendUnreachable: Bool) { self.sendUnreachable = sendUnreachable }
    func set(busyTurnId: String?) { self.busyTurnId = busyTurnId }
    func failNextSeenWrite() { seenFailures += 1 }
}

@Suite("widget chats")
struct ChatTests {
    @MainActor func client(_ stub: StubChatGateway, turnEvents: DaemonClient.TurnEvents? = nil) -> DaemonClient {
        DaemonClient(
            discover: { DaemonClient.Discovery(port: 1, authToken: "t") },
            fetchData: { path, _ in try await stub.fetch(path) },
            postData: { path, body, _ in try await stub.post(path, body) },
            exchange: { path, body, _ in try await stub.exchange(path, body) },
            turnEvents: turnEvents ?? { _, after, _ in
                AsyncThrowingStream { continuation in
                    Task {
                        for item in await stub.nextScript(after: after) { continuation.yield((seq: item.0, event: item.1)) }
                        continuation.finish(throwing: URLError(.networkConnectionLost))
                    }
                }
            }
        )
    }

    @MainActor func until(_ condition: () async -> Bool) async {
        for _ in 0..<300 {
            if await condition() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    private func iso(_ offset: TimeInterval, from now: Date = Date()) -> String { isoString(now.addingTimeInterval(offset)) }

    // MARK: Decode

    @Test func chatHistoryRowDecodesTheGatewayShape() throws {
        let rows = try JSONDecoder().decode([ChatRow].self, from: Data("""
        [{"id":"c1","title":"Who owns the helper?","preview":"Nobody yet.","attention":"needs-you","done":false,"unread":true,
          "createdAt":"2026-12-01T10:00:00.000Z","lastMessageAt":"2026-12-01T10:02:00.000Z","lastReplyAt":"2026-12-01T10:02:00.000Z","lastTurnState":"completed"},
         {"id":"c2","title":"Old ask","preview":null,"attention":"idle","done":true,"unread":false,"createdAt":null,"lastMessageAt":null,"lastReplyAt":null,"lastTurnState":null},
         {"id":"c3","attention":"later","lastTurnState":"exploded","extra":1}]
        """.utf8))
        #expect(rows[0] == ChatRow(id: "c1", title: "Who owns the helper?", preview: "Nobody yet.", unread: true,
                                   createdAt: "2026-12-01T10:00:00.000Z", lastMessageAt: "2026-12-01T10:02:00.000Z",
                                   lastReplyAt: "2026-12-01T10:02:00.000Z", lastTurnState: .completed))
        #expect(rows[1].done && rows[1].preview == nil && rows[1].lastTurnState == nil)
        #expect(rows[2] == ChatRow(id: "c3", title: ""), "an unknown turn state reads as none")
    }

    @Test func turnEventsDecodeTextAndEnd() throws {
        let decode = { (json: String) throws -> ChatTurnEvent in try JSONDecoder().decode(ChatTurnEvent.self, from: Data(json.utf8)) }
        #expect(try decode(#"{"type":"text","message":2,"delta":"Hel"}"#) == .text(message: 2, delta: "Hel"))
        #expect(try decode(#"{"type":"end","state":"error","text":"","error":"model timed out"}"#) == .end(.error, text: "", error: "model timed out"))
        #expect(try decode(#"{"type":"end","state":"stopped","text":"partial"}"#) == .end(.stopped, text: "partial", error: nil))
        #expect(throws: DecodingError.self) { try decode(#"{"type":"tool"}"#) }
    }

    @Test func transcriptTurnsMapToPhases() throws {
        let transcript = try JSONDecoder().decode(ChatTranscript.self, from: Data("""
        {"chatId":"c1","activeTurnId":"t3","turns":[
          {"turnId":null,"question":"q0","answer":"a0","state":"completed"},
          {"turnId":"t2","question":"q2","answer":"","state":"error","error":"boom"},
          {"turnId":"t3","question":"q3","answer":"","state":"running"}]}
        """.utf8))
        let turns = transcript.merging([])
        #expect(turns.map(\.id) == ["c1#0", "t2", "t3"])
        #expect(turns[0].phase == .ended(.completed, error: nil) && turns[0].reply == "a0")
        #expect(turns[1].phase == .ended(.error, error: "boom"))
        #expect(turns[2].phase == .running && turns[2].isRunning)
    }

    // MARK: State mapping

    @Test func streamedDeltasJoinByMessageAndTheEndReplacesThem() {
        var turn = ChatTurn(id: "s", question: "q", phase: .sending)
        turn.apply(.text(message: 1, delta: "Second"))
        turn.apply(.text(message: 0, delta: "Fir"))
        turn.apply(.text(message: 0, delta: "st"))
        #expect(turn.phase == .running)
        #expect(turn.reply == "First\n\nSecond")
        turn.apply(.end(.completed, text: "Final answer", error: nil))
        #expect(turn.reply == "Final answer" && !turn.isRunning)
        turn.apply(.text(message: 0, delta: "late"))
        #expect(turn.reply == "Final answer", "text after the end is ignored")
    }

    @Test func theLiteralReplyPathPreservesFormattingAndAutolinks() {
        let plain = " The widget shows live chat.\n\nIt keeps line breaks."
        #expect(isPlainReply(plain))
        #expect(answerMarkdown(plain) == AttributedString(plain))
        for reply in ["**Bold**", "`code`", "[a link](https://example.com)", "https://example.com", "www.example.com", "chat@example.com"] {
            #expect(!isPlainReply(reply))
            #expect(answerMarkdown(reply) != AttributedString(reply))
        }
    }

    @Test func previewSaysHowTheLatestTurnEnded() {
        let row = ChatRow(id: "a", title: "a", preview: "## Use `oo runs list` **now**.")
        #expect(chatPreview(row, running: false) == "Use oo runs list now.")
        #expect(chatPreview(row, running: true) == "Replying…")
        var stopped = row; stopped.lastTurnState = .stopped
        #expect(chatPreview(stopped, running: false) == "Stopped. Open the chat to retry.")
        var failed = row; failed.lastTurnState = .interrupted
        #expect(chatPreview(failed, running: false) == "No answer. Open the chat to retry.")
    }

    @Test func onlyAnUnreadReplyWaitsOnTheOwner() {
        #expect(chatWaiting(ChatRow(id: "a", title: "a", unread: true), running: false))
        #expect(!chatWaiting(ChatRow(id: "b", title: "b"), running: false))
        #expect(!chatWaiting(ChatRow(id: "c", title: "c", done: true, unread: true), running: false))
        #expect(!chatWaiting(ChatRow(id: "d", title: "d", unread: true), running: true))
    }

    @Test func chatsGroupIntoTodayAndEarlier() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Europe/Helsinki"))
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 1, hour: 15)))
        let rows = [
            ChatRow(id: "earlier", title: "Which noun lists runs?", lastMessageAt: iso(-26 * 3600, from: now)),
            ChatRow(id: "today-old", title: "PR ready?", lastMessageAt: iso(-3 * 3600, from: now)),
            ChatRow(id: "reopened", title: "Release notes", lastMessageAt: iso(-50 * 3600, from: now)),
            ChatRow(id: "today-new", title: "Live runs", unread: true, lastMessageAt: iso(-60, from: now)),
        ]
        let groups = groupChats(rows, running: ["reopened"], now: now, calendar: calendar)
        #expect(groups.map(\.kind) == [.today, .earlier])
        #expect(groups.map { $0.rows.map(\.id) } == [["today-new", "today-old", "reopened"], ["earlier"]],
                "a chat whose reply is on its way never hides in Earlier")
        #expect(groupChats([], running: []).isEmpty)
        #expect(chatMatches(rows[2], query: " RELEASE ") && !chatMatches(rows[2], query: "ready") && chatMatches(rows[2], query: ""))
    }

    @Test func ageReadsInTheLargestWholeUnit() {
        let now = Date(timeIntervalSince1970: 1_796_130_000)
        #expect(chatAge(iso(-20, from: now), now: now) == "now")
        #expect(chatAge(iso(-23 * 60, from: now), now: now) == "23m")
        #expect(chatAge(iso(-5 * 3600, from: now), now: now) == "5h")
        #expect(chatAge(iso(-30 * 3600, from: now), now: now) == "1d")
        #expect(chatAge(nil, now: now) == "")
    }

    @Test func aProviderErrorShowsItsFirstLineShortened() {
        #expect(briefError("model timed out") == "model timed out")
        let stack = "OAuth refresh failed for anthropic: " + String(repeating: "x", count: 200) + "\n    at refresh (auth.ts:1)"
        let brief = briefError(stack)
        #expect(brief.count == 120 && brief.hasSuffix("…") && !brief.contains("auth.ts"))
    }

    // MARK: Scroll follow

    @Test func liveEdgeAllowsASmallGap() {
        #expect(ScrollFollow.atLiveEdge(offset: 500, viewport: 600, content: 1100))
        #expect(ScrollFollow.atLiveEdge(offset: 480, viewport: 600, content: 1100))
        #expect(!ScrollFollow.atLiveEdge(offset: 400, viewport: 600, content: 1100))
        #expect(ScrollFollow.atLiveEdge(offset: 0, viewport: 600, content: 300), "a short thread is always at the edge")
    }

    @Test func streamGrowthAloneNeverReleasesTheFollow() {
        var follow = ScrollFollow()
        follow.observe(atLiveEdge: false, readerScrolling: false)
        #expect(follow.following)
    }

    @Test func scrollingAwayReleasesAndReturningReengages() {
        var follow = ScrollFollow()
        follow.observe(atLiveEdge: true, readerScrolling: true)
        #expect(follow.following, "a reader scrolling at the edge keeps following")
        follow.observe(atLiveEdge: false, readerScrolling: true)
        #expect(!follow.following)
        follow.observe(atLiveEdge: false, readerScrolling: false)
        #expect(!follow.following, "the stream growing under a released view leaves it there")
        follow.observe(atLiveEdge: true, readerScrolling: true)
        #expect(follow.following)
    }

    @Test func selectionReleasesAndJumpOrSendReengages() {
        var follow = ScrollFollow()
        follow.release()
        let oneLineFromBottom = ScrollFollow.atLiveEdge(offset: 500, viewport: 600, content: 1120)
        #expect(oneLineFromBottom)
        follow.observe(atLiveEdge: oneLineFromBottom, readerScrolling: false)
        #expect(!follow.following)
        follow.engage()
        #expect(follow.following)
    }

    // MARK: Client flow

    @Test @MainActor func aSendStreamsReattachesAfterADropAndEndsOnce() async throws {
        let stub = StubChatGateway()
        await stub.set(scripts: [
            [(1, .text(message: 0, delta: "Two runs ")), (2, .text(message: 0, delta: "are"))],
            [(3, .text(message: 0, delta: " live.")), (4, .end(.completed, text: "Two runs are live.", error: nil))],
        ])
        let client = client(stub)
        await client.refresh()
        let chat = client.newChat()
        #expect(client.newChat() == chat, "an empty chat is reused")
        client.drafts[chat] = "  Which runs are live?  "
        client.sendDraft(chat)
        #expect(client.chatTurns[chat]?.first?.phase == .sending)
        #expect(client.drafts[chat] == "")
        #expect(client.runningChats == [chat])
        #expect(client.chatRow(chat)?.title == "Which runs are live?", "a chat the scan has not indexed is listed from its first question")
        await until { client.chatTurns[chat]?.first?.reply == "Two runs are" }
        #expect(client.chatTurns[chat]?.first?.reply == "Two runs are", "queued text still appears when its connection drops")
        await until { client.chatTurns[chat]?.first?.isRunning == false }
        let turn = try #require(client.chatTurns[chat]?.first)
        #expect(turn.turnId == "t1" && turn.reply == "Two runs are live." && turn.phase == .ended(.completed, error: nil))
        #expect(await stub.streamAfters == [0, 2], "the reattach resumes after the last event received")
        let send = try #require(await stub.sends.first)
        #expect(send["prompt"] == "Which runs are live?" && send["sendId"] == turn.sendId)
        #expect(client.newChat() != chat, "a chat with a turn is not reused")
    }

    @Test @MainActor func anUnreachableSendRetriesUnderItsOwnSendId() async throws {
        let stub = StubChatGateway()
        await stub.set(sendUnreachable: true)
        let client = client(stub)
        await client.refresh()
        let chat = client.newChat()
        client.drafts[chat] = "Why did the nightly schedule fail?"
        client.sendDraft(chat)
        await until { client.chatTurns[chat]?.first?.phase == .unsent() }
        #expect(client.chatTurns[chat]?.first?.phase == .unsent())
        await stub.set(sendUnreachable: false)
        await stub.set(scripts: [[(1, .end(.error, text: "", error: "model timed out"))]])
        let first = try #require(client.chatTurns[chat]?.first)
        client.retry(chat, turn: first.id)
        await until { client.chatTurns[chat]?.first?.phase == .ended(.error, error: "model timed out") }
        #expect(client.chatTurns[chat]?.count == 1, "the resend is the same turn")
        #expect(await stub.sends.map { $0["sendId"] } == [first.sendId])

        await stub.set(scripts: [[(1, .end(.completed, text: "It timed out.", error: nil))]])
        client.retry(chat, turn: first.id)
        await until { client.chatTurns[chat]?.count == 2 && client.chatTurns[chat]?.last?.isRunning == false }
        let sends = await stub.sends
        #expect(sends.count == 2 && sends[1]["sendId"] != first.sendId, "a failed turn is asked again as a new turn")
        #expect(client.chatTurns[chat]?.last?.reply == "It timed out.")
    }

    @Test @MainActor func reopeningKeepsAnUnsentFollowUpAndReconcilesALostAcknowledgement() async throws {
        let stub = StubChatGateway()
        let original = #"{"turnId":"t0","question":"First question","answer":"First answer","state":"completed"}"#
        await stub.set(transcript: """
        {"chatId":"c9","activeTurnId":null,"turns":[\(original)]}
        """)
        let client = client(stub)
        await client.refresh()
        await client.openChat("c9")

        await stub.set(sendUnreachable: true)
        client.drafts["c9"] = "Follow-up"
        client.sendDraft("c9")
        await until { client.chatTurns["c9"]?.last?.phase == .unsent() }
        let pending = try #require(client.chatTurns["c9"]?.last)
        let sendId = try #require(pending.sendId)

        await client.openChat("c9")
        #expect(client.chatTurns["c9"]?.map(\.question) == ["First question", "Follow-up"])
        #expect(client.chatTurns["c9"]?.last == pending)
        #expect(client.drafts["c9"] == "")

        await stub.set(sendUnreachable: false)
        await stub.set(scripts: [[(1, .end(.completed, text: "Follow-up answer", error: nil))]])
        client.retry("c9", turn: pending.id)
        await until { client.chatTurns["c9"]?.last?.reply == "Follow-up answer" }
        #expect(await stub.sends.map { $0["sendId"] } == [sendId])
        #expect(client.chatTurns["c9"]?.count == 2)

        await stub.set(sendUnreachable: true)
        client.drafts["c9"] = "Lost acknowledgement"
        client.sendDraft("c9")
        await until { client.chatTurns["c9"]?.last?.phase == .unsent() }
        let lost = try #require(client.chatTurns["c9"]?.last)
        let lostId = try #require(lost.sendId)
        await stub.set(transcript: """
        {"chatId":"c9","activeTurnId":null,"turns":[\(original),
          {"turnId":"t1","sendId":"\(sendId)","question":"Follow-up","answer":"Follow-up answer","state":"completed"},
          {"turnId":"t2","sendId":"\(lostId)","question":"Lost acknowledgement","answer":"Already answered","state":"completed"}]}
        """)
        await client.openChat("c9")
        #expect(client.chatTurns["c9"]?.map(\.reply) == ["First answer", "Follow-up answer", "Already answered"])
        #expect(client.chatTurns["c9"]?.last?.id == lost.id)
    }

    @Test @MainActor func stopBeforeTheAcknowledgementLandsOnceItArrives() async throws {
        let stub = StubChatGateway()
        await stub.set(scripts: [[(1, .end(.stopped, text: "", error: nil))]])
        let client = client(stub)
        await client.refresh()
        let chat = client.newChat()
        client.drafts[chat] = "Summarize every open review thread"
        client.sendDraft(chat)
        client.stop(chat)
        await until { client.chatTurns[chat]?.first?.isRunning == false }
        #expect(await stub.posts.map(\.path).contains("/chats/\(chat)/turns/t1/stop"))
        #expect(client.chatTurns[chat]?.first?.phase == .ended(.stopped, error: nil))
    }

    @Test @MainActor func aBusyFollowUpSurvivesReopeningAndRetriesWithItsOriginalSendId() async throws {
        let stub = StubChatGateway()
        let original = #"{"turnId":"t0","question":"First question","answer":"First answer","state":"completed"}"#
        await stub.set(transcript: """
        {"chatId":"c9","activeTurnId":null,"turns":[\(original)]}
        """)
        let client = client(stub)
        await client.refresh()
        await client.openChat("c9")

        await stub.set(busyTurnId: "other")
        client.drafts["c9"] = "Follow-up"
        client.sendDraft("c9")
        await until { client.canSend(in: "c9") }
        let rejected = try #require(client.chatTurns["c9"]?.last)
        let sendId = try #require(rejected.sendId)
        #expect(rejected.turnId == nil)

        await stub.set(transcript: """
        {"chatId":"c9","activeTurnId":"other","turns":[\(original),
          {"turnId":"other","question":"Other client's question","answer":"","state":"running"}]}
        """)
        await stub.set(scripts: [[], [(1, .end(.completed, text: "Other client's answer", error: nil))]])
        await client.openChat("c9")
        #expect(client.chatTurns["c9"]?.map(\.question) == ["First question", "Other client's question", "Follow-up"])
        #expect(client.chatTurns["c9"]?.last == rejected)
        #expect(!client.canSend(in: "c9"))
        await until { client.canSend(in: "c9") }
        #expect(client.chatTurns["c9"]?.first { $0.turnId == "other" }?.reply == "Other client's answer")

        await stub.set(busyTurnId: nil)
        await stub.set(scripts: [[(1, .end(.completed, text: "Follow-up answer", error: nil))]])
        client.retry("c9", turn: rejected.id)
        await until { client.chatTurns["c9"]?.last?.reply == "Follow-up answer" }
        #expect(client.chatTurns["c9"]?.count == 3)
        #expect(client.chatTurns["c9"]?.last?.id == rejected.id)
        #expect(await stub.sends == [
            ["prompt": "Follow-up", "sendId": sendId],
            ["prompt": "Follow-up", "sendId": sendId],
        ])
    }

    @Test @MainActor func openingAChatReattachesToItsRunningTurn() async throws {
        let stub = StubChatGateway()
        await stub.set(transcript: #"{"chatId":"c9","activeTurnId":"t1","turns":[{"turnId":"t1","question":"Draft the release notes","answer":"","state":"running"}]}"#)
        await stub.set(scripts: [[(5, .text(message: 0, delta: "Notes")), (6, .end(.completed, text: "Notes for 0.9", error: nil))]])
        let client = client(stub)
        await client.openChat("c9")
        await until { client.chatTurns["c9"]?.first?.isRunning == false }
        #expect(client.chatTurns["c9"]?.first?.reply == "Notes for 0.9")
    }

    @Test @MainActor func seenWritesThroughTheGateway() async throws {
        let stub = StubChatGateway()
        await stub.set(chats: #"[{"id":"c1","title":"t","unread":true,"lastReplyAt":"2026-12-01T10:02:00.000Z","lastMessageAt":"2026-12-01T10:02:00.000Z"}]"#)
        let client = client(stub)
        await client.refresh()
        #expect(client.waitingChats == 1)
        client.markChatSeen("c1", through: "2026-12-01T10:02:00.000Z")
        await until { client.waitingChats == 0 }
        #expect(client.waitingChats == 0)
        let posts = await stub.posts
        #expect(posts.map(\.path) == ["/chats/c1/seen"])
        #expect(posts.first?.body["through"] as? String == "2026-12-01T10:02:00.000Z")
    }

    @Test(arguments: [false, true])
    @MainActor func aFailedSeenWriteRetriesOnlyThroughTheReplyThatWasVisible(newerReplyIndexed: Bool) async throws {
        let stub = StubChatGateway()
        let visible = "2026-12-01T10:02:00.000Z"
        let newer = "2026-12-01T10:03:00.000Z"
        let unread = #"[{"id":"c1","unread":true,"lastReplyAt":"\#(visible)"}]"#
        await stub.set(chats: unread)
        await stub.failNextSeenWrite()
        let client = client(stub)
        await client.refresh()
        client.markChatSeen("c1", through: visible)
        await until { await stub.posts.count == 1 }
        #expect(client.waitingChats == 1)

        if newerReplyIndexed {
            await stub.set(chats: unread.replacingOccurrences(of: visible, with: newer))
        }
        for _ in 0..<3 {
            await client.refresh()
            try await Task.sleep(for: .milliseconds(30))
        }
        #expect(await stub.posts.map { $0.body["through"] as? String } == [visible, visible])
        #expect(client.chatRow("c1")?.lastReplyAt == (newerReplyIndexed ? newer : visible))
        #expect(client.waitingChats == (newerReplyIndexed ? 1 : 0))
    }
}

@Suite("native chat", .serialized)
@MainActor
struct NativeChatTests {
    private let replyAt = "2026-12-01T10:02:00.000Z"

    private func panel(_ chat: String) -> ChatPanel { ChatPanel(visit: PanelVisit(chat), onBack: {}, onNew: {}) }

    @Test func aReplyHoldsItsPositionWhenWorkingCompletes() async throws {
        let (events, stream) = AsyncThrowingStream<(seq: Int, event: ChatTurnEvent), Error>.makeStream()
        defer { stream.finish() }
        let client = ChatTests().client(StubChatGateway(), turnEvents: { _, _, _ in events })
        await client.refresh()
        let chat = client.newChat()
        let panel = NativeChatWindow(panel(chat).environmentObject(client))
        defer { panel.close() }
        client.drafts[chat] = "Show the results."
        client.sendDraft(chat)
        let reply = (1...55).map { "Line \($0) of the reply." }.joined(separator: "\n")
        stream.yield((1, .text(message: 0, delta: reply)))
        await ChatTests().until { client.chatTurns[chat]?.last?.reply == reply }
        #expect(client.chatTurns[chat]?.last?.phase == .running)
        try await Task.sleep(for: .milliseconds(200))

        let scroll = try #require(panel.threadScrollView)
        let document = try #require(scroll.documentView)
        let workingHeight = document.frame.height
        let workingOffset = scroll.documentVisibleRect.minY
        #expect(workingOffset > 0, "the reply fills the thread and the reader follows its live edge")

        stream.yield((2, .end(.completed, text: reply, error: nil)))
        await ChatTests().until { client.chatTurns[chat]?.last?.phase == .ended(.completed, error: nil) }
        #expect(client.chatTurns[chat]?.last?.answer == reply)
        try await Task.sleep(for: .milliseconds(200))
        #expect(document.frame.height == workingHeight)
        #expect(scroll.documentVisibleRect.minY == workingOffset, "the same reply stays at the same viewport offset")
    }

    @Test func aFailedOpenRecoversAndOnlyThenMarksTheDisplayedReplySeen() async throws {
        let stub = StubChatGateway()
        await stub.set(chats: unread)
        let client = ChatTests().client(stub)
        await client.refresh()
        let panel = NativeChatWindow(panel("c9").environmentObject(client))
        defer { panel.close() }

        try await Task.sleep(for: .milliseconds(300))
        #expect(client.chatTurns["c9"] == nil)
        #expect(client.chatRow("c9")?.unread == true)
        #expect(await stub.posts.isEmpty)
        await stub.set(transcript: transcript(answer: "The saved reply."))
        await ChatTests().until { client.chatRow("c9")?.unread == false }
        #expect(client.chatTurns["c9"]?.first?.reply == "The saved reply.")
        #expect(await stub.posts.map(\.path) == ["/chats/c9/seen"])
        #expect(await stub.posts.first?.body["through"] as? String == replyAt)
    }

    @Test func aFailedAnswerWaitsUntilItsChatIsOpened() async throws {
        let stub = StubChatGateway()
        await stub.set(chats: #"[{"id":"c9","title":"Chat","unread":true,"lastMessageAt":"2026-12-01T10:01:00.000Z","lastReplyAt":"\#(replyAt)","lastTurnState":"error"}]"#)
        await stub.set(transcript: #"{"chatId":"c9","activeTurnId":null,"turns":[{"turnId":"t9","question":"Q","answer":"","state":"error","error":"no model configured","replyAt":"\#(replyAt)"}]}"#)
        let client = ChatTests().client(stub)
        await client.refresh()
        #expect(client.waitingChats == 1)
        let window = NativeChatWindow(panel("c9").environmentObject(client))
        defer { window.close() }
        await ChatTests().until { client.waitingChats == 0 }
        #expect(client.waitingChats == 0)
        #expect(await stub.posts.first?.body["through"] as? String == replyAt)
    }

    @Test func anUnreadReplyBelowTheViewportStaysUnreadUntilJump() async throws {
        let stub = StubChatGateway()
        await stub.set(chats: unread)
        let client = ChatTests().client(stub)
        let earlier = ChatTurnEvent.end(.completed, text: String(repeating: "An earlier reply.\n", count: 100), error: nil)
        await stub.set(scripts: [[(1, earlier)]])
        await client.refresh()
        let chat = client.newChat()
        let panel = NativeChatWindow(panel(chat).environmentObject(client))
        defer { panel.close() }
        client.drafts[chat] = "Earlier question"
        client.sendDraft(chat)
        await ChatTests().until { client.chatTurns[chat]?.last?.isRunning == false }

        let later = ChatTurnEvent.end(.completed, text: String(repeating: "Latest reply.\n", count: 100), error: nil, replyAt: replyAt)
        await stub.set(scripts: [[], [(1, later)]])
        await stub.set(chats: unread.replacingOccurrences(of: "c9", with: chat))
        client.drafts[chat] = "Latest question"
        client.sendDraft(chat)
        try await Task.sleep(for: .milliseconds(350))
        panel.scrollUp()
        await ChatTests().until { client.chatTurns[chat]?.last?.isRunning == false }
        try await Task.sleep(for: .milliseconds(250))
        #expect(client.chatTurns[chat]?.last?.reply.hasPrefix("Latest reply.") == true)
        #expect(client.chatRow(chat)?.unread == true)
        #expect(await stub.posts.isEmpty)
        panel.click(x: 220, y: 78)
        await ChatTests().until { client.chatRow(chat)?.unread == false }
        #expect(await stub.posts.map(\.path) == ["/chats/\(chat)/seen"])
    }

    @Test func readingAReplyBeforeItIsIndexedClearsItsBadgeAfterThePanelCloses() async throws {
        let stub = StubChatGateway()
        await stub.set(scripts: [[(1, .end(.completed, text: "A short answer.", error: nil, replyAt: replyAt))]])
        let client = ChatTests().client(stub)
        await client.refresh()
        let chat = client.newChat()
        let panel = NativeChatWindow(panel(chat).environmentObject(client))
        client.drafts[chat] = "A quick question"
        client.sendDraft(chat)
        await ChatTests().until { client.chatTurns[chat]?.last?.replyAt == replyAt }
        try await Task.sleep(for: .milliseconds(250))
        panel.close()
        panel.contentView = nil
        #expect(await stub.posts.isEmpty)

        await stub.set(chats: unread.replacingOccurrences(of: "c9", with: chat))
        await client.refresh()
        await ChatTests().until { client.chatRow(chat)?.unread == false }
        #expect(await stub.posts.map(\.path) == ["/chats/\(chat)/seen"])
        #expect(await stub.posts.first?.body["through"] as? String == replyAt)
        #expect(client.waitingChats == 0)
    }

    @Test func shiftReturnInsertsANewlineAndPlainReturnSendsBothLines() async throws {
        let stub = StubChatGateway()
        await stub.set(scripts: [[(1, .end(.completed, text: "OK", error: nil))]])
        let client = ChatTests().client(stub)
        await client.refresh()
        let chat = client.newChat()
        let panel = NativeChatWindow(panel(chat).environmentObject(client))
        defer { panel.close() }
        try await Task.sleep(for: .milliseconds(250))
        let field = try #require(panel.firstResponder as? NSTextView)
        field.insertText("First line", replacementRange: field.selectedRange())
        panel.press("\r", code: 36, modifiers: .shift)
        field.insertText("Second line", replacementRange: field.selectedRange())
        #expect(client.drafts[chat] == "First line\nSecond line")
        #expect(await stub.sends.isEmpty)

        panel.press("\r", code: 36)
        await ChatTests().until { client.chatTurns[chat]?.last?.isRunning == false }
        #expect(await stub.sends.map { $0["prompt"] } == ["First line\nSecond line"])
        #expect(client.drafts[chat] == "")
    }

    /// The composer of an open empty chat in the panel that ships.
    private func composer() async throws -> (client: DaemonClient, chat: String, panel: FloatingPanel, editor: NSTextView) {
        let client = ChatTests().client(StubChatGateway())
        await client.refresh()
        let chat = client.newChat()
        let host = NSHostingController(rootView: panel(chat).environmentObject(client).frame(width: 440, height: 716, alignment: .top))
        let panel = FloatingPanel(contentViewController: host, panelScreen: PanelScreen())
        panel.isReleasedWhenClosed = false
        panel.hideFromOwner()
        panel.showTopRight()
        try await Task.sleep(for: .milliseconds(250))
        return (client, chat, panel, try #require(panel.firstResponder as? NSTextView))
    }

    @Test func theComposerPastesAndCopiesWithCommandKeys() async throws {
        let (client, chat, panel, composer) = try await composer()
        NSApp.mainMenu = makeMainMenu()
        defer {
            panel.close()
            NSApp.mainMenu = nil
        }
        withPrivateClipboard { clipboard in
            clipboard.clearContents()
            clipboard.setString("Pasted question", forType: .string)
            command("v", on: composer)
            #expect(client.drafts[chat] == "Pasted question")

            command("a", on: composer)
            clipboard.clearContents()
            command("c", on: composer)
            #expect(clipboard.string(forType: .string) == "Pasted question")
        }
    }

    @Test func theEmptyComposerShowsNoWritingToolsBadge() async throws {
        let (_, _, panel, _) = try await composer()
        defer { panel.close() }
        // The badge is a window of its own, so a failure would show one. Off every screen, it cannot.
        panel.setFrameOrigin(NSPoint(x: -20_000, y: -20_000))
        try await Task.sleep(for: .milliseconds(2000))
        #expect((panel.childWindows ?? []).isEmpty, "no Writing Tools badge window beside the empty composer")
    }

    /// Performs the main menu item bound to Command-<key> on the composer, as AppKit does for that keystroke.
    private func command(_ key: String, on responder: NSResponder) {
        let item = NSApp.mainMenu?.items.compactMap(\.submenu).flatMap(\.items)
            .first { $0.keyEquivalent == key && $0.keyEquivalentModifierMask == .command }
        guard let item, let action = item.action else { Issue.record("no menu item for Command-\(key)"); return }
        NSApp.sendAction(action, to: responder, from: item)
    }

    private var unread: String {
        #"[{"id":"c9","title":"Saved chat","unread":true,"lastReplyAt":"\#(replyAt)"}]"#
    }

    private func transcript(answer: String) -> String {
        #"""
        {"chatId":"c9","activeTurnId":null,"turns":[{"turnId":"t0","question":"Saved question","answer":"\#(answer)","state":"completed","replyAt":"\#(replyAt)"}]}
        """#
    }
}

/// The widget in a real window the owner never sees, driven by real events.
@MainActor
final class NativeChatWindow: NSWindow {
    override var canBecomeKey: Bool { true }

    var threadScrollView: NSScrollView? {
        func scrollViews(in view: NSView) -> [NSScrollView] {
            if let scroll = view as? NSScrollView { return [scroll] }
            return view.subviews.flatMap(scrollViews)
        }
        return contentView.flatMap { scrollViews(in: $0).max { $0.frame.height < $1.frame.height } }
    }

    init<Content: View>(_ root: Content, fit: Bool = false) {
        _ = NSApplication.shared
        let host = NSHostingView(rootView: fit ? AnyView(root) : AnyView(root.frame(width: 440, height: 716, alignment: .top)))
        let size = fit ? host.fittingSize : NSSize(width: 440, height: 716)
        super.init(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        appearance = NSAppearance(named: .darkAqua)
        contentView = host
        setFrameOrigin(.zero)
        hideFromOwner()
        orderFrontRegardless()
    }

    /// Resize to the content, as the floating panel does.
    func fit() {
        guard let size = contentView?.fittingSize, size != frame.size else { return }
        setContentSize(size)
        setFrameOrigin(.zero)
    }

    /// Let SwiftUI settle, then resize to what it drew.
    func settle() async {
        for _ in 0..<3 {
            try? await Task.sleep(for: .milliseconds(100))
            fit()
        }
    }

    func click(x: CGFloat, top: CGFloat) { click(x: x, y: frame.height - top) }

    func press(_ character: String, code: UInt16, modifiers: NSEvent.ModifierFlags = []) {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: modifiers,
                                         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: windowNumber,
                                         context: nil, characters: character, charactersIgnoringModifiers: character,
                                         isARepeat: false, keyCode: code)!
            sendEvent(event)
        }
    }

    func click(x: CGFloat, y: CGFloat) {
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            sendEvent(NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: y), modifierFlags: [],
                                         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: windowNumber,
                                         context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!)
        }
    }

    func scrollUp() {
        guard let screen = NSScreen.screens.first else { return }
        let inside = CGPoint(x: 220, y: screen.frame.height - 300)
        for (phase, delta) in [(1, 0), (2, 160), (2, 160), (4, 0)] as [(Int64, Int32)] {
            let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: delta, wheel2: 0, wheel3: 0)!
            event.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            event.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
            event.location = inside
            sendEvent(NSEvent(cgEvent: event)!)
            RunLoop.current.run(until: Date().addingTimeInterval(0.06))
        }
    }
}
