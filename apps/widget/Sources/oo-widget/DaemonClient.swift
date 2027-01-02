// The widget's seam to the daemon — a THIN CLIENT (OpenClaw gateway pattern): it discovers the
// live port, GETs the session projection, and subscribes to the SSE /events stream
// so changes land instantly. The poll is the heartbeat (covers SSE gaps + offline→online); the SSE
// frame is just a "refetch now" nudge, so the GET path stays the single source of shape.

import AppKit
import Combine
import Foundation

@MainActor
final class DaemonClient: ObservableObject {
    static let shared = DaemonClient()

    typealias DiscoverGateway = @Sendable () -> Discovery?
    typealias FetchData = @Sendable (_ path: String, _ discovery: Discovery) async throws -> Data
    typealias PostData = @Sendable (_ path: String, _ body: Data, _ discovery: Discovery) async throws -> Void
    /// A POST whose status the caller reads: a chat send answers 202, 200, or 409.
    typealias Exchange = @Sendable (_ path: String, _ body: Data, _ discovery: Discovery) async throws -> (status: Int, body: Data)
    /// A turn's SSE events after `after`, each with its sequence number.
    typealias TurnEvents = @Sendable (_ path: String, _ after: Int, _ discovery: Discovery) -> AsyncThrowingStream<(seq: Int, event: ChatTurnEvent), Error>

    private let discover: DiscoverGateway
    private let fetchData: FetchData
    private let postData: PostData
    private let exchange: Exchange
    private let turnEvents: TurnEvents

    nonisolated init(
        discover: @escaping DiscoverGateway = { DaemonClient.discoverGateway() },
        fetchData: @escaping FetchData = { path, discovery in
            try await DaemonClient.data(path, discovery: discovery)
        },
        postData: @escaping PostData = { path, body, discovery in
            try await DaemonClient.post(path, body: body, discovery: discovery)
        },
        exchange: @escaping Exchange = { path, body, discovery in
            try await DaemonClient.exchange(path, body: body, discovery: discovery)
        },
        turnEvents: @escaping TurnEvents = { path, after, discovery in
            DaemonClient.turnEvents(path, after: after, discovery: discovery)
        }
    ) {
        self.discover = discover
        self.fetchData = fetchData
        self.postData = postData
        self.exchange = exchange
        self.turnEvents = turnEvents
    }

    @Published var snapshot = WidgetSnapshot()
    @Published var online = false
    @Published var setupRequired = false
    @Published var port = defaultPort

    nonisolated static let defaultPort = 47711

    nonisolated static func harnessHome(environment: [String: String] = ProcessInfo.processInfo.environment) -> String {
        if let configured = environment["OO_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines), !configured.isEmpty {
            return configured
        }
        return (NSHomeDirectory() as NSString).appendingPathComponent(".owner-operator")
    }

    private var pollTimer: Timer?
    private var sseTask: Task<Void, Never>?
    private var started = false
    private var refreshInFlight = false
    private var refreshDirty = false
    private var refreshWaiters: [CheckedContinuation<Void, Never>] = []

    // The last payload the daemon gave us (the truth we render), plus the rows hidden while an
    // owner write (done, snooze, wake) is in flight, counted per id so overlapping writes nest.
    private var lastRows: [SessionStateRow] = []
    private var pendingWrites: [String: Int] = [:]
    private var pendingRenames: [String: String] = [:]

    var needsYou: Int { snapshot.count(.needsYou) }
    var working: Int { snapshot.count(.working) }

    /// Threads whose turn JUST completed — in the needs-you section and entered needs-you within
    /// `window` seconds. Most-recently-finished first. The set the collapsed HUD softly pulses
    /// through; a snoozed row is never in it.
    func freshNeedsYou(window: TimeInterval = 300) -> [SessionStateRow] {
        let now = Date()
        return snapshot.section(.needsYou).rows
            .filter { $0.state == .needsYou }
            .filter {
                guard let since = parseISODate($0.stateSince) else { return false }
                let age = now.timeIntervalSince(since)
                return age >= 0 && age <= window
            }
            .sorted { $0.stateSince > $1.stateSince }
    }

    func start() {
        guard !started else { return }
        started = true
        Task { await refresh() }
        pollTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { await self?.refresh() }
        }
        startSSE()
    }

    nonisolated struct Discovery: Sendable {
        let port: Int
        let authToken: String
    }

    nonisolated struct Readiness: Decodable {
        let setupRequired: Bool
    }

    /// <OO_HOME>/daemon.json → the authenticated local Gateway discovery record.
    nonisolated static func discoverGateway() -> Discovery? {
        let path = (harnessHome() as NSString).appendingPathComponent("daemon.json")
        guard let data = FileManager.default.contents(atPath: path),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let port = obj["port"] as? Int,
              let authToken = obj["authToken"] as? String,
              !authToken.isEmpty else { return nil }
        return Discovery(port: port, authToken: authToken)
    }

    nonisolated static func discoverPort() -> Int {
        discoverGateway()?.port ?? defaultPort
    }

    func refresh() async {
        if refreshInFlight {
            refreshDirty = true
            return
        }
        refreshInFlight = true
        repeat {
            refreshDirty = false
            await refreshOnce()
        } while refreshDirty
        refreshInFlight = false
        let waiters = refreshWaiters
        refreshWaiters = []
        for waiter in waiters { waiter.resume() }
    }

    /// A refetch that reads after this call, even when a read is already in flight: an owner
    /// write must not un-hide its row on a payload fetched before the write landed.
    private func refetch() async {
        guard refreshInFlight else { return await refresh() }
        refreshDirty = true
        await withCheckedContinuation { refreshWaiters.append($0) }
    }

    private func refreshOnce() async {
        guard let discovery = discover() else {
            clearDisconnectedState()
            return
        }
        do {
            let readiness = try decode(Readiness.self, from: await fetchData("/ready", discovery))
            let rows = try decode([SessionStateRow].self, from: await fetchData("/session-state", discovery))
            lastRows = rows
            port = discovery.port
            setupRequired = readiness.setupRequired
            online = true
            rebuild()
            // A daemon without the chat history keeps the chats it had; the session list still renders.
            if let chats = try? decode([ChatRow].self, from: await fetchData("/chats", discovery)) {
                serverChats = chats
                rebuildChats()
                for id in pendingSeen.keys { flushSeen(id) }
            }
            // So does a daemon that does not list schedule runs.
            if let schedules = try? decode([ScheduleRow].self, from: await fetchData("/schedules", discovery)),
               let runs = try? decode([ScheduleRunRow].self, from: await fetchData("/schedule-runs", discovery)) {
                serverSchedules = arrangeSchedules(schedules, runs: runs)
                schedulesLoaded = true
                rebuildSchedules()
                for (id, seen) in pendingRunSeen { postRunSeen(seen.runId, schedule: id) }
            }
        } catch {
            clearDisconnectedState()
            return
        }
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        try JSONDecoder().decode(type, from: data)
    }

    private func clearDisconnectedState() {
        online = false
        setupRequired = false
        lastRows = []
        rebuild()
    }

    // MARK: - Widget chats

    /// The Chats tab's rows: the daemon's history, plus chats this widget started that the session
    /// monitor has not indexed yet.
    @Published private(set) var chatRows: [ChatRow] = []
    /// Each chat's turns as this widget knows them, by chat id.
    @Published private(set) var chatTurns: [String: [ChatTurn]] = [:]
    /// Unsent text per chat; it survives hiding the panel and switching chats.
    @Published var drafts: [String: String] = [:]

    private var serverChats: [ChatRow] = []
    private var chatTitles: [String: String] = [:]
    private var seenThrough: [String: String] = [:]
    private var pendingSeen: [String: String] = [:]
    private var seenInFlight: Set<String> = []
    private var stopRequested: Set<String> = []
    private var followers: [String: Task<Void, Never>] = [:]

    /// Chats with a turn running, as this widget sees them.
    var runningChats: Set<String> { Set(chatTurns.filter { $0.value.contains(where: \.isRunning) }.keys) }

    func chatRow(_ id: String) -> ChatRow? { chatRows.first { $0.id == id } }

    /// Chats with a reply the owner has not opened.
    var waitingChats: Int {
        let running = runningChats
        return chatRows.count { chatWaiting($0, running: running.contains($0.id)) }
    }

    /// A fresh chat, or the empty one already open, so New chat never piles up empty chats.
    func newChat() -> String {
        if let empty = chatTurns.first(where: { $0.value.isEmpty && chatRow($0.key) == nil })?.key { return empty }
        let id = UUID().uuidString.lowercased()
        chatTurns[id] = []
        return id
    }

    /// Load a chat's turns from its transcript and reattach to a running turn. A chat with a turn
    /// this widget is already following keeps what it has.
    @discardableResult
    func openChat(_ id: String) async -> Bool {
        let before = chatTurns[id]
        if before?.contains(where: \.isRunning) == true || (before?.isEmpty == true && chatRow(id) == nil) {
            return true
        }
        guard let discovery = discover(),
              let transcript = try? decode(ChatTranscript.self, from: await fetchData("/chats/\(id)", discovery)),
              !Task.isCancelled else { return false }
        let local = chatTurns[id] ?? []
        if local.contains(where: \.isRunning) { return true }
        guard chatTurns[id] == before else { return false }
        chatTurns[id] = transcript.merging(local)
        if let active = transcript.activeTurnId, let turn = chatTurns[id]?.first(where: { $0.turnId == active }) {
            follow(chat: id, turn: turn.id, turnId: active)
        }
        rebuildChats()
        return true
    }

    func canSend(in chatId: String) -> Bool {
        guard online, !setupRequired, let turns = chatTurns[chatId] else { return false }
        return !turns.contains(where: \.isRunning)
    }

    /// Send the chat's draft as a new turn.
    func sendDraft(_ chatId: String) {
        let question = (drafts[chatId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty, canSend(in: chatId) else { return }
        drafts[chatId] = ""
        if chatTitles[chatId] == nil && chatRow(chatId) == nil {
            chatTitles[chatId] = question.split(separator: "\n").first.map(String.init) ?? question
        }
        startTurn(chatId, question: question)
    }

    /// Ask a stopped or failed turn's question again. An unacknowledged send reuses its send id,
    /// so the daemon runs it at most once.
    func retry(_ chatId: String, turn localId: String) {
        guard canSend(in: chatId), let turn = chatTurns[chatId]?.first(where: { $0.id == localId }) else { return }
        if case .unsent = turn.phase, let sendId = turn.sendId {
            updateTurn(chatId, localId) { $0.phase = .sending }
            Task { await post(chatId, localId: localId, question: turn.question, sendId: sendId) }
        } else {
            startTurn(chatId, question: turn.question)
        }
    }

    private func startTurn(_ chatId: String, question: String) {
        let sendId = UUID().uuidString.lowercased()
        chatTurns[chatId, default: []].append(ChatTurn(id: sendId, sendId: sendId, question: question, phase: .sending, startedAt: Date()))
        rebuildChats()
        Task { await post(chatId, localId: sendId, question: question, sendId: sendId) }
    }

    private func post(_ chatId: String, localId: String, question: String, sendId: String) async {
        struct SendResponse: Decodable {
            let turnId: String?
            let error: String?
        }
        guard let discovery = discover(),
              let body = try? JSONSerialization.data(withJSONObject: ["prompt": question, "sendId": sendId]) else {
            updateTurn(chatId, localId) { $0.phase = .unsent() }
            return
        }
        do {
            let (status, data) = try await exchange("/chats/\(chatId)/turns", body, discovery)
            let response = try? decode(SendResponse.self, from: data)
            guard status == 202 || status == 200, let turnId = response?.turnId else {
                let message = status == 409 && response?.turnId != nil
                    ? "Another turn is already running"
                    : response?.error ?? "Owner Operator returned HTTP \(status)"
                updateTurn(chatId, localId) { $0.phase = .unsent(error: message) }
                return
            }
            updateTurn(chatId, localId) {
                $0.turnId = turnId
                $0.phase = .running
            }
            if stopRequested.remove(localId) != nil { stop(chatId) }
            follow(chat: chatId, turn: localId, turnId: turnId)
        } catch {
            updateTurn(chatId, localId) { $0.phase = .unsent() }
        }
    }

    /// Stop the chat's running turn. A turn still waiting for its acknowledgement stops once it has one.
    func stop(_ chatId: String) {
        guard let turn = chatTurns[chatId]?.first(where: \.isRunning) else { return }
        guard let turnId = turn.turnId else {
            stopRequested.insert(turn.id)
            return
        }
        Task {
            guard let discovery = discover() else { return }
            _ = try? await exchange("/chats/\(chatId)/turns/\(turnId)/stop", Data("{}".utf8), discovery)
        }
    }

    /// Stream a turn's events into it until its end, reattaching after the last event received
    /// whenever the stream drops, so no text repeats.
    private func follow(chat chatId: String, turn localId: String, turnId: String) {
        followers[localId]?.cancel()
        followers[localId] = Task { [weak self] in
            let clock = ContinuousClock()
            var nextPublish = clock.now
            var pendingText: [ChatTurnEvent] = []
            var publish: Task<Void, Never>?
            defer { publish?.cancel() }
            var after = 0
            while !Task.isCancelled {
                guard let self else { return }
                if let discovery = self.discover() {
                    do {
                        for try await (seq, event) in self.turnEvents("/chats/\(chatId)/turns/\(turnId)/events", after, discovery) {
                            guard !Task.isCancelled else { return }
                            after = seq
                            switch event {
                            case .text:
                                pendingText.append(event)
                                guard publish == nil else { continue }
                                publish = Task {
                                    try? await clock.sleep(until: nextPublish, tolerance: .zero)
                                    guard !Task.isCancelled else { return }
                                    nextPublish = clock.now.advanced(by: .milliseconds(16))
                                    self.updateTurn(chatId, localId) { turn in
                                        for text in pendingText { turn.apply(text) }
                                    }
                                    pendingText.removeAll(keepingCapacity: true)
                                    publish = nil
                                }
                            case .end:
                                // The end already contains the full reply, including any queued deltas.
                                publish?.cancel()
                                self.updateTurn(chatId, localId) { $0.apply(event) }
                                self.followers[localId] = nil
                                await self.refresh()
                                return
                            }
                        }
                    } catch ChatStreamError.noSuchTurn {
                        guard !Task.isCancelled else { return }
                        self.updateTurn(chatId, localId) { $0.apply(.end(.interrupted, text: "", error: nil)) }
                        self.followers[localId] = nil
                        return
                    } catch {
                        // The daemon dropped: the turn keeps running there. Show offline now, not at the next poll.
                        await self.refresh()
                    }
                }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    private func updateTurn(_ chatId: String, _ localId: String, _ change: (inout ChatTurn) -> Void) {
        guard let index = chatTurns[chatId]?.firstIndex(where: { $0.id == localId }) else { return }
        change(&chatTurns[chatId]![index])
        rebuildChats()
    }

    /// Keep the latest visible reply even if the view closes before history catches up.
    func markChatSeen(_ id: String, through: String) {
        guard through > (seenThrough[id] ?? "") else { return }
        pendingSeen[id] = max(pendingSeen[id] ?? through, through)
        flushSeen(id)
    }

    private func flushSeen(_ id: String) {
        // The Gateway caps the watermark at its indexed reply. Wait until it can record this one.
        guard online, !setupRequired, !seenInFlight.contains(id), let through = pendingSeen[id],
              let row = chatRow(id), let indexedReply = row.lastReplyAt, indexedReply >= through else { return }
        guard row.unread else {
            pendingSeen.removeValue(forKey: id)
            return
        }
        guard let discovery = discover(),
              let body = try? JSONSerialization.data(withJSONObject: ["through": through]) else { return }
        seenInFlight.insert(id)
        Task {
            let written = (try? await postData("/chats/\(id)/seen", body, discovery)) != nil
            seenInFlight.remove(id)
            // A failed write stays pending for the next history refresh.
            guard written else { return }
            seenThrough[id] = through
            if pendingSeen[id] == through { pendingSeen.removeValue(forKey: id) }
            rebuildChats()
            flushSeen(id)
        }
    }

    /// The daemon's rows win; seen marks in flight and unindexed chats layer on top.
    private func rebuildChats() {
        var rows = serverChats
        for index in rows.indices {
            if let reply = rows[index].lastReplyAt, let seen = seenThrough[rows[index].id], reply <= seen {
                rows[index].unread = false
            }
        }
        for (id, turns) in chatTurns where !turns.isEmpty && !rows.contains(where: { $0.id == id }) {
            let last = turns.last!
            let started = turns.first?.startedAt.map(isoString)
            rows.append(ChatRow(id: id, title: chatTitles[id] ?? RunQuestion(turns[0].question).text,
                                preview: last.reply.isEmpty ? nil : last.reply, createdAt: started,
                                lastMessageAt: last.startedAt.map(isoString) ?? started,
                                lastTurnState: { if case .ended(let end, _) = last.phase { return end } else { return nil } }()))
        }
        if chatRows != rows { chatRows = rows }
    }

    // MARK: - Schedules

    /// Every schedule with its latest runs, the one that ran last first.
    @Published private(set) var schedules: [ScheduleRow] = []
    /// False until the daemon has listed its schedules, so an empty list is not read as having none.
    @Published private(set) var schedulesLoaded = false
    /// Runs opened in full, by run id.
    @Published private(set) var runDetails: [String: ScheduleRunDetail] = [:]

    /// The open run and its schedule as last listed, which keep it open after newer runs push it off the list.
    private var openRun: (id: String, schedule: ScheduleRow)?
    private var serverSchedules: [ScheduleRow] = []
    /// By schedule: the run whose output showed and the instant that covers, until the daemon records it.
    private var pendingRunSeen: [String: (runId: String, through: String)] = [:]

    private var runSeenInFlight: Set<String> = []

    /// Schedules with a result the owner has not opened.
    var waitingSchedules: Int { schedules.count(where: \.waiting) }

    func scheduleRun(_ id: String) -> (schedule: ScheduleRow, run: ScheduleRunRow)? {
        for schedule in schedules + (openRun.map { [$0.schedule] } ?? []) {
            if let run = schedule.runs.first(where: { $0.id == id }) { return (schedule, run) }
        }
        return nil
    }

    /// The run the owner has open, until going back to the list; nil once they have.
    func setOpenRun(_ id: String?) {
        openRun = id.flatMap { id in scheduleRun(id).map { (id, $0.schedule) } }
    }

    /// Load a finished run's output.
    func loadRun(_ id: String) async -> Bool {
        if runDetails[id] != nil { return true }
        guard let discovery = discover(),
              let detail = try? decode(ScheduleRunDetail.self, from: await fetchData("/schedule-runs/\(id)", discovery)) else { return false }
        runDetails[id] = detail
        return true
    }

    /// A finished run's output showed, which covers it and every run before it.
    func markRunSeen(_ id: String) {
        guard let (schedule, run) = scheduleRun(id), schedule.waiting, let through = run.finishedAt,
              through > pendingRunSeen[schedule.id]?.through ?? "" else { return }
        pendingRunSeen[schedule.id] = (id, through)
        rebuildSchedules()
        postRunSeen(id, schedule: schedule.id)
    }

    /// A failed write stays pending for the next refresh, as does a mark that moved to a later run
    /// during the write.
    private func postRunSeen(_ id: String, schedule: String) {
        guard runSeenInFlight.insert(id).inserted else { return }
        Task {
            defer { runSeenInFlight.remove(id) }
            guard let discovery = discover(),
                  (try? await postData("/schedule-runs/\(id)/seen", Data("{}".utf8), discovery)) != nil else { return }
            await refetch()
            if pendingRunSeen[schedule]?.runId == id { pendingRunSeen.removeValue(forKey: schedule) }
            rebuildSchedules()
        }
    }

    private func rebuildSchedules() {
        let rows = serverSchedules.map(withPendingSeen)
        if let (id, schedule) = openRun {
            openRun?.schedule = rows.first { $0.runs.contains { $0.id == id } } ?? withPendingSeen(schedule)
        }
        if schedules != rows { schedules = rows }
    }

    private func withPendingSeen(_ schedule: ScheduleRow) -> ScheduleRow {
        guard let seen = pendingRunSeen[schedule.id] else { return schedule }
        var schedule = schedule
        for run in schedule.runs.indices where (schedule.runs[run].finishedAt ?? "~") <= seen.through {
            schedule.runs[run].unread = false
        }
        return schedule
    }

    /// Ask the run's draft as the first question of a new chat; nil when it cannot be sent.
    func askAboutRun(_ id: String) -> String? {
        let draft = Self.runDraft(id)
        let question = (drafts[draft] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard online, !setupRequired, !question.isEmpty, let (schedule, _) = scheduleRun(id) else { return nil }
        let chat = UUID().uuidString.lowercased()
        drafts[draft] = ""
        startTurn(chat, question: RunQuestion.prompt(question, schedule: schedule.name, runId: id))
        return chat
    }

    /// Where a run's unsent question is kept in `drafts`.
    nonisolated static func runDraft(_ id: String) -> String { "run:\(id)" }

    /// Agent-run events also invalidate the session projection's parent state.
    func receive(_ event: WidgetGatewayEvent) async {
        switch event.kind {
        case .stateChanged, .agentRunChanged, .scheduleChanged, .scheduleRunChanged:
            await refresh()
        }
    }

    func open(_ row: SessionStateRow) {
        let workspace = NSWorkspace.shared
        if let link = row.link {
            workspace.open(link)
        } else if let id = row.fallbackBundleID, let url = workspace.urlForApplication(withBundleIdentifier: id) {
            workspace.openApplication(at: url, configuration: .init())
        }
    }

    func markDone(_ id: String) {
        hideThenWrite(id, "/done", ["ids": [id]])
    }

    /// Snooze until `wake`, or until the next message when nil.
    func snooze(_ id: String, until wake: Date?) {
        let snooze: [String: Any] = wake.map { ["kind": "until", "until": isoString($0)] } ?? ["kind": "next-message"]
        hideThenWrite(id, "/snooze", ["id": id, "snooze": snooze])
    }

    func wake(_ id: String) {
        hideThenWrite(id, "/snooze", ["id": id, "snooze": NSNull()])
    }

    /// Done, snooze, and wake share one mechanism: hide the row and its subtree while the request
    /// runs, then refetch and let the daemon place it — gone, snoozed, woken, or where it was if
    /// the write failed. Nothing is moved or matched on the client.
    func write(_ id: String, _ path: String, _ body: [String: Any]) async {
        hide(id)
        await send(id, path, body)
    }

    /// The hide happens synchronously so a caller's animation covers it.
    private func hideThenWrite(_ id: String, _ path: String, _ body: [String: Any]) {
        hide(id)
        Task { await send(id, path, body) }
    }

    private func hide(_ id: String) {
        pendingWrites[id, default: 0] += 1
        rebuild()
    }

    private func send(_ id: String, _ path: String, _ body: [String: Any]) async {
        if let discovery = discover(), let data = try? JSONSerialization.data(withJSONObject: body) {
            try? await postData(path, data, discovery)
        }
        await refetch()
        pendingWrites[id, default: 1] -= 1
        if pendingWrites[id] == 0 { pendingWrites.removeValue(forKey: id) }
        rebuild()
    }

    /// Rename a thread: show the new title immediately (optimistic), then tell the daemon. An
    /// empty title clears the rename — the AI resumes titling. A failed POST reverts the preview.
    func rename(_ id: String, to title: String) {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        pendingRenames[id] = trimmed
        rebuild()
        Task { await postRename(id, to: trimmed) }
    }

    private func postRename(_ id: String, to title: String) async {
        guard let discovery = discover(),
              let body = try? JSONSerialization.data(withJSONObject: ["id": id, "title": title]) else {
            if pendingRenames[id] == title { pendingRenames.removeValue(forKey: id) }
            rebuild()
            return
        }
        do {
            try await postData("/rename", body, discovery)
            await refresh()
        } catch {
            if pendingRenames[id] == title { pendingRenames.removeValue(forKey: id) }
            rebuild()
        }
    }

    /// Re-render the snapshot from the last daemon payload, hiding rows with a write in flight.
    private func rebuild() {
        // A pending rename the daemon now reports back (or a cleared one it reports gone) is
        // confirmed → dropped, so the gateway title takes over seamlessly.
        for r in lastRows {
            let confirmed = pendingRenames[r.id] == (r.ownerTitle ?? "")
            let cleared = pendingRenames[r.id] == "" && (r.ownerTitle ?? "").isEmpty
            if confirmed || cleared { pendingRenames.removeValue(forKey: r.id) }
        }
        snapshot = buildSnapshot(rows: lastRows, hidden: Set(pendingWrites.keys), renames: pendingRenames)
    }

    /// A short-lived GET against the loopback daemon.
    nonisolated static func get<T: Decodable>(_ type: T.Type, _ path: String, discovery: Discovery) async throws -> T {
        return try JSONDecoder().decode(type, from: await data(path, discovery: discovery))
    }

    nonisolated static func data(_ path: String, discovery: Discovery) async throws -> Data {
        let url = URL(string: "http://127.0.0.1:\(discovery.port)\(path)")!
        var req = URLRequest(url: url)
        req.timeoutInterval = 4
        req.setValue("Bearer \(discovery.authToken)", forHTTPHeaderField: "Authorization")
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return data
    }

    /// A short-lived POST of a JSON body against the loopback daemon.
    nonisolated static func post(_ path: String, body: Data, discovery: Discovery) async throws {
        let url = URL(string: "http://127.0.0.1:\(discovery.port)\(path)")!
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 4
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(discovery.authToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = body
        let (_, resp) = try await URLSession.shared.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
    }

    /// A short-lived POST that returns the status and body for the caller to read.
    nonisolated static func exchange(_ path: String, body: Data, discovery: Discovery) async throws -> (status: Int, body: Data) {
        let url = URL(string: "http://127.0.0.1:\(discovery.port)\(path)")!
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 10
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(discovery.authToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = body
        let (data, resp) = try await URLSession.shared.data(for: req)
        return ((resp as? HTTPURLResponse)?.statusCode ?? 0, data)
    }

    /// A turn's SSE stream from `after`. Ends when the daemon closes it; throws when it drops.
    nonisolated static func turnEvents(_ path: String, after: Int, discovery: Discovery) -> AsyncThrowingStream<(seq: Int, event: ChatTurnEvent), Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                let cfg = URLSessionConfiguration.ephemeral
                // A turn can think or run tools for minutes between deltas.
                cfg.timeoutIntervalForRequest = 3600
                let session = URLSession(configuration: cfg)
                var req = URLRequest(url: URL(string: "http://127.0.0.1:\(discovery.port)\(path)")!)
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                req.setValue("Bearer \(discovery.authToken)", forHTTPHeaderField: "Authorization")
                req.setValue(String(after), forHTTPHeaderField: "Last-Event-ID")
                do {
                    let (bytes, resp) = try await session.bytes(for: req)
                    let status = (resp as? HTTPURLResponse)?.statusCode
                    if status == 404 { throw ChatStreamError.noSuchTurn }
                    guard status == 200 else { throw URLError(.badServerResponse) }
                    var seq = after
                    for try await line in bytes.lines {
                        if line.hasPrefix("id:") {
                            seq = Int(line.dropFirst(3).trimmingCharacters(in: .whitespaces)) ?? seq
                        } else if line.hasPrefix("data:"),
                                  let data = line.dropFirst(5).trimmingCharacters(in: .whitespaces).data(using: .utf8),
                                  let event = try? JSONDecoder().decode(ChatTurnEvent.self, from: data) {
                            continuation.yield((seq, event))
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Subscribe to /events; known widget invalidations trigger a refetch, while unknown or
    /// malformed kinds are ignored. Reconnects on drop; the long timeout keeps an idle stream open.
    private func startSSE() {
        sseTask = Task.detached { [weak self] in
            let cfg = URLSessionConfiguration.ephemeral
            cfg.timeoutIntervalForRequest = 3600
            let session = URLSession(configuration: cfg)
            while !Task.isCancelled {
                guard let self else { return }
                guard let discovery = DaemonClient.discoverGateway() else {
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    continue
                }
                let url = URL(string: "http://127.0.0.1:\(discovery.port)/events")!
                var req = URLRequest(url: url)
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                req.setValue("Bearer \(discovery.authToken)", forHTTPHeaderField: "Authorization")
                do {
                    let (bytes, resp) = try await session.bytes(for: req)
                    guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                    await self.refresh()
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        guard line.hasPrefix("data:"),
                              let data = line.dropFirst(5).trimmingCharacters(in: .whitespaces).data(using: .utf8),
                              let event = try? JSONDecoder().decode(WidgetGatewayEvent.self, from: data)
                        else { continue }
                        await self.receive(event)
                    }
                } catch {
                    // stream dropped or daemon down — reconnect after a beat
                }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }
}

enum ChatStreamError: Error {
    /// The daemon has no such turn for the chat.
    case noSuchTurn
}
