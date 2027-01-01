// Mirrors the gateway's /session-state rows. The widget is only a renderer; the gateway owns
// state, title precedence, triage enrichment, sections, and display order.

import Foundation

enum WidgetGatewayEventKind: String, Decodable {
    case stateChanged = "state.changed"
    case agentRunChanged = "agent-run.changed"
    case scheduleChanged = "schedule.changed"
    case scheduleRunChanged = "schedule-run.changed"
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

/// One widget chat on the Chats tab, as `GET /chats` returns it. Decodes leniently, as the
/// session rows do.
struct ChatRow: Decodable, Identifiable, Equatable {
    let id: String
    var title: String
    /// The latest reply's text; nil before the first reply.
    var preview: String?
    /// Marked done outside the widget, such as by an agent: its replies stop counting as waiting.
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
        case id, title, preview, done, unread, createdAt, lastMessageAt, lastReplyAt, lastTurnState
    }

    init(id: String, title: String, preview: String? = nil, done: Bool = false, unread: Bool = false,
         createdAt: String? = nil, lastMessageAt: String? = nil, lastReplyAt: String? = nil, lastTurnState: TurnEnd? = nil) {
        self.id = id
        self.title = title
        self.preview = preview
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
        title = RunQuestion.title((try? c.decode(String.self, forKey: .title)) ?? "")
        preview = try? c.decode(String.self, forKey: .preview)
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
    /// When the reply landed, or when the turn failed.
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

/// Model output as one line of a list: the Markdown marks that would read as noise removed.
func listPreview(_ text: String) -> String {
    var line = text.replacingOccurrences(of: "`", with: "").replacingOccurrences(of: "**", with: "")
    while line.hasPrefix("#") { line.removeFirst() }
    return line.trimmingCharacters(in: .whitespaces)
}

/// The line under a chat's title.
func chatPreview(_ row: ChatRow, running: Bool) -> String {
    if running { return "Replying…" }
    switch row.lastTurnState {
    case .stopped: return "Stopped. Open the chat to retry."
    case .error, .interrupted: return "No answer. Open the chat to retry."
    case .completed, nil: return listPreview(row.preview ?? "")
    }
}

/// A chat waits on the owner while its latest reply, or its failure to reply, is unread. Opening it
/// is what clears it.
func chatWaiting(_ row: ChatRow, running: Bool) -> Bool {
    !running && !row.done && row.unread
}

enum ChatGroupKind: String, CaseIterable, Identifiable {
    case today, earlier

    var id: String { rawValue }
    var title: String { self == .today ? "Today" : "Earlier" }
}

struct ChatGroup: Identifiable, Equatable {
    let kind: ChatGroupKind
    let rows: [ChatRow]
    var id: ChatGroupKind { kind }
}

/// The Chats tab's groups, newest message first. A chat with a reply on its way is today's, even
/// before the daemon has indexed the message that reopened it.
func groupChats(_ rows: [ChatRow], running: Set<String>, now: Date = Date(), calendar: Calendar = .current) -> [ChatGroup] {
    let newestFirst = rows.sorted { ($0.lastMessageAt ?? "") > ($1.lastMessageAt ?? "") }
    let byKind = Dictionary(grouping: newestFirst) { row -> ChatGroupKind in
        let at = row.lastMessageAt.flatMap(parseISODate) ?? .distantPast
        return running.contains(row.id) || calendar.isDate(at, inSameDayAs: now) ? .today : .earlier
    }
    return ChatGroupKind.allCases.compactMap { kind in byKind[kind].map { ChatGroup(kind: kind, rows: $0) } }
}

/// Whether a chat's title or preview contains the search text.
func chatMatches(_ row: ChatRow, query: String) -> Bool {
    let query = query.trimmingCharacters(in: .whitespaces)
    return query.isEmpty || "\(row.title) \(chatPreview(row, running: false))".localizedCaseInsensitiveContains(query)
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

/// A provider error can carry a URL and a stack; a line of the widget shows its first line, shortened.
func briefError(_ error: String) -> String {
    let line = error.split(separator: "\n").first.map(String.init) ?? error
    return line.count > 120 ? line.prefix(119).trimmingCharacters(in: .whitespaces) + "…" : line
}

/// "38s", "2m 5s" since a start.
func elapsed(_ since: Date, _ now: Date) -> String {
    let seconds = max(0, Int(now.timeIntervalSince(since)))
    return seconds < 60 ? "\(seconds)s" : "\(seconds / 60)m \(seconds % 60)s"
}

// MARK: - Schedules

/// What starts a schedule, matching core/scheduling.ts ScheduleTrigger.
enum ScheduleTrigger: Decodable, Equatable {
    case once
    case every(TimeInterval)
    case cron(String, timeZone: String)
    case needsYou
    case runFinished
    case unknown

    enum CodingKeys: String, CodingKey { case kind, everyMs, expression, timeZone }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "at": self = .once
        case "every": self = .every(try c.decode(Double.self, forKey: .everyMs) / 1000)
        case "cron": self = .cron(try c.decode(String.self, forKey: .expression), timeZone: try c.decode(String.self, forKey: .timeZone))
        case "needs-you": self = .needsYou
        case "run-finished": self = .runFinished
        default: self = .unknown
        }
    }
}

/// A schedule as `GET /schedules` returns it, with its latest runs from `GET /schedule-runs`, newest first.
struct ScheduleRow: Decodable, Identifiable, Equatable {
    struct Payload: Decodable, Equatable { let kind: String }

    let id: String
    let name: String
    let enabled: Bool
    let trigger: ScheduleTrigger
    let payload: Payload
    let nextRunAt: String?
    var runs: [ScheduleRunRow] = []

    enum CodingKeys: String, CodingKey { case id, name, enabled, trigger, payload, nextRunAt }

    /// A result the owner has not opened.
    var waiting: Bool { runs.contains(where: \.unread) }
    /// The run the row shows and opens: the newest result that waits, else the latest run. A later
    /// quiet run never stands in front of a failure the owner has not seen.
    var headline: ScheduleRunRow? { runs.first(where: \.unread) ?? runs.first }
    var isCommand: Bool { payload.kind == "command" }
}

enum ScheduleRunStatus: String, Decodable {
    case running, completed, failed, interrupted
}

/// One run as `GET /schedule-runs` lists it.
struct ScheduleRunRow: Decodable, Identifiable, Equatable {
    let id: String
    let scheduleId: String
    let status: ScheduleRunStatus
    let startedAt: String?
    let finishedAt: String?
    let error: String?
    let preview: String?
    var unread: Bool

    var failed: Bool { status == .failed || status == .interrupted }
}

/// One run in full, as `GET /schedule-runs/:id` returns it.
struct ScheduleRunDetail: Decodable, Equatable {
    let id: String
    let stdoutTail: String?
    let stderrTail: String?

    /// What the run printed, and its error output when it failed.
    func output(failed: Bool) -> String {
        [stdoutTail, failed ? stderrTail : nil]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: "\n\n")
    }
}

/// Attach runs to their schedules: the schedule that ran last comes first, then those yet to run
/// by when they will.
func arrangeSchedules(_ schedules: [ScheduleRow], runs: [ScheduleRunRow]) -> [ScheduleRow] {
    let bySchedule = Dictionary(grouping: runs, by: \.scheduleId)
    let rows = schedules.map { schedule in
        var row = schedule
        row.runs = bySchedule[schedule.id] ?? []
        return row
    }
    let ran = rows.filter { !$0.runs.isEmpty }.sorted { ($0.runs[0].startedAt ?? "") > ($1.runs[0].startedAt ?? "") }
    let waiting = rows.filter { $0.runs.isEmpty }.sorted { ($0.nextRunAt ?? "~") < ($1.nextRunAt ?? "~") }
    return ran + waiting
}

/// How a run failed, as a sentence: "Failed. Timed out after 300s".
func runFailure(_ run: ScheduleRunRow) -> String {
    let outcome = run.status == .interrupted ? "Cut off." : "Failed."
    guard let error = run.error.map(briefError), let first = error.first else { return outcome }
    return "\(outcome) \(first.uppercased())\(error.dropFirst())"
}

/// A run's outcome in one line.
func runLine(_ run: ScheduleRunRow, now: Date = Date()) -> String {
    switch run.status {
    case .running: return run.startedAt.flatMap(parseISODate).map { "Running for \(elapsed($0, now))" } ?? "Running"
    case .completed: return run.preview.map(listPreview) ?? "No output"
    case .failed, .interrupted: return runFailure(run)
    }
}

/// When a schedule runs, then its next run: "Every 2h, next in 40m", "Weekdays 8:45, next Mon".
func cadenceLabel(_ schedule: ScheduleRow, now: Date = Date(), calendar: Calendar = .current) -> String {
    let cadence: String
    switch schedule.trigger {
    case .once: cadence = "Once"
    case .every(let seconds): cadence = "Every \(durationLabel(seconds))"
    case .cron(let expression, let timeZone): cadence = cronLabel(expression, timeZone: timeZone, now: now, calendar: calendar)
    case .needsYou: cadence = "When a session needs you"
    case .runFinished: cadence = "When an agent run finishes"
    case .unknown: cadence = "Scheduled"
    }
    if let next = schedule.nextRunAt.flatMap(parseISODate) {
        return "\(cadence), \(nextRunLabel(next, now: now, calendar: calendar))"
    }
    // A one-time schedule turns itself off once it has run.
    let ranOnce = schedule.trigger == .once && !schedule.runs.isEmpty
    return schedule.enabled || ranOnce ? cadence : "\(cadence), off"
}

/// The largest unit that divides the interval: "30m", "4h", "2d".
private func durationLabel(_ seconds: TimeInterval) -> String {
    let whole = Int(seconds)
    for (unit, size) in [("d", 86400), ("h", 3600), ("m", 60)] where whole >= size && whole % size == 0 {
        return "\(whole / size)\(unit)"
    }
    return "\(whole)s"
}

private func nextRunLabel(_ next: Date, now: Date, calendar: Calendar) -> String {
    let minutes = max(1, Int((next.timeIntervalSince(now) / 60).rounded(.up)))
    if minutes < 60 { return "next in \(minutes)m" }
    if minutes < 24 * 60 { return "next in \(Int((Double(minutes) / 60).rounded()))h" }
    if minutes < 7 * 24 * 60 { return "next \(calendar.shortWeekdaySymbols[calendar.component(.weekday, from: next) - 1])" }
    return "next \(calendar.component(.day, from: next)) \(calendar.shortMonthSymbols[calendar.component(.month, from: next) - 1])"
}

/// The everyday cron shapes in words; any other expression shows as written. A schedule in another
/// time zone names it, since its hours are not the owner's.
func cronLabel(_ expression: String, timeZone: String, now: Date = Date(), calendar: Calendar = .current) -> String {
    let fields = expression.split(separator: " ").map(String.init)
    guard fields.count == 5, fields[2] == "*", fields[3] == "*" else { return expression }
    let (minute, hour, day) = (fields[0], fields[1], fields[4])
    func step(_ field: String) -> Int? { field.hasPrefix("*/") ? Int(field.dropFirst(2)) : nil }

    if day == "*", hour == "*" {
        if let every = step(minute) { return "Every \(every)m" }
        return Int(minute).map { "Hourly at :" + String(format: "%02d", $0) } ?? expression
    }
    guard let minute = Int(minute) else { return expression }
    if day == "*", let every = step(hour) { return "Every \(every)h" }
    guard let hour = Int(hour) else { return expression }
    let days: String
    switch day.uppercased() {
    case "*": days = "Daily"
    case "1-5", "MON-FRI": days = "Weekdays"
    case "0,6", "6,0", "SAT,SUN": days = "Weekends"
    default:
        guard let weekday = Int(day), (0...7).contains(weekday) else { return expression }
        days = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"][weekday % 7]
    }
    let label = "\(days) \(hour):" + String(format: "%02d", minute)
    guard let zone = TimeZone(identifier: timeZone), zone.secondsFromGMT(for: now) != calendar.timeZone.secondsFromGMT(for: now),
          let city = timeZone.split(separator: "/").last else { return label }
    return "\(label) \(city.replacingOccurrences(of: "_", with: " ")) time"
}

/// A chat question about one scheduled run. The reference goes after the question, so the chat is
/// titled by what the owner asked and the Operator can look the run up by its id.
struct RunQuestion: Equatable {
    let text: String
    /// The schedule's name; nil for a question about no run.
    let schedule: String?

    static func prompt(_ text: String, schedule: String, runId: String) -> String {
        "\(text)\n\n(About the scheduled run of \"\(schedule)\", schedule_runs.id \(runId))"
    }

    /// The daemon titles a new chat by its first message on one line, cut short with "…", so the
    /// reference follows a space and may itself be cut.
    static func title(_ title: String) -> String {
        let reference = " (About the scheduled run of \""
        if let range = title.range(of: reference) { return String(title[..<range.lowerBound]) }
        guard title.hasSuffix("…") else { return title }
        let kept = title.dropLast()
        guard let cut = (2..<reference.count).first(where: { kept.hasSuffix(reference.prefix($0)) }) else { return title }
        return String(kept.dropLast(cut))
    }

    init(_ prompt: String) {
        let reference = #/\n\n\(About the scheduled run of "(.+)", schedule_runs\.id [0-9A-Za-z-]+\)$/#
        guard let match = prompt.firstMatch(of: reference) else {
            (text, schedule) = (prompt, nil)
            return
        }
        (text, schedule) = (String(prompt[..<match.range.lowerBound]), String(match.1))
    }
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
