// Unit tests for widget chats: the Gateway's chat payloads, the Drawer's status, preview, and
// grouping rules, the Message Scroller follow rule, and the client's send, stream, reattach, and
// retry flow over stubbed Gateway seams.

import Testing
import Foundation
@testable import oo_widget

private actor StubChatGateway {
    var chats = Data("[]".utf8)
    var transcript: Data?
    private(set) var sends: [[String: String]] = []
    private(set) var posts: [(path: String, body: [String: Any])] = []
    private(set) var streamAfters: [Int] = []
    var sendStatus = 202
    var sendUnreachable = false
    /// Each stream request plays the next script; a script ending without `end` drops the stream.
    var scripts: [[(Int, ChatTurnEvent)]] = []

    func fetch(_ path: String) throws -> Data {
        switch path {
        case "/ready": return Data(#"{"setupRequired":false}"#.utf8)
        case "/session-state": return Data("[]".utf8)
        case "/chats": return chats
        default:
            if path.hasPrefix("/chats/"), let transcript { return transcript }
            throw URLError(.badURL)
        }
    }

    func post(_ path: String, _ body: Data) {
        posts.append((path, (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]))
    }

    func exchange(_ path: String, _ body: Data) throws -> (status: Int, body: Data) {
        if path.hasSuffix("/stop") { posts.append((path, [:])); return (200, Data(#"{"ok":true}"#.utf8)) }
        if sendUnreachable { throw URLError(.cannotConnectToHost) }
        sends.append((try JSONSerialization.jsonObject(with: body) as? [String: String]) ?? [:])
        return (sendStatus, Data(#"{"chatId":"c1","turnId":"t1"}"#.utf8))
    }

    func nextScript(after: Int) -> [(Int, ChatTurnEvent)] {
        streamAfters.append(after)
        return scripts.isEmpty ? [] : scripts.removeFirst()
    }

    func set(chats: String) { self.chats = Data(chats.utf8) }
    func set(transcript: String) { self.transcript = Data(transcript.utf8) }
    func set(scripts: [[(Int, ChatTurnEvent)]]) { self.scripts = scripts }
    func set(sendUnreachable: Bool) { self.sendUnreachable = sendUnreachable }
}

@Suite("widget chats")
struct ChatTests {
    @MainActor private func client(_ stub: StubChatGateway) -> DaemonClient {
        DaemonClient(
            discover: { DaemonClient.Discovery(port: 1, authToken: "t") },
            fetchData: { path, _ in try await stub.fetch(path) },
            postData: { path, body, _ in await stub.post(path, body) },
            exchange: { path, body, _ in try await stub.exchange(path, body) },
            turnEvents: { _, after, _ in
                AsyncThrowingStream { continuation in
                    Task {
                        for item in await stub.nextScript(after: after) { continuation.yield((seq: item.0, event: item.1)) }
                        continuation.finish(throwing: URLError(.networkConnectionLost))
                    }
                }
            }
        )
    }

    @MainActor private func until(_ condition: () -> Bool) async {
        for _ in 0..<300 where !condition() { try? await Task.sleep(nanoseconds: 10_000_000) }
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
        #expect(rows[0] == ChatRow(id: "c1", title: "Who owns the helper?", preview: "Nobody yet.", needsYou: true, unread: true,
                                   createdAt: "2026-12-01T10:00:00.000Z", lastMessageAt: "2026-12-01T10:02:00.000Z",
                                   lastReplyAt: "2026-12-01T10:02:00.000Z", lastTurnState: .completed))
        #expect(rows[1].done && rows[1].preview == nil && rows[1].lastTurnState == nil)
        #expect(rows[2] == ChatRow(id: "c3", title: ""), "unknown attention and turn states read as idle and none")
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
        let turns = transcript.chatTurns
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

    @Test func statusPrefersWorkingThenDoneThenNeedsYou() {
        let waiting = ChatRow(id: "a", title: "a", needsYou: true)
        #expect(chatStatus(waiting, running: true) == .working)
        #expect(chatStatus(waiting, running: false) == .needsYou)
        #expect(chatStatus(ChatRow(id: "b", title: "b", needsYou: true, done: true), running: false) == .done)
        #expect(chatStatus(ChatRow(id: "c", title: "c"), running: false) == .idle)
    }

    @Test func previewSaysHowTheLatestTurnEnded() {
        let row = ChatRow(id: "a", title: "a", preview: "Use `oo runs list`.")
        #expect(chatPreview(row, running: false) == "Use oo runs list.")
        #expect(chatPreview(row, running: true) == "Working…")
        var stopped = row; stopped.lastTurnState = .stopped
        #expect(chatPreview(stopped, running: false) == "Stopped. Open the chat to retry.")
        var failed = row; failed.lastTurnState = .interrupted
        #expect(chatPreview(failed, running: false) == "No answer. Open the chat to retry.")
    }

    @Test func aWaitingOrUnreadChatMarksTheDoorsButADoneOneDoesNot() {
        #expect(chatWaiting(ChatRow(id: "a", title: "a", needsYou: true), running: false))
        #expect(chatWaiting(ChatRow(id: "b", title: "b", unread: true), running: false))
        #expect(!chatWaiting(ChatRow(id: "c", title: "c", needsYou: true, done: true, unread: true), running: false))
        #expect(!chatWaiting(ChatRow(id: "d", title: "d", unread: true), running: true))
    }

    @Test func drawerGroupsNeedsYouWorkingTodayEarlier() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Europe/Helsinki"))
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 1, hour: 15)))
        let rows = [
            ChatRow(id: "earlier", title: "Which noun lists runs?", done: true, lastMessageAt: iso(-26 * 3600, from: now)),
            ChatRow(id: "today-old", title: "PR ready?", lastMessageAt: iso(-3 * 3600, from: now)),
            ChatRow(id: "work-2", title: "Release notes", createdAt: iso(-60, from: now), lastMessageAt: iso(-1, from: now)),
            ChatRow(id: "needs", title: "Scheduler migration", needsYou: true, lastMessageAt: iso(-23 * 60, from: now)),
            ChatRow(id: "today-new", title: "Done child row", done: true, lastMessageAt: iso(-60 * 60, from: now)),
            ChatRow(id: "work-1", title: "Live runs", createdAt: iso(-600, from: now), lastMessageAt: iso(-2, from: now)),
        ]
        let groups = groupChats(rows, running: ["work-1", "work-2"], now: now, calendar: calendar)
        #expect(groups.map(\.kind) == [.needsYou, .working, .today, .earlier])
        #expect(groups.map { $0.rows.map(\.id) } == [["needs"], ["work-1", "work-2"], ["today-new", "today-old"], ["earlier"]])
        #expect(groupChats(rows, running: [], query: "RELEASE", now: now, calendar: calendar).flatMap(\.rows).map(\.id) == ["work-2"])
        #expect(groupChats(rows, running: [], query: "nothing like it", now: now, calendar: calendar).isEmpty)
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
        follow.observe(atLiveEdge: false, readerScrolling: false)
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
        await until { client.chatTurns[chat]?.first?.phase == .unsent }
        #expect(client.chatTurns[chat]?.first?.phase == .unsent)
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

    @Test @MainActor func openingAChatReattachesToItsRunningTurn() async throws {
        let stub = StubChatGateway()
        await stub.set(transcript: #"{"chatId":"c9","activeTurnId":"t1","turns":[{"turnId":"t1","question":"Draft the release notes","answer":"","state":"running"}]}"#)
        await stub.set(scripts: [[(5, .text(message: 0, delta: "Notes")), (6, .end(.completed, text: "Notes for 0.9", error: nil))]])
        let client = client(stub)
        await client.openChat("c9")
        await until { client.chatTurns["c9"]?.first?.isRunning == false }
        #expect(client.chatTurns["c9"]?.first?.reply == "Notes for 0.9")
    }

    @Test @MainActor func doneAndSeenWriteThroughTheGateway() async throws {
        let stub = StubChatGateway()
        await stub.set(chats: #"[{"id":"c1","title":"t","attention":"needs-you","done":false,"unread":true,"lastReplyAt":"2026-12-01T10:02:00.000Z","lastMessageAt":"2026-12-01T10:02:00.000Z"}]"#)
        let client = client(stub)
        await client.refresh()
        #expect(client.chatsWaiting())
        #expect(!client.chatsWaiting(except: "c1"))
        client.markChatSeen("c1")
        #expect(client.chatRow("c1")?.unread == false)
        client.markChatDone("c1")
        #expect(client.chatRow("c1")?.done == true, "Done shows before the daemon confirms it")
        var posts = await stub.posts
        for _ in 0..<300 where posts.count < 2 {
            try await Task.sleep(nanoseconds: 10_000_000)
            posts = await stub.posts
        }
        #expect(posts.contains { $0.path == "/chats/c1/seen" && $0.body["through"] as? String == "2026-12-01T10:02:00.000Z" })
        #expect(posts.contains { $0.path == "/done" && ($0.body["ids"] as? [String]) == ["c1"] })
    }
}
