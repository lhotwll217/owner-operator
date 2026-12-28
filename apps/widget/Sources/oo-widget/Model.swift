// Mirrors the gateway's /session-state rows. The widget is only a renderer; the gateway owns
// state, title precedence, triage enrichment, sections, and display order.

import Foundation

enum WidgetGatewayEventKind: String, Decodable {
    case stateChanged = "state.changed"
    case agentRunChanged = "agent-run.changed"
}

struct WidgetGatewayEvent: Decodable {
    let kind: WidgetGatewayEventKind
}

/// Lifecycle state — matches core/status.ts ThreadState. Lenient decode happens in SessionStateRow.
enum ThreadState: String, Decodable {
    case needsYou = "needs-you"
    case working
    case idle
    case done
}

/// The panel's sections, in display order — matches core/session-state.ts SESSION_SECTIONS.
enum SessionSection: String, CaseIterable, Identifiable {
    case needsYou = "needs-you"
    case working
    case idle
    case snoozed

    var id: String { rawValue }

    var title: String {
        switch self {
        case .needsYou: return "Needs you"
        case .working: return "Working"
        case .idle: return "Idle"
        case .snoozed: return "Snoozed"
        }
    }
}

/// The owner's snooze while it holds.
enum Snooze: Equatable {
    case until(Date)
    case nextMessage

    struct Wire: Decodable { let kind: String; let until: String? }

    /// `{kind:"until",until}` or `{kind:"next-message"}`; anything else is no snooze.
    init?(wire: Wire) {
        switch wire.kind {
        case "next-message": self = .nextMessage
        case "until":
            guard let until = wire.until.flatMap(parseISODate) else { return nil }
            self = .until(until)
        default: return nil
        }
    }
}

/// Parse an ISO-8601 timestamp, with or without fractional seconds.
func parseISODate(_ s: String) -> Date? {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: s) { return d }
    f.formatOptions = [.withInternetDateTime]
    return f.date(from: s)
}

func isoString(_ date: Date) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: date)
}

/// One gateway-owned session-state row. Decodes leniently so an unexpected field never drops
/// the whole widget payload.
struct SessionStateRow: Decodable, Identifiable {
    let id: String
    let source: String
    let repo: String
    let project: String?
    let app: String
    let topic: String
    let generatedTopic: String?
    let ownerTitle: String?
    let statusSummary: String?
    let state: ThreadState
    let lastActive: String
    let lastActiveAt: String
    let createdAt: String
    let lastMessageAt: String
    let stateSince: String
    let diffAdded: Int?
    let diffDeleted: Int?
    let parentThreadId: String?
    /// Outside caller that started this session's run, such as `grok-bot`.
    let origin: String?
    /// Built from an origin run's ledger entry before its transcript is indexed: no thread to act on.
    let awaitingTranscript: Bool
    let section: SessionSection
    let depth: Int
    let snooze: Snooze?
    let link: URL?

    var fallbackBundleID: String? {
        link == nil && app == "Antigravity" ? "com.google.antigravity" : nil
    }

    /// Optimistic owner rename not yet confirmed by the daemon ("" = a pending clear).
    var pendingTitle: String? = nil

    enum CodingKeys: String, CodingKey {
        case id, source, repo, project, app, topic, generatedTopic, ownerTitle, statusSummary
        case state, lastActive, lastActiveAt, createdAt, lastMessageAt, stateSince
        case diffAdded, diffDeleted, parentThreadId, origin, awaitingTranscript, section, depth, snooze, link
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        source = (try? c.decode(String.self, forKey: .source)) ?? "?"
        repo = (try? c.decode(String.self, forKey: .repo)) ?? "?"
        project = try? c.decode(String.self, forKey: .project)
        app = (try? c.decode(String.self, forKey: .app)) ?? "?"
        topic = (try? c.decode(String.self, forKey: .topic)) ?? "(untitled)"
        generatedTopic = try? c.decode(String.self, forKey: .generatedTopic)
        ownerTitle = try? c.decode(String.self, forKey: .ownerTitle)
        statusSummary = try? c.decode(String.self, forKey: .statusSummary)
        let raw = (try? c.decode(String.self, forKey: .state)) ?? "idle"
        state = ThreadState(rawValue: raw) ?? .idle
        lastActive = (try? c.decode(String.self, forKey: .lastActive)) ?? ""
        lastActiveAt = (try? c.decode(String.self, forKey: .lastActiveAt)) ?? ""
        createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        lastMessageAt = (try? c.decode(String.self, forKey: .lastMessageAt)) ?? ""
        stateSince = (try? c.decode(String.self, forKey: .stateSince)) ?? ""
        diffAdded = try? c.decode(Int.self, forKey: .diffAdded)
        diffDeleted = try? c.decode(Int.self, forKey: .diffDeleted)
        parentThreadId = try? c.decode(String.self, forKey: .parentThreadId)
        origin = try? c.decode(String.self, forKey: .origin)
        awaitingTranscript = (try? c.decode(Bool.self, forKey: .awaitingTranscript)) ?? false
        section = SessionSection(rawValue: (try? c.decode(String.self, forKey: .section)) ?? "") ?? .idle
        depth = max(0, (try? c.decode(Int.self, forKey: .depth)) ?? 0)
        snooze = (try? c.decode(Snooze.Wire.self, forKey: .snooze)).flatMap(Snooze.init(wire:))
        link = (try? c.decode(String.self, forKey: .link)).flatMap { URL(string: $0) }.flatMap { $0.scheme == nil ? nil : $0 }
    }

    /// A pending rename previews immediately; a pending clear falls through to the generated title.
    var title: String {
        if let pending = pendingTitle {
            return pending.isEmpty ? (generatedTopic ?? topic) : pending
        }
        return topic
    }

    /// The status summary a widget surface shows. Every visible row carries one, including a
    /// working row: that is where the owner reads what is happening right now.
    var displayStatusSummary: String? {
        guard let statusSummary, !statusSummary.isEmpty else { return nil }
        return statusSummary
    }

    /// A delegated child's status summary stays folded until the owner opens it, so a parent's
    /// children read as a list of runs rather than a wall of nested prose.
    var statusSummaryStartsCollapsed: Bool { depth > 0 }

    /// The title is owner-pinned (generated titles keep landing underneath but don't show).
    var isRenamed: Bool {
        if let pending = pendingTitle { return !pending.isEmpty }
        return !(ownerTitle ?? "").isEmpty
    }
}

/// One section's rows in daemon order, children following their parent.
struct SectionRows: Identifiable {
    let kind: SessionSection
    let rows: [SessionStateRow]
    var id: SessionSection { kind }
    /// Root rows only: a delegated child is part of its parent's line of work.
    var count: Int { rows.filter { $0.depth == 0 }.count }
}

/// What the panel renders: the daemon's rows split on `section`, every section present in order.
struct WidgetSnapshot {
    var sections: [SectionRows] = SessionSection.allCases.map { SectionRows(kind: $0, rows: []) }

    func section(_ kind: SessionSection) -> SectionRows { sections.first { $0.kind == kind }! }
    func count(_ kind: SessionSection) -> Int { section(kind).count }
    var rows: [SessionStateRow] { sections.flatMap(\.rows) }
}

/// The only arrangement left in Swift: hide rows with an owner write in flight (with their
/// subtree, the deeper rows that follow them), preview renames, and split on `section`.
func buildSnapshot(rows input: [SessionStateRow], hidden: Set<String> = [], renames: [String: String] = [:]) -> WidgetSnapshot {
    var visible: [SessionStateRow] = []
    var hiddenDepth: Int? = nil
    for row in input {
        if let depth = hiddenDepth, row.depth > depth { continue }
        hiddenDepth = nil
        if hidden.contains(row.id) { hiddenDepth = row.depth; continue }
        var r = row
        r.pendingTitle = renames[row.id]
        visible.append(r)
    }
    return WidgetSnapshot(sections: SessionSection.allCases.map { kind in
        SectionRows(kind: kind, rows: visible.filter { $0.section == kind })
    })
}

/// "10 minutes ago" -> "10m", "just now" -> "now".
func shortAge(_ s: String) -> String {
    if s.lowercased().contains("just now") { return "now" }
    let parts = s.split(separator: " ")
    if let n = parts.first, let unit = parts.dropFirst().first?.first { return "\(n)\(unit)" }
    return s
}

/// The snooze menu's choices. Each resolves to an absolute instant in the owner's calendar, so
/// the daemon only ever stores an instant (or "until the next message").
enum SnoozePreset: CaseIterable, Identifiable {
    case twoHours, thisEvening, tomorrowMorning, nextMessage

    var id: Self { self }

    var label: String {
        switch self {
        case .twoHours: return "For 2 hours"
        case .thisEvening: return "This evening"
        case .tomorrowMorning: return "Tomorrow"
        case .nextMessage: return "Until next message"
        }
    }

    /// The presets on offer at `now`: "this evening" leaves the menu at 18:00.
    static func available(at now: Date = Date(), calendar: Calendar = .current) -> [SnoozePreset] {
        allCases.filter { $0 != .thisEvening || calendar.component(.hour, from: now) < 18 }
    }

    /// The wake instant, or nil for until-the-next-message.
    func wake(from now: Date = Date(), calendar: Calendar = .current) -> Date? {
        switch self {
        case .twoHours:
            return now.addingTimeInterval(2 * 60 * 60)
        case .thisEvening:
            return calendar.date(bySettingHour: 18, minute: 0, second: 0, of: now)
        case .tomorrowMorning:
            guard let tomorrow = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now)) else { return nil }
            return calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow)
        case .nextMessage:
            return nil
        }
    }
}

/// When a snoozed row comes back, as the right column shows it: "18:00", "Tomorrow 9:00", "Fri 9:00".
func snoozeLabel(_ snooze: Snooze, now: Date = Date(), calendar: Calendar = .current) -> String {
    guard case .until(let date) = snooze else { return "next message" }
    let time = "\(calendar.component(.hour, from: date)):" + String(format: "%02d", calendar.component(.minute, from: date))
    if calendar.isDate(date, inSameDayAs: now) { return time }
    if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(date, inSameDayAs: tomorrow) {
        return "Tomorrow \(time)"
    }
    let weekday = calendar.shortWeekdaySymbols[calendar.component(.weekday, from: date) - 1]
    return "\(weekday) \(time)"
}

// MARK: - Widget chats

/// How a daemon-run chat turn ended — matches the Gateway's ChatTurnEnd.
enum TurnEnd: String, Decodable {
    case completed, stopped, error, interrupted
}

/// One widget chat in the Drawer's history, as `GET /chats` returns it. Decodes leniently, as the
/// session rows do.
struct ChatRow: Decodable, Identifiable, Equatable {
    let id: String
    var title: String
    /// The latest reply's text; nil before the first reply.
    var preview: String?
    var needsYou: Bool
    var done: Bool
    /// A reply landed after the latest one the owner viewed in the widget.
    var unread: Bool
    var createdAt: String?
    var lastMessageAt: String?
    /// What a seen mark sends as `through` once the owner has viewed this reply.
    var lastReplyAt: String?
    /// How the latest turn ended; a stopped or failed follow-up leaves `preview` on an older reply.
    var lastTurnState: TurnEnd?

    enum CodingKeys: String, CodingKey {
        case id, title, preview, attention, done, unread, createdAt, lastMessageAt, lastReplyAt, lastTurnState
    }

    init(id: String, title: String, preview: String? = nil, needsYou: Bool = false, done: Bool = false, unread: Bool = false,
         createdAt: String? = nil, lastMessageAt: String? = nil, lastReplyAt: String? = nil, lastTurnState: TurnEnd? = nil) {
        self.id = id
        self.title = title
        self.preview = preview
        self.needsYou = needsYou
        self.done = done
        self.unread = unread
        self.createdAt = createdAt
        self.lastMessageAt = lastMessageAt
        self.lastReplyAt = lastReplyAt
        self.lastTurnState = lastTurnState
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        preview = try? c.decode(String.self, forKey: .preview)
        needsYou = (try? c.decode(String.self, forKey: .attention)) == "needs-you"
        done = (try? c.decode(Bool.self, forKey: .done)) ?? false
        unread = (try? c.decode(Bool.self, forKey: .unread)) ?? false
        createdAt = try? c.decode(String.self, forKey: .createdAt)
        lastMessageAt = try? c.decode(String.self, forKey: .lastMessageAt)
        lastReplyAt = try? c.decode(String.self, forKey: .lastReplyAt)
        lastTurnState = (try? c.decode(String.self, forKey: .lastTurnState)).flatMap(TurnEnd.init(rawValue:))
    }
}

/// One event of `GET /chats/:id/turns/:turn/events`.
enum ChatTurnEvent: Decodable, Equatable {
    /// A reply delta, numbered by the assistant message it belongs to.
    case text(message: Int, delta: String)
    /// The turn's outcome; its text is the full final reply and replaces what streamed.
    case end(TurnEnd, text: String, error: String?, replyAt: String? = nil)

    enum CodingKeys: String, CodingKey { case type, message, delta, state, text, error, replyAt }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .type) {
        case "text":
            self = .text(message: (try? c.decode(Int.self, forKey: .message)) ?? 0, delta: try c.decode(String.self, forKey: .delta))
        case "end":
            let state = TurnEnd(rawValue: (try? c.decode(String.self, forKey: .state)) ?? "") ?? .error
            self = .end(state, text: (try? c.decode(String.self, forKey: .text)) ?? "", error: try? c.decode(String.self, forKey: .error),
                        replyAt: try? c.decode(String.self, forKey: .replyAt))
        default:
            throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown chat turn event")
        }
    }
}

/// Where a turn is in its life. The daemon owns it from the acknowledgement on, so a dropped
/// connection leaves it running.
enum TurnPhase: Equatable {
    /// Posted, not yet acknowledged.
    case sending
    /// The POST did not return a turn acknowledgement. Retry keeps its send id.
    case unsent(error: String? = nil)
    case running
    case ended(TurnEnd, error: String?)
}

/// One question and its reply. `id` is local and stable: the send id for the widget's own sends,
/// otherwise the turn id or the turn's position.
struct ChatTurn: Identifiable, Equatable {
    let id: String
    var turnId: String?
    var sendId: String?
    let question: String
    var phase: TurnPhase
    /// Reply text by assistant message while the turn streams.
    var streamed: [Int: String] = [:]
    /// The final reply, once the turn ends.
    var answer = ""
    var replyAt: String?
    /// When this widget saw the turn start; nil for a turn it found already running.
    var startedAt: Date?

    var isRunning: Bool { phase == .sending || phase == .running }

    var reply: String {
        if case .ended = phase { return answer }
        return streamed.keys.sorted().compactMap { streamed[$0] }.joined(separator: "\n\n")
    }

    mutating func apply(_ event: ChatTurnEvent) {
        switch event {
        case .text(let message, let delta):
            guard isRunning else { return }
            phase = .running
            streamed[message, default: ""] += delta
        case .end(let state, let text, let error, let replyAt):
            phase = .ended(state, error: error)
            answer = text
            self.replyAt = replyAt
            streamed = [:]
        }
    }
}

/// `GET /chats/:id`: a chat's turns on its active branch, and the running turn to reattach to.
struct ChatTranscript: Decodable {
    struct Turn: Decodable {
        let turnId: String?
        let sendId: String?
        let replyAt: String?
        let question: String
        let answer: String
        let state: String
        let error: String?
    }

    let chatId: String
    let activeTurnId: String?
    let turns: [Turn]

    func merging(_ local: [ChatTurn]) -> [ChatTurn] {
        let saved = turns.enumerated().map { index, turn in
            let phase: TurnPhase = turn.state == "running"
                ? .running
                : .ended(TurnEnd(rawValue: turn.state) ?? .error, error: turn.error)
            let previous = local.first {
                (turn.sendId != nil && $0.sendId == turn.sendId) || (turn.turnId != nil && $0.turnId == turn.turnId)
            }
            return ChatTurn(id: previous?.id ?? turn.turnId ?? "\(chatId)#\(index)", turnId: turn.turnId,
                            sendId: turn.sendId ?? previous?.sendId, question: turn.question,
                            phase: phase, answer: phase == .running ? "" : turn.answer, replyAt: turn.replyAt,
                            startedAt: previous?.startedAt)
        }
        let savedIds = Set(saved.map(\.id))
        return saved + local.filter { turn in
            guard case .unsent = turn.phase else { return false }
            return !savedIds.contains(turn.id)
        }
    }
}

/// A chat as the Drawer lists it: the status mark it wears, in priority order.
enum ChatStatus: Equatable {
    case working, needsYou, done, idle
}

func chatStatus(_ row: ChatRow, running: Bool) -> ChatStatus {
    if running { return .working }
    if row.done { return .done }
    if row.needsYou { return .needsYou }
    return .idle
}

/// The line under a chat's title in the Drawer.
func chatPreview(_ row: ChatRow, running: Bool) -> String {
    if running { return "Working…" }
    switch row.lastTurnState {
    case .stopped: return "Stopped. Open the chat to retry."
    case .error, .interrupted: return "No answer. Open the chat to retry."
    case .completed, nil: return (row.preview ?? "").replacingOccurrences(of: "`", with: "")
    }
}

/// A reply waiting on the owner marks the doors into the Drawer, never the session counts.
func chatWaiting(_ row: ChatRow, running: Bool) -> Bool {
    let status = chatStatus(row, running: running)
    return status == .needsYou || (status == .idle && row.unread)
}

enum ChatGroupKind: String, CaseIterable, Identifiable {
    case needsYou, working, today, earlier

    var id: String { rawValue }

    var title: String {
        switch self {
        case .needsYou: return "Needs you"
        case .working: return "Working"
        case .today: return "Today"
        case .earlier: return "Earlier"
        }
    }
}

struct ChatGroup: Identifiable, Equatable {
    let kind: ChatGroupKind
    let rows: [ChatRow]
    var id: ChatGroupKind { kind }
}

/// The Drawer's groups: Needs you, then Working by creation so it never shuffles, then the rest
/// by latest message, Done included. A query keeps rows whose title or preview contains it.
func groupChats(_ rows: [ChatRow], running: Set<String>, query: String = "", now: Date = Date(), calendar: Calendar = .current) -> [ChatGroup] {
    let q = query.trimmingCharacters(in: .whitespaces).lowercased()
    let matching = rows.filter { row in
        q.isEmpty || "\(row.title) \(chatPreview(row, running: running.contains(row.id)))".lowercased().contains(q)
    }
    let latest: (ChatRow, ChatRow) -> Bool = { ($0.lastMessageAt ?? "") > ($1.lastMessageAt ?? "") }
    func kind(_ row: ChatRow) -> ChatGroupKind {
        switch chatStatus(row, running: running.contains(row.id)) {
        case .needsYou: return .needsYou
        case .working: return .working
        case .done, .idle:
            let at = row.lastMessageAt.flatMap(parseISODate) ?? .distantPast
            return calendar.isDate(at, inSameDayAs: now) ? .today : .earlier
        }
    }
    return ChatGroupKind.allCases.compactMap { group in
        var members = matching.filter { kind($0) == group }
        members.sort(by: group == .working ? { ($0.createdAt ?? "") < ($1.createdAt ?? "") } : latest)
        return members.isEmpty ? nil : ChatGroup(kind: group, rows: members)
    }
}

/// "now", "23m", "5h", "1d" from an ISO instant.
func chatAge(_ iso: String?, now: Date = Date()) -> String {
    guard let at = iso.flatMap(parseISODate) else { return "" }
    let seconds = max(0, now.timeIntervalSince(at))
    if seconds < 60 { return "now" }
    if seconds < 3600 { return "\(Int(seconds / 60))m" }
    if seconds < 86400 { return "\(Int(seconds / 3600))h" }
    return "\(Int(seconds / 86400))d"
}

/// The Message Scroller's follow rule. The view follows streamed output only while the reader is
/// at the live edge; scrolling away or selecting releases it, and reaching the edge again, a
/// send, or jump to latest re-engages it.
struct ScrollFollow: Equatable {
    /// How close to the end still counts as the live edge, in points.
    static let tolerance: CGFloat = 24

    private(set) var following = true

    static func atLiveEdge(offset: CGFloat, viewport: CGFloat, content: CGFloat) -> Bool {
        content - (offset + viewport) <= tolerance
    }

    /// Only the reader's own scroll changes following when geometry updates.
    mutating func observe(atLiveEdge: Bool, readerScrolling: Bool) {
        if readerScrolling { following = atLiveEdge }
    }

    /// Selecting text, or any other reading gesture, holds the view still.
    mutating func release() { following = false }

    /// A send or jump to latest: back to the live edge, following.
    mutating func engage() { following = true }
}
