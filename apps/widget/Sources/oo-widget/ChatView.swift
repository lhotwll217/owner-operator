// The Chats tab: the list of widget chats, and one chat as a phone-style thread over its composer.
// The daemon runs each turn, so the thread renders what the turn's events say; the scroll follows
// the shadcn Message Scroller rules (https://ui.shadcn.com/docs/components/base/message-scroller).

import SwiftUI

enum ChatPalette {
    static let yellow = Color(red: 1.0, green: 0.84, blue: 0.04)
    static let green = Color(red: 0.20, green: 0.84, blue: 0.29)
    static let secondary = Color(red: 0.92, green: 0.92, blue: 0.96).opacity(0.6)
    static let tertiary = Color(red: 0.92, green: 0.92, blue: 0.96).opacity(0.32)
    static let fill = Color.white.opacity(0.08)
    static let hover = Color.white.opacity(0.06)
    static let bubble = Color.white.opacity(0.13)
    static let button = Color(red: 0.95, green: 0.95, blue: 0.97)
}

/// New chat, today's chats, then the earlier ones folded behind their unread count. Unfolding
/// Earlier brings its search.
struct ChatList: View {
    @Environment(\.panelAbove) private var above
    @EnvironmentObject var client: DaemonClient
    let onOpen: (String) -> Void
    let onNew: () -> Void
    let isOpen: (ChatGroupKind) -> Binding<Bool>
    @Binding var query: String

    var body: some View {
        let running = client.runningChats
        let groups = groupChats(client.chatRows, running: running)
        if !above { NewChatRow(action: onNew).padding(.top, 6) }
        ForEach(above ? Array(groups.reversed()) : groups) { group in
            let open = isOpen(group.kind)
            let header = SectionHeader(title: group.kind.title, count: group.rows.count,
                          unread: group.rows.count { chatWaiting($0, running: running.contains($0.id)) }, open: open)
            if !above { header }
            if open.wrappedValue {
                let matches = group.kind == .earlier ? group.rows.filter { chatMatches($0, query: query) } : group.rows
                let rows = above ? Array(matches.reversed()) : matches
                if !above && group.kind == .earlier { search }
                LazyVStack(spacing: 0) {
                    ForEach(rows) { row in
                        let replying = running.contains(row.id)
                        ItemRow(icon: "bubble.left", title: row.title.isEmpty ? "New chat" : row.title, age: chatAge(row.lastMessageAt),
                                mark: replying ? .working : chatWaiting(row, running: false) ? .waiting : .none,
                                line: chatPreview(row, running: replying)) { onOpen(row.id) }
                            .overlay(alignment: .top) {
                                if row.id != rows.first?.id { Divider().padding(.leading, RowView.titleInset).padding(.trailing, SectionInset.edge) }
                            }
                    }
                }
                if rows.isEmpty {
                    Text("No matching chats").font(.system(size: 12)).foregroundStyle(.secondary)
                        .padding(.leading, SectionInset.text).padding(.vertical, 6)
                }
                if above && group.kind == .earlier { search }
            }
            if above { header }
        }
        if above { NewChatRow(action: onNew).padding(.bottom, 6) }
    }

    private var search: some View {
        HStack(spacing: RowView.badgeGap) {
            Image(systemName: "magnifyingglass").font(.system(size: 12)).foregroundStyle(.tertiary)
                .frame(width: RowView.badgeSize)
            TextField("Search earlier chats", text: $query).textFieldStyle(.plain).font(.system(size: 13))
        }
        .padding(.leading, SectionInset.text).padding(.trailing, SectionInset.edge).padding(.vertical, 8)
    }
}

private struct NewChatRow: View {
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: RowView.badgeGap) {
                Image(systemName: "plus").font(.system(size: 13, weight: .medium)).frame(width: RowView.badgeSize)
                Text("New chat").font(.system(size: 14, weight: .medium))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 8).padding(.leading, SectionInset.text).padding(.trailing, SectionInset.edge)
            .background(RoundedRectangle(cornerRadius: 8).fill(hovering ? Color.primary.opacity(0.06) : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

/// One chat: its title between back and New chat, the thread, and the composer. It fills the
/// height the panel gives it.
struct ChatPanel: View {
    @EnvironmentObject var client: DaemonClient
    let visit: PanelVisit
    let onBack: () -> Void
    let onNew: () -> Void
    @State private var loadFailed = false
    @State private var composerFocused = true

    private var chatId: String { visit.id }
    private var turns: [ChatTurn]? { client.chatTurns[chatId] }
    private var isNew: Bool { turns?.isEmpty == true && client.chatRow(chatId) == nil }

    @Environment(\.panelAbove) private var above

    private var navigation: some View {
        PanelNavBar(title: title, backHelp: "All chats", onBack: onBack) {
            if !isNew { NavButton(systemName: "plus", help: "New chat", action: onNew) }
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            if !above { navigation }
            if !client.online { reconnecting }
            ThreadView(chatId: chatId, reading: visit.reading, loadFailed: loadFailed)
                .opacity(client.online ? 1 : 0.55)
            Composer(visit: visit, draft: chatId, placeholder: "Message", focused: $composerFocused,
                     canSend: client.canSend(in: chatId), send: { client.sendDraft(chatId) },
                     stop: client.runningChats.contains(chatId) ? { client.stop(chatId) } : nil)
            if above { navigation }
        }
        .task {
            while !Task.isCancelled {
                if await client.openChat(chatId) { return }
                guard !Task.isCancelled else { return }
                loadFailed = true
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    private var title: String {
        if let title = client.chatRow(chatId)?.title, !title.isEmpty { return title }
        return turns?.first.map { RunQuestion($0.question).text } ?? "New chat"
    }

    private var reconnecting: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.mini).tint(ChatPalette.yellow)
            Text("Reconnecting to Owner Operator…")
        }
        .font(.system(size: 12.5))
        .foregroundStyle(ChatPalette.yellow)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10).padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 10).fill(ChatPalette.yellow.opacity(0.10)))
        .padding(.horizontal, 14).padding(.bottom, 4)
    }
}

/// Navigation stays beside the tabs when a chat or run opens.
struct PanelNavBar<Action: View>: View {
    let title: String
    let backHelp: String
    let onBack: () -> Void
    @ViewBuilder let action: Action

    var body: some View {
        HStack(spacing: 0) {
            NavButton(systemName: "chevron.left", help: backHelp, action: onBack)
            Text(title)
                .font(.system(size: 15, weight: .semibold))
                .lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 6)
            action.frame(width: NavButton.size, height: NavButton.size)
        }
        .padding(.horizontal, 6)
        .frame(height: 40)
    }
}

struct NavButton: View {
    let systemName: String
    let help: String
    let action: () -> Void
    @State private var hovering = false

    static let size: CGFloat = 32

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(.white.opacity(0.85))
                .frame(width: Self.size, height: Self.size)
                .background(RoundedRectangle(cornerRadius: 8).fill(hovering ? ChatPalette.hover : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(help)
        .accessibilityLabel(help)
    }
}

/// How an open chat is being read. It lives on the visit, so a return resumes it.
@Observable
final class ChatReading {
    /// What is at the top of the viewport: a turn, and how far below its start.
    struct Passage {
        let turn: String
        let depth: CGFloat
        /// Where that is in the thread, so the first frame of a return can start there.
        var offset: CGFloat
    }

    var follow = ScrollFollow()
    /// The turn the owner sent while watching, given a viewport of room so it reads from its start.
    var anchored: String?
    @ObservationIgnored var passage: Passage?
    // Reserve room for a streaming turn before scroll geometry arrives on return.
    @ObservationIgnored var viewportHeight: CGFloat = 0
    /// The turns watched while running. Each keeps the status line's space once it ends, so its reply does not move.
    @ObservationIgnored var watched: Set<String> = []
}

/// The thread, scrolled by the Message Scroller rules: the owner's new message settles near the
/// top with a sliver of the previous turn above it, the reply streams into the room below, the view
/// follows only at the live edge, and any scroll or selection away from it holds the view still.
struct ThreadView: View {
    @EnvironmentObject var client: DaemonClient
    let chatId: String
    let reading: ChatReading
    let loadFailed: Bool

    /// How much of the previous turn stays in view above a new message.
    static let peek: CGFloat = 36

    private static let content = "thread"

    @State private var position: ScrollPosition
    @State private var layout = ThreadLayout()
    @State private var readerScrolling = false
    @State private var atLiveEdge = true
    @State private var viewport: CGFloat = 0

    init(chatId: String, reading: ChatReading, loadFailed: Bool) {
        self.chatId = chatId
        self.reading = reading
        self.loadFailed = loadFailed
        _viewport = State(initialValue: reading.viewportHeight)
        let resumed = reading.follow.following ? nil : reading.passage
        _position = State(initialValue: resumed.map { ScrollPosition(y: $0.offset) } ?? ScrollPosition(edge: .bottom))
    }

    private var turns: [ChatTurn] { client.chatTurns[chatId] ?? [] }

    var body: some View {
        if client.chatTurns[chatId] == nil {
            Text(loadFailed ? "Couldn't load this chat. Retrying…" : "Loading chat…")
                .font(.system(size: 14))
                .foregroundStyle(ChatPalette.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if turns.isEmpty {
            hello
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text(stamp).font(.system(size: 11)).foregroundStyle(ChatPalette.tertiary)
                        .frame(maxWidth: .infinity).padding(.top, 6)
                    ForEach(turns) { turn in
                        TurnView(chatId: chatId, reading: reading, turn: turn)
                            .frame(minHeight: turn.id == reading.anchored ? max(0, viewport - Self.peek - 18) : nil, alignment: .top)
                            .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .named(Self.content)).minY }) { top in
                                layout.tops[turn.id] = top
                                hold(turn.id, at: top)
                            }
                    }
                }
                .padding(.horizontal, 14).padding(.bottom, 8)
                .coordinateSpace(.named(Self.content))
                .simultaneousGesture(DragGesture(minimumDistance: 3).onChanged { _ in release() })
            }
            .scrollPosition($position)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.bottom, for: .alignment)
            .defaultScrollAnchor(.top, for: .sizeChanges)
            .onScrollPhaseChange { _, phase in
                readerScrolling = phase == .interacting || phase == .decelerating
            }
            .onScrollGeometryChange(for: ScrollGeometry.self, of: { $0 }) { old, new in
                viewport = new.containerSize.height
                if viewport > 0 { reading.viewportHeight = viewport }
                atLiveEdge = ScrollFollow.atLiveEdge(offset: new.visibleRect.minY, viewport: new.visibleRect.height, content: new.contentSize.height)
                reading.follow.observe(atLiveEdge: atLiveEdge, readerScrolling: readerScrolling && old.visibleRect.minY != new.visibleRect.minY)
                if new.contentSize.height > old.contentSize.height, reading.follow.following, !readerScrolling {
                    position.scrollTo(edge: .bottom)
                }
                layout.offset = new.visibleRect.minY
                // When the text above the passage changes height, `hold` puts the passage back.
                if old.visibleRect.minY != new.visibleRect.minY, readerScrolling || old.contentSize == new.contentSize {
                    reading.passage = layout.passage(in: turns)
                }
            }
            .onChange(of: turns.last?.id) {
                guard let last = turns.last, last.phase == .sending else { return }
                reading.anchored = last.id
                reading.follow.engage()
                position.scrollTo(edge: .bottom)
            }
            .overlay(alignment: .bottom) {
                if !atLiveEdge || !reading.follow.following {
                    Button {
                        reading.follow.engage()
                        withAnimation(.easeOut(duration: 0.25)) { position.scrollTo(edge: .bottom) }
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.system(size: 12, weight: .semibold))
                            .frame(width: 28, height: 28)
                            .background(Circle().fill(Color(white: 0.24)))
                            .overlay(Circle().strokeBorder(.white.opacity(0.12)))
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .help("Jump to latest")
                    .padding(.bottom, 6)
                    .transition(.opacity)
                }
            }
        }
    }

    /// Selecting text holds what shows.
    private func release() {
        reading.follow.release()
        reading.passage = layout.passage(in: turns)
    }

    /// Keeps the passage being read where it is when the turns above it change height.
    private func hold(_ turn: String, at top: CGFloat) {
        guard !reading.follow.following, var passage = reading.passage, passage.turn == turn else { return }
        passage.offset = top + passage.depth
        reading.passage = passage
        position.scrollTo(y: passage.offset)
    }

    private var hello: some View {
        VStack(spacing: 2) {
            Text("oo").font(.system(size: 14, weight: .bold)).foregroundStyle(Color(white: 0.11))
                .frame(width: 40, height: 40).background(Circle().fill(ChatPalette.button))
                .padding(.bottom, 8)
            Text("Ask Owner Operator").font(.system(size: 17, weight: .semibold))
            Text("You get the answer, not the steps.").font(.system(size: 14)).foregroundStyle(ChatPalette.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// "Today 14:32" over the first turn.
    private var stamp: String {
        let start = turns.first?.startedAt ?? client.chatRow(chatId)?.createdAt.flatMap(parseISODate) ?? Date()
        let calendar = Calendar.current
        let day = calendar.isDateInToday(start) ? "Today" : calendar.isDateInYesterday(start) ? "Yesterday"
            : start.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
        return "\(day) \(start.formatted(date: .omitted, time: .shortened))"
    }
}

/// How far the thread is scrolled and where each turn starts in it. Not observed: a layout redraws nothing.
private final class ThreadLayout {
    var offset: CGFloat = 0
    var tops: [String: CGFloat] = [:]

    func passage(in turns: [ChatTurn]) -> ChatReading.Passage? {
        let starts = turns.compactMap { turn in tops[turn.id].map { (turn: turn.id, top: $0) } }
        return (starts.last { $0.top <= offset } ?? starts.first)
            .map { ChatReading.Passage(turn: $0.turn, depth: offset - $0.top, offset: offset) }
    }
}

/// One question as the owner's bubble, then its reply or how the turn ended.
struct TurnView: View {
    @Environment(\.detailVisible) private var detailVisible
    @EnvironmentObject var client: DaemonClient
    let chatId: String
    let reading: ChatReading
    let turn: ChatTurn

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            let question = RunQuestion(turn.question)
            if let schedule = question.schedule {
                Label(schedule, systemImage: "calendar").labelStyle(.titleAndIcon)
                    .font(.system(size: 12)).foregroundStyle(ChatPalette.secondary)
                    .lineLimit(1)
                    .padding(.leading, 64).padding(.bottom, -4)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            Text(question.text)
                .font(.system(size: 14))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 13).padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(ChatPalette.bubble))
                .opacity(turn.phase == .sending ? 0.6 : 1)
                .padding(.leading, 64)
                .frame(maxWidth: .infinity, alignment: .trailing)
            let reply = turn.reply
            if !reply.isEmpty {
                ReplyText(reply: reply).equatable()
                    .font(.system(size: 14))
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.trailing, 8)
                    .overlay(alignment: .bottomLeading) { if !failed { seenMark } }
            }
            if !completed || reading.watched.contains(turn.id) {
                outcome
                    .lineLimit(1)
                    .frame(height: 18)
                    .overlay(alignment: .bottomLeading) { if failed { seenMark } }
            }
        }
        .onChange(of: turn.isRunning, initial: true) { _, running in
            if running { reading.watched.insert(turn.id) }
        }
    }

    private var end: TurnEnd? {
        if case .ended(let end, _) = turn.phase { return end }
        return nil
    }
    private var completed: Bool { end == .completed }
    private var failed: Bool { end == .error || end == .interrupted }

    /// Marks the chat seen once the end of the reply, or the line saying it failed, is in view.
    @ViewBuilder private var seenMark: some View {
        if detailVisible, let replyAt = turn.replyAt {
            Color.clear.frame(width: 1, height: 1)
                .onScrollVisibilityChange(threshold: 1) { visible in
                    if visible { client.markChatSeen(chatId, through: replyAt) }
                }
                .id(replyAt)
                .allowsHitTesting(false)
        }
    }

    @ViewBuilder private var outcome: some View {
        switch turn.phase {
        case .sending:
            StatusLine(dot: ChatPalette.tertiary, text: "Sending…")
        case .running:
            if client.online {
                WorkingLine(since: turn.startedAt)
            } else {
                StatusLine(dot: ChatPalette.tertiary, text: "Still running on Owner Operator")
            }
        case .unsent(let error):
            failure(error.map { "Couldn't send. \(briefError($0))." } ?? "Couldn't reach Owner Operator.", color: ChatPalette.yellow)
        case .ended(.completed, _):
            Color.clear
        case .ended(.stopped, _):
            failure("Stopped.", color: ChatPalette.secondary)
        case .ended(.interrupted, _):
            failure("The turn was cut off before it finished.", color: ChatPalette.yellow)
        case .ended(.error, let error):
            failure("The Operator didn't answer\(error.map { ": \(briefError($0))" } ?? "").", color: ChatPalette.yellow)
        }
    }

    private func failure(_ note: String, color: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(note).foregroundStyle(color).help(note)
            if client.canSend(in: chatId) {
                Button("Retry") { client.retry(chatId, turn: turn.id) }
                    .buttonStyle(.plain).underline().foregroundStyle(.white.opacity(0.92))
            }
        }
        .font(.system(size: 13))
    }
}

/// A small dot and a status, the mock's working and sending lines.
struct StatusLine: View {
    let dot: Color
    let text: String

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(dot).frame(width: 6, height: 6)
            Text(text).foregroundStyle(ChatPalette.secondary)
        }
        .font(.system(size: 13))
    }
}

/// A green dot and the elapsed time, so a long turn reads as alive, not stuck.
struct WorkingLine: View {
    let since: Date?

    var body: some View {
        TimelineView(.periodic(from: since ?? Date(), by: 1)) { context in
            StatusLine(dot: ChatPalette.green, text: since.map { "Working · \(elapsed($0, context.date))" } ?? "Working")
        }
    }
}

/// The pill composer. Return sends, Shift-Return breaks the line; the button is Send, or Stop
/// while a turn runs. Without the connection both wait, and typing still works.
struct Composer: View {
    @EnvironmentObject var client: DaemonClient
    let visit: PanelVisit
    /// The unsent text's key in `DaemonClient.drafts`.
    let draft: String
    let placeholder: String
    var focused: Binding<Bool>
    let canSend: Bool
    let send: () -> Void
    var stop: (() -> Void)?

    private var text: Binding<String> {
        Binding(get: { client.drafts[draft] ?? "" }, set: { client.drafts[draft] = $0 })
    }
    private var ready: Bool { canSend && !text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            Text(text.wrappedValue + "\u{200B}")
                .font(.system(size: 14))
                .lineLimit(1...6)
                .fixedSize(horizontal: false, vertical: true)
                .hidden()
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay {
                    MessageEditor(visit: visit, text: text, focused: focused, send: send)
                }
                .overlay(alignment: .topLeading) {
                    if text.wrappedValue.isEmpty {
                        Text(placeholder).font(.system(size: 14)).foregroundStyle(.placeholder)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
                .padding(.vertical, 5)
            if let stop {
                CircleButton(systemName: "stop.fill", size: 10, enabled: client.online,
                             help: client.online ? "Stop the Operator" : "Stop waits for the connection", action: stop)
            } else {
                CircleButton(systemName: "arrow.up", size: 13, enabled: ready,
                             help: client.online ? "Send" : "Send waits for the connection", action: send)
            }
        }
        .padding(.leading, 14).padding(.trailing, 5).padding(.vertical, 5)
        .frame(minHeight: 40)
        .background(RoundedRectangle(cornerRadius: 20, style: .continuous).fill(ChatPalette.fill))
        .padding(.horizontal, 14).padding(.top, 6).padding(.bottom, 14)
    }
}

// SwiftUI submits modified Return from a vertical TextField before its key handlers run.
private struct MessageEditor: NSViewRepresentable {
    let visit: PanelVisit
    @Binding var text: String
    var focused: Binding<Bool>
    let send: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        let editor = Editor(frame: .zero)
        editor.drawsBackground = false
        editor.isRichText = false
        editor.allowsUndo = true
        editor.writingToolsBehavior = .none // its affordance badge sits at the caret of the empty field
        editor.isVerticallyResizable = true
        editor.autoresizingMask = [.width]
        editor.textContainer?.widthTracksTextView = true
        editor.textContainer?.lineFragmentPadding = 0
        editor.font = .systemFont(ofSize: 14)
        editor.textColor = .labelColor
        editor.setAccessibilityLabel("Message")
        editor.string = text
        if let selection = visit.selection, NSMaxRange(selection) <= (text as NSString).length {
            editor.setSelectedRange(selection)
        }
        // Setting the text moves the caret, which a delegate would record over the visit's selection.
        editor.delegate = context.coordinator
        scroll.documentView = editor
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.view = self
        guard let editor = scroll.documentView as? Editor else { return }
        if editor.string != text { editor.string = text }
        // An existing editor keeps accepting input while its draft changes the panel height.
        let editing = editor.window?.firstResponder === editor
        let active = context.environment.detailVisible || (context.environment.panelOpen && editing)
        editor.send = active ? send : nil
        editor.wantsFocus = active && focused.wrappedValue
        if !active && editing {
            editor.window?.makeFirstResponder(nil)
        }
        editor.updateFocus()
    }

    final class Editor: NSTextView {
        var send: (() -> Void)?
        var wantsFocus = false
        private var placed = false

        /// A draft taller than the composer opens at its selection, which has no place before this first layout.
        override func layout() {
            super.layout()
            guard !placed, visibleRect.height > 0 else { return }
            placed = true
            scrollRangeToVisible(selectedRange())
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            updateFocus()
        }

        func updateFocus() {
            DispatchQueue.main.async { [weak self] in
                guard let self, let window else { return }
                if wantsFocus && window.firstResponder !== self { window.makeFirstResponder(self) }
            }
        }

        override func keyDown(with event: NSEvent) {
            guard (event.keyCode == 36 || event.keyCode == 76), !hasMarkedText() else {
                super.keyDown(with: event)
                return
            }
            if event.modifierFlags.intersection([.shift, .option, .command, .control]).isEmpty {
                send?()
            } else {
                insertNewline(nil)
            }
        }
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var view: MessageEditor
        init(_ view: MessageEditor) { self.view = view }

        func textDidChange(_ notification: Notification) {
            guard let editor = notification.object as? Editor else { return }
            view.text = editor.string
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let editor = notification.object as? Editor else { return }
            view.visit.selection = editor.selectedRange()
        }

        func textDidBeginEditing(_ notification: Notification) { view.focused.wrappedValue = true }
        func textDidEndEditing(_ notification: Notification) {
            // Resigning for a clipped detail must not cancel focus on immediate reopen.
            if let editor = notification.object as? Editor, editor.wantsFocus {
                view.focused.wrappedValue = false
            }
        }
    }
}

/// The composer's round send and stop button.
struct CircleButton: View {
    let systemName: String
    let size: CGFloat
    let enabled: Bool
    let help: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: size, weight: .bold))
                .foregroundStyle(enabled ? Color(white: 0.11) : .white.opacity(0.4))
                .frame(width: 30, height: 30)
                .background(Circle().fill(enabled ? ChatPalette.button : Color.white.opacity(0.14)))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .help(help)
    }
}

/// A reply as the Operator wrote it, with inline Markdown.
struct ReplyText: View, Equatable {
    let reply: String

    var body: some View {
        if isPlainReply(reply) {
            Text(verbatim: reply)
        } else {
            Text(answerMarkdown(reply))
        }
    }
}

/// Printable ASCII without inline Markdown delimiters or autolinks can go straight to layout.
func isPlainReply(_ text: String) -> Bool {
    let hasOnlyLiteralBytes = text.utf8.allSatisfy { byte in
        switch byte {
        case UInt8(ascii: "&"), UInt8(ascii: "*"), UInt8(ascii: ":"), UInt8(ascii: "<"),
             UInt8(ascii: "@"), UInt8(ascii: "["), UInt8(ascii: "\\"), UInt8(ascii: "_"),
             UInt8(ascii: "`"), UInt8(ascii: "~"):
            return false
        case 0x0A, 0x20...0x7E:
            return true
        default:
            return false
        }
    }
    return hasOnlyLiteralBytes && !text.contains("www.")
}

/// Bold, code, and links render; block syntax stays as written, line breaks kept.
func answerMarkdown(_ text: String) -> AttributedString {
    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
    return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
}
