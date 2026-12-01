// The panel's chat: a phone-style thread with the Drawer of every widget chat sliding over it.
// The daemon runs each turn, so the thread renders what the turn's events say; the scroll follows
// the shadcn Message Scroller rules (https://ui.shadcn.com/docs/components/base/message-scroller).

import SwiftUI

private enum ChatPalette {
    static let yellow = Color(red: 1.0, green: 0.84, blue: 0.04)
    static let green = Color(red: 0.20, green: 0.84, blue: 0.29)
    static let secondary = Color(red: 0.92, green: 0.92, blue: 0.96).opacity(0.6)
    static let tertiary = Color(red: 0.92, green: 0.92, blue: 0.96).opacity(0.32)
    static let fill = Color.white.opacity(0.08)
    static let hover = Color.white.opacity(0.06)
    static let bubble = Color.white.opacity(0.13)
    static let drawer = Color(red: 0.137, green: 0.137, blue: 0.145)
    static let button = Color(red: 0.95, green: 0.95, blue: 0.97)
}

/// The yellow dot on a door into the Drawer: a chat is waiting on the owner.
struct ChatPip: View {
    var body: some View {
        Circle().fill(ChatPalette.yellow).frame(width: 7, height: 7)
            .overlay(Circle().strokeBorder(Color.black.opacity(0.6), lineWidth: 1.5).padding(-1.5))
            .allowsHitTesting(false)
    }
}

/// A chat and its Drawer. The chat shown is the caller's; opening another from the Drawer or
/// starting a new one rebinds it.
struct ChatPanel: View {
    @EnvironmentObject var client: DaemonClient
    @Binding var chatId: String
    @State private var drawerOpen = false
    @FocusState private var composerFocused: Bool

    private var row: ChatRow? { client.chatRow(chatId) }
    private var turns: [ChatTurn] { client.chatTurns[chatId] ?? [] }

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                VStack(spacing: 0) {
                    nav
                    if !client.online { reconnecting }
                    ThreadView(chatId: chatId)
                        .id(chatId)
                        .opacity(client.online ? 1 : 0.55)
                    Composer(chatId: chatId, focused: $composerFocused)
                }
                .allowsHitTesting(!drawerOpen)
                if drawerOpen {
                    Color.black.opacity(0.4)
                        .contentShape(Rectangle())
                        .onTapGesture { setDrawer(false) }
                        .transition(.opacity)
                    ChatDrawer(current: chatId, onOpen: open, onClose: { setDrawer(false) })
                        .frame(width: geo.size.width * 0.85)
                        .frame(maxHeight: .infinity)
                        .background(ChatPalette.drawer)
                        .transition(.move(edge: .leading))
                }
            }
        }
        .onExitCommand { if drawerOpen { setDrawer(false) } }
        .task(id: chatId) { await client.openChat(chatId) }
        .onAppear { composerFocused = true }
        .onChange(of: seenKey, initial: true) { if !drawerOpen { client.markChatSeen(chatId) } }
    }

    /// What decides whether the reply on screen is newly seen.
    private var seenKey: String { "\(chatId)|\(row?.lastReplyAt ?? "")|\(row?.unread == true)|\(drawerOpen)" }

    private var title: String {
        if let title = row?.title, !title.isEmpty { return title }
        return turns.first?.question ?? "New chat"
    }

    private var nav: some View {
        HStack(spacing: 0) {
            NavButton(systemName: "line.3.horizontal", help: "Chats", on: false) { setDrawer(true) }
                .overlay(alignment: .topTrailing) { if client.chatsWaiting(except: chatId) { ChatPip().offset(x: -3, y: 3) } }
            Text(title)
                .font(.system(size: 15, weight: .semibold))
                .lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 6)
            NavButton(systemName: "square.and.pencil", help: "New chat", on: false) {
                chatId = client.newChat()
                composerFocused = true
            }
        }
        .padding(.horizontal, 8)
        .frame(height: 44)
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
        .padding(.horizontal, 12).padding(.bottom, 4)
    }

    private func open(_ id: String) {
        chatId = id
        setDrawer(false)
    }

    private func setDrawer(_ open: Bool) {
        withAnimation(.easeOut(duration: 0.2)) { drawerOpen = open }
        if !open { composerFocused = true }
    }
}

/// A 32pt navigation button, filled while its surface is open.
struct NavButton: View {
    let systemName: String
    let help: String
    let on: Bool
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(.white.opacity(0.85))
                .frame(width: 32, height: 32)
                .background(RoundedRectangle(cornerRadius: 8).fill(on ? ChatPalette.fill : hovering ? ChatPalette.hover : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(help)
    }
}

/// The thread, scrolled by the Message Scroller rules: the owner's new message settles near the
/// top with a sliver of the previous turn above it, the reply streams into the room below, the view
/// follows only at the live edge, and any scroll or selection away from it holds the view still.
struct ThreadView: View {
    @EnvironmentObject var client: DaemonClient
    let chatId: String

    /// How much of the previous turn stays in view above a new message.
    static let peek: CGFloat = 36

    @State private var position = ScrollPosition(edge: .bottom)
    @State private var follow = ScrollFollow()
    @State private var readerScrolling = false
    @State private var atLiveEdge = true
    @State private var viewport: CGFloat = 0
    /// The turn the owner sent while watching, given a viewport of room so it reads from its start.
    @State private var anchored: String?

    private var turns: [ChatTurn] { client.chatTurns[chatId] ?? [] }

    var body: some View {
        if turns.isEmpty {
            hello
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text(stamp).font(.system(size: 11)).foregroundStyle(ChatPalette.tertiary)
                        .frame(maxWidth: .infinity).padding(.top, 6)
                    ForEach(turns) { turn in
                        VStack(alignment: .leading, spacing: 10) {
                            TurnView(chatId: chatId, turn: turn, live: !client.runningChats.contains(chatId) && client.online)
                            if turn.id == turns.last?.id { SettledLine(chatId: chatId) }
                        }
                        .frame(minHeight: turn.id == anchored ? max(0, viewport - Self.peek - 18) : nil, alignment: .top)
                    }
                }
                .padding(.horizontal, 16).padding(.bottom, 8)
                .simultaneousGesture(DragGesture(minimumDistance: 3).onChanged { _ in follow.release() })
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
                atLiveEdge = ScrollFollow.atLiveEdge(offset: new.visibleRect.minY, viewport: new.visibleRect.height, content: new.contentSize.height)
                follow.observe(atLiveEdge: atLiveEdge, readerScrolling: readerScrolling)
                if new.contentSize.height > old.contentSize.height, follow.following, !readerScrolling {
                    position.scrollTo(edge: .bottom)
                }
            }
            .onChange(of: turns.last?.id) {
                guard let last = turns.last, last.phase == .sending else { return }
                anchored = last.id
                follow.engage()
                position.scrollTo(edge: .bottom)
            }
            .overlay(alignment: .bottom) {
                if !atLiveEdge {
                    Button {
                        follow.engage()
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

/// One question as the owner's bubble, then its reply or how the turn ended.
struct TurnView: View {
    @EnvironmentObject var client: DaemonClient
    let chatId: String
    let turn: ChatTurn
    /// Retry is offered only while the chat is idle and connected.
    let live: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(turn.question)
                .font(.system(size: 14))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 13).padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(ChatPalette.bubble))
                .opacity(turn.phase == .sending ? 0.6 : 1)
                .padding(.leading, 64)
                .frame(maxWidth: .infinity, alignment: .trailing)
            if !turn.reply.isEmpty {
                Text(answerMarkdown(turn.reply))
                    .font(.system(size: 14))
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.trailing, 8)
            }
            outcome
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
        case .unsent:
            failure("Couldn't reach Owner Operator.", color: ChatPalette.yellow)
        case .ended(.completed, _):
            EmptyView()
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
            Text(note).foregroundStyle(color).fixedSize(horizontal: false, vertical: true)
            if live {
                Button("Retry") { client.retry(chatId, turn: turn.id) }
                    .buttonStyle(.plain).underline().foregroundStyle(.white.opacity(0.92))
            }
        }
        .font(.system(size: 13))
    }
}

/// A provider error can carry a URL and a stack; the thread shows its first line, shortened.
func briefError(_ error: String) -> String {
    let line = error.split(separator: "\n").first.map(String.init) ?? error
    return line.count > 120 ? line.prefix(119).trimmingCharacters(in: .whitespaces) + "…" : line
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

    private func elapsed(_ since: Date, _ now: Date) -> String {
        let seconds = max(0, Int(now.timeIntervalSince(since)))
        return seconds < 60 ? "\(seconds)s" : "\(seconds / 60)m \(seconds % 60)s"
    }
}

/// Under the latest turn once it settles: the reply waiting on the owner, or the Done mark.
struct SettledLine: View {
    @EnvironmentObject var client: DaemonClient
    let chatId: String

    var body: some View {
        if !client.runningChats.contains(chatId), let row = client.chatRow(chatId) {
            if row.done {
                HStack(spacing: 8) {
                    DoneMark()
                    Text("Marked done. A new message reopens it.")
                }
                .font(.system(size: 12.5)).foregroundStyle(ChatPalette.secondary)
            } else if row.needsYou {
                HStack(spacing: 8) {
                    Circle().fill(ChatPalette.yellow).frame(width: 7, height: 7)
                    Text("Waiting for your reply ·")
                    Button("Mark done") { client.markChatDone(chatId) }
                        .buttonStyle(.plain).underline().foregroundStyle(.white.opacity(0.92))
                }
                .font(.system(size: 12.5)).foregroundStyle(ChatPalette.secondary)
            }
        }
    }
}

/// A Done chat's mark: a filled circle, a state. The Mark done control is a square button.
struct DoneMark: View {
    var body: some View {
        Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 11))
            .foregroundStyle(ChatPalette.tertiary)
    }
}

/// The pill composer. Return sends, Option-Return breaks the line; the button is Send, or Stop
/// while a turn runs. Without the connection both wait, and typing still works.
struct Composer: View {
    @EnvironmentObject var client: DaemonClient
    let chatId: String
    var focused: FocusState<Bool>.Binding

    private var running: Bool { client.runningChats.contains(chatId) }
    private var draft: Binding<String> {
        Binding(get: { client.drafts[chatId] ?? "" }, set: { client.drafts[chatId] = $0 })
    }
    private var canSend: Bool { client.online && !draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField("Message", text: draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .lineLimit(1...6)
                .focused(focused)
                .onSubmit { client.sendDraft(chatId) }
                .padding(.vertical, 5)
            if running {
                CircleButton(systemName: "stop.fill", size: 10, enabled: client.online,
                             help: client.online ? "Stop the Operator" : "Stop waits for the connection") { client.stop(chatId) }
            } else {
                CircleButton(systemName: "arrow.up", size: 13, enabled: canSend,
                             help: client.online ? "Send" : "Send waits for the connection") { client.sendDraft(chatId) }
            }
        }
        .padding(.leading, 14).padding(.trailing, 5).padding(.vertical, 5)
        .frame(minHeight: 40)
        .background(RoundedRectangle(cornerRadius: 20, style: .continuous).fill(ChatPalette.fill))
        .padding(.horizontal, 12).padding(.top, 6).padding(.bottom, 12)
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

/// Every widget chat, grouped Needs you, Working, Today, Earlier. Done chats stay listed.
struct ChatDrawer: View {
    @EnvironmentObject var client: DaemonClient
    let current: String
    let onOpen: (String) -> Void
    let onClose: () -> Void
    @State private var query = ""
    @FocusState private var searchFocused: Bool

    var body: some View {
        let running = client.runningChats
        let groups = groupChats(client.chatRows, running: running, query: query)
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                NavButton(systemName: "line.3.horizontal", help: "Hide chats", on: true, action: onClose)
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").font(.system(size: 12)).foregroundStyle(ChatPalette.tertiary)
                    TextField("Search chats", text: $query)
                        .textFieldStyle(.plain).font(.system(size: 14))
                        .focused($searchFocused)
                }
                .padding(.horizontal, 10)
                .frame(height: 34)
                .background(RoundedRectangle(cornerRadius: 10).fill(ChatPalette.fill))
                .padding(.leading, 4)
            }
            .padding(.leading, 8).padding(.trailing, 12).padding(.top, 6).padding(.bottom, 4)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if groups.isEmpty {
                        Text(query.isEmpty ? "No chats yet" : "No matching chats")
                            .font(.system(size: 13)).foregroundStyle(ChatPalette.tertiary)
                            .padding(.horizontal, 10).padding(.vertical, 16)
                    }
                    ForEach(groups) { group in
                        Text(group.kind.title)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(group.kind == .needsYou ? ChatPalette.yellow : ChatPalette.tertiary)
                            .padding(.horizontal, 10).padding(.top, 14).padding(.bottom, 4)
                        ForEach(group.rows) { row in
                            ChatListRow(row: row, running: running.contains(row.id), active: row.id == current,
                                        onOpen: { onOpen(row.id) }, onDone: { client.markChatDone(row.id) })
                        }
                    }
                }
                .padding(.horizontal, 8).padding(.bottom, 12)
            }
        }
        .onAppear { searchFocused = true }
    }
}

/// A chat in the Drawer: its status mark, title (bold while a reply is unread), age, and the
/// reply's first line. Hovering a chat that can be marked Done swaps the age for that control.
struct ChatListRow: View {
    let row: ChatRow
    let running: Bool
    let active: Bool
    let onOpen: () -> Void
    let onDone: () -> Void
    @State private var hovering = false

    private var status: ChatStatus { chatStatus(row, running: running) }
    private var canMarkDone: Bool { status == .needsYou || status == .idle }

    var body: some View {
        Button(action: onOpen) { label }
            .buttonStyle(.plain)
            .onHover { hovering = $0 }
            .overlay(alignment: .topTrailing) {
                if hovering && canMarkDone {
                    IconButton(systemName: "checkmark", help: "Mark done", action: onDone).padding(.top, 6).padding(.trailing, 8)
                }
            }
    }

    private var label: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            mark.frame(width: 12)
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(row.title.isEmpty ? "New chat" : row.title)
                        .font(.system(size: 14, weight: row.unread && status != .done ? .semibold : .regular))
                        .foregroundStyle(status == .done ? ChatPalette.secondary : .white.opacity(0.92))
                        .lineLimit(1).truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text(chatAge(row.lastMessageAt)).font(.system(size: 12)).foregroundStyle(ChatPalette.tertiary)
                        .opacity(hovering && canMarkDone ? 0 : 1)
                }
                Text(chatPreview(row, running: running))
                    .font(.system(size: 13)).foregroundStyle(ChatPalette.secondary)
                    .lineLimit(1).truncationMode(.tail)
            }
        }
        .padding(.vertical, 8).padding(.leading, 4).padding(.trailing, 10)
        .background(RoundedRectangle(cornerRadius: 10).fill(active ? ChatPalette.fill : hovering ? ChatPalette.hover : .clear))
        .contentShape(Rectangle())
    }

    @ViewBuilder private var mark: some View {
        switch status {
        case .needsYou: Circle().fill(ChatPalette.yellow).frame(width: 8, height: 8)
        case .working: Circle().fill(ChatPalette.green).frame(width: 8, height: 8)
        case .done: DoneMark()
        case .idle: Color.clear.frame(width: 8, height: 8)
        }
    }
}

/// Bold, code, and links render; block syntax stays as written, line breaks kept.
func answerMarkdown(_ text: String) -> AttributedString {
    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
    return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
}
