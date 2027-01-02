// The widget's SwiftUI content, hosted inside the floating panel. Collapsed = a small always-on
// bar: the signal. Expanded in place = three tabs: the session state in the daemon's sections and
// order, the chats with the Operator (ChatView.swift), and the schedules (ScheduleView.swift).
// Nothing here computes state or order — it renders the daemon's snapshot.

import Combine
import SwiftUI

private enum DetailVisible: EnvironmentKey {
    static let defaultValue = true
}

private enum PanelAbove: EnvironmentKey {
    static let defaultValue = false
}

private enum PanelOpen: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    var panelOpen: Bool {
        get { self[PanelOpen.self] }
        set { self[PanelOpen.self] = newValue }
    }

    var detailVisible: Bool {
        get { self[DetailVisible.self] }
        set { self[DetailVisible.self] = newValue }
    }

    var panelAbove: Bool {
        get { self[PanelAbove.self] }
        set { self[PanelAbove.self] = newValue }
    }
}

enum PanelTab: String, CaseIterable, Identifiable {
    case sessions, chats, scheduled

    var id: String { rawValue }
    var title: String { rawValue.capitalized }
}

/// One stay in an open chat or run, from opening it until going back to its list. Leaving for
/// another tab or collapsing keeps it, so coming back resumes. Moving the caret or scrolling redraws
/// nothing, so only the chat's follow and reserved room are observed.
final class PanelVisit: Hashable {
    /// The open chat's or run's id.
    let id: String
    /// What typing replaces in the composer; nil, the end of the draft, until the caret moves.
    var selection: NSRange?
    /// How far a run's output is scrolled. A finished run's output never changes, so this keeps the
    /// same passage in the same place.
    var runOffset: CGFloat = 0
    let reading = ChatReading()

    init(_ id: String) { self.id = id }

    static func == (a: PanelVisit, b: PanelVisit) -> Bool { a === b }
    func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(self)) }
}

/// Where the panel is. It outlives collapsing and switching tabs, so each tab reopens as it was left.
struct PanelNav: Equatable {
    var open = false
    private(set) var tab = PanelTab.sessions
    /// The open chat; nil is the list of chats.
    private(set) var chatVisit: PanelVisit?
    /// The open scheduled run; nil is the list of schedules.
    private(set) var runVisit: PanelVisit?

    var chat: String? { chatVisit?.id }
    var run: String? { runVisit?.id }

    /// The bar's icons open a tab as it was left.
    mutating func show(_ tab: PanelTab) {
        self.tab = tab
        open = true
    }

    /// Choosing the tab already showing returns to its list.
    mutating func select(_ tab: PanelTab) {
        if self.tab == tab { back() }
        self.tab = tab
    }

    mutating func openChat(_ id: String) {
        chatVisit = PanelVisit(id)
        show(.chats)
    }

    mutating func openRun(_ id: String) {
        runVisit = PanelVisit(id)
        show(.scheduled)
    }

    mutating func back() {
        switch tab {
        case .sessions: break
        case .chats: chatVisit = nil
        case .scheduled: runVisit = nil
        }
    }
}

/// How far each tab's list is scrolled. Not observed: scrolling redraws nothing.
final class ListScroll {
    struct Reading: Equatable {
        let offset: CGFloat
        let content: CGFloat
        let viewport: CGFloat
        let fromBottom: Bool

        func position(fromBottom: Bool, height: CGFloat) -> CGFloat {
            guard self.fromBottom != fromBottom else { return offset }
            // Chats reverse order around the bar. Mirror the middle of the visible passage.
            let middle = content - offset - viewport / 2
            return max(0, min(content - height, middle - height / 2))
        }
    }

    var offsets: [PanelTab: Reading] = [:]
}

/// The whole widget: the compact bar, plus the tabs when open. The floating panel auto-sizes to
/// this view, so changing `nav` resizes the HUD.
struct WidgetRoot: View {
    @EnvironmentObject var client: DaemonClient
    @EnvironmentObject var panelScreen: PanelScreen
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var nav: PanelNav
    @State private var foldedSessions: Set<SessionSection> = [.snoozed]
    @State private var foldedChats: Set<ChatGroupKind> = [.earlier]
    @State private var chatQuery = ""
    @State private var unfoldedSchedule: Set<String> = []
    @State private var scroll = ListScroll()
    @State private var listUpdates: AnyCancellable?
    @State private var destinationRun: PanelVisit?

    init(nav: PanelNav = PanelNav()) { _nav = State(initialValue: nav) }

    private static let cornerRadius: CGFloat = 16
    static let barHeight: CGFloat = 44
    private var listHeight: CGFloat { max(0, min((panelScreen.visibleHeight * 0.7).rounded(.down), panelScreen.room - PanelTabs.height)) }
    /// A reply growing inside a detail view must not move its composer.
    private var openHeight: CGFloat { max(0, min(760 - Self.barHeight, panelScreen.room) - PanelTabs.height) }

    private struct Destination: Equatable {
        let height: CGFloat
        let navigation: PanelNav
        let chats: Set<ChatGroupKind>
        let sessions: Set<SessionSection>
        let schedule: Set<String>
    }

    private var navigation: Binding<PanelNav> {
        Binding(get: { nav }, set: { next in
            if next != nav {
                panelScreen.panel?.interrupt()
                if next.open && (nav.open || next.tab != nav.tab) && !reduceMotion {
                    let detail = (nav.tab == .chats && nav.chat != nil) || (nav.tab == .scheduled && nav.run != nil)
                    panelScreen.panel?.captureOutgoing(leavingDetail: detail)
                }
                nav = next
            }
        })
    }

    var body: some View {
        ZStack(alignment: panelScreen.above ? .bottom : .top) {
            if nav.open || panelScreen.settledHeight != Self.barHeight {
                VStack(spacing: 0) {
                    if client.setupRequired {
                        setupRequired
                    } else {
                        if !panelScreen.above { PanelTabs(nav: navigation) }
                        switch nav.tab {
                        case .sessions: sessions
                        case .chats: chats
                        case .scheduled: scheduled
                        }
                        if panelScreen.above { PanelTabs(nav: navigation) }
                    }
                }
                .padding(panelScreen.above ? .bottom : .top, Self.barHeight)
            }
            CompactBar(nav: navigation)
        }
        .environment(\.panelAbove, panelScreen.above)
        .environment(\.panelOpen, nav.open)
        .environment(\.detailVisible, nav.open && (panelScreen.panel == nil ||
            (nav.tab == .scheduled
                ? destinationRun == nav.runVisit && panelScreen.settledHeight != nil
                : panelScreen.settledHeight == panelScreen.targetHeight(for: openHeight + PanelTabs.height + Self.barHeight))))
        .frame(width: 440)
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: Destination.self) {
            Destination(height: nav.open ? $0.size.height : Self.barHeight, navigation: nav,
                        chats: foldedChats, sessions: foldedSessions, schedule: unfoldedSchedule)
        } action: { destination in
            let height = destination.height
            let reduced = reduceMotion
            panelScreen.panel?.clipOutgoing(at: height)
            DispatchQueue.main.async {
                panelScreen.panel?.resize(to: height, reduced: reduced)
                destinationRun = destination.navigation.open && destination.navigation.tab == .scheduled
                    ? destination.navigation.runVisit : nil
            }
        }
        .frame(minHeight: panelScreen.panel == nil ? nil : 0,
               maxHeight: panelScreen.panel == nil ? nil : .infinity,
               alignment: panelScreen.above ? .bottom : .top)
        // The scrim keeps text legible when a bright wallpaper shows through the material.
        .background(Color.black.opacity(0.32), in: RoundedRectangle(cornerRadius: Self.cornerRadius, style: .continuous))
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Self.cornerRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Self.cornerRadius, style: .continuous).strokeBorder(.white.opacity(0.08)))
        .contextMenu {
            Button("New chat", action: newChat)
            Button(nav.open ? "Collapse" : "Expand") { navigation.wrappedValue.open.toggle() }
            Divider()
            Button("Quit oo-widget") { NSApp.terminate(nil) }
        }
        // The ticker too: unanimated, its loop ends where it began, so the line stays still.
        .transaction { if reduceMotion { $0.animation = nil } }
        .onChange(of: nav, initial: true) { _, _ in observeList() }
        .onChange(of: reduceMotion) { _, _ in observeList() }
        .onChange(of: nav.run, initial: true) { _, run in client.setOpenRun(run) }
    }

    // Subscribe synchronously to willSet so a refresh cannot clear the rows before capture.
    private func observeList() {
        listUpdates = nil
        guard nav.open, !reduceMotion, let panel = panelScreen.panel else { return }
        let rows: AnyPublisher<Void, Never>
        switch nav.tab {
        case .sessions:
            rows = client.$snapshot.removeDuplicates { old, new in
                old.rows.elementsEqual(new.rows) {
                    $0.id == $1.id && $0.section == $1.section && $0.displayStatusSummary == $1.displayStatusSummary
                }
            }.dropFirst().map { _ in () }.eraseToAnyPublisher()
        case .scheduled where nav.run == nil:
            rows = client.$schedules.dropFirst().map { _ in () }.eraseToAnyPublisher()
        case .chats where nav.chat == nil:
            rows = client.$chatRows.dropFirst().map { _ in () }.eraseToAnyPublisher()
        default:
            return
        }
        let availability = client.$online.removeDuplicates().dropFirst().map { _ in () }
        let setup = client.$setupRequired.removeDuplicates().dropFirst().map { _ in () }
        listUpdates = rows.merge(with: availability, setup).sink { [weak panel] in
            panel?.captureOutgoing()
        }
    }

    private func newChat() { navigation.wrappedValue.openChat(client.newChat()) }

    @ViewBuilder private var sessions: some View {
        if !client.online {
            offline
        } else {
            PanelList(tab: .sessions, scroll: scroll, maxHeight: listHeight, fromBottom: panelScreen.above) {
                ForEach(client.snapshot.sections) { section in
                    // Needs you always shows, so an empty panel still answers the question.
                    if section.kind == .needsYou || !section.rows.isEmpty {
                        SectionView(section: section, open: isOpen(section.kind, in: $foldedSessions))
                    }
                }
            }
        }
    }

    @ViewBuilder private var chats: some View {
        if let visit = nav.chatVisit {
            ChatPanel(visit: visit, onBack: { navigation.wrappedValue.back() }, onNew: newChat).frame(height: openHeight).id(visit)
        } else if !client.online {
            offline
        } else {
            PanelList(tab: .chats, scroll: scroll, maxHeight: listHeight, fromBottom: panelScreen.above) {
                ChatList(onOpen: { navigation.wrappedValue.openChat($0) }, onNew: newChat,
                         isOpen: { isOpen($0, in: $foldedChats) },
                         query: Binding(get: { chatQuery }, set: { query in
                             if !reduceMotion { panelScreen.panel?.captureOutgoing() }
                             chatQuery = query
                         }))
            }
            .id(panelScreen.above)
        }
    }

    @ViewBuilder private var scheduled: some View {
        if let visit = nav.runVisit, let (schedule, row) = client.scheduleRun(visit.id) {
            RunPanel(visit: visit, schedule: schedule, run: row, onBack: { navigation.wrappedValue.back() }, onAsked: { navigation.wrappedValue.openChat($0) }).frame(maxHeight: openHeight).id(visit)
        } else if !client.online {
            offline
        } else {
            PanelList(tab: .scheduled, scroll: scroll, maxHeight: listHeight, fromBottom: panelScreen.above) {
                ScheduleList(onOpen: { navigation.wrappedValue.openRun($0) }, unfolded: Binding(
                    get: { unfoldedSchedule },
                    set: { next in
                        if next.count < unfoldedSchedule.count && !reduceMotion { panelScreen.panel?.captureOutgoing() }
                        unfoldedSchedule = next
                    }
                ))
            }
        }
    }

    private func isOpen<Kind: Hashable>(_ kind: Kind, in folded: Binding<Set<Kind>>) -> Binding<Bool> {
        Binding(
            get: { !folded.wrappedValue.contains(kind) },
            set: { open in
                if open {
                    folded.wrappedValue.remove(kind)
                } else {
                    if !reduceMotion { panelScreen.panel?.captureOutgoing() }
                    folded.wrappedValue.insert(kind)
                }
            }
        )
    }

    private var offline: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Daemon offline").font(.system(size: 12, weight: .medium))
            Text("start it with  oo daemon").foregroundStyle(.secondary).font(.system(size: 11))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
    }

    private var setupRequired: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Setup required").font(.system(size: 12, weight: .medium))
            Text("run  oo  in a terminal").foregroundStyle(.secondary).font(.system(size: 11))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
    }
}

/// A tab's list, as tall as its rows up to `maxHeight`, reopened at the offset it was left.
struct PanelList<Content: View>: View {
    private let tab: PanelTab
    private let scroll: ListScroll
    private let maxHeight: CGFloat
    private let content: Content
    private let fromBottom: Bool
    @State private var position: ScrollPosition

    init(tab: PanelTab, scroll: ListScroll, maxHeight: CGFloat, fromBottom: Bool = false, @ViewBuilder content: () -> Content) {
        self.tab = tab
        self.scroll = scroll
        self.maxHeight = maxHeight
        self.content = content()
        self.fromBottom = fromBottom
        let initial = fromBottom ? ScrollPosition(edge: .bottom) : ScrollPosition(y: 0)
        _position = State(initialValue: scroll.offsets[tab].map { ScrollPosition(y: tab == .chats ? $0.position(fromBottom: fromBottom, height: maxHeight) : $0.offset) } ?? initial)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) { content }
                .padding(.horizontal, 6).padding(.bottom, 10)
        }
        .defaultScrollAnchor(fromBottom ? .bottom : .top, for: .sizeChanges)
        .scrollPosition($position)
        .onScrollGeometryChange(for: ListScroll.Reading.self) {
            ListScroll.Reading(offset: $0.contentOffset.y, content: $0.contentSize.height,
                               viewport: $0.containerSize.height, fromBottom: fromBottom)
        } action: { previous, reading in
            guard reading.viewport > 0 else { return }
            scroll.offsets[tab] = reading
            // Above the bar, disclosure rows are inserted before their heading.
            // Once the viewport is full the remaining growth belongs in its offset.
            if fromBottom, previous.viewport > 0, previous.content != reading.content {
                let distance = max(0, previous.content - previous.viewport - previous.offset)
                let offset = max(0, reading.content - reading.viewport - distance)
                if offset != reading.offset { position.scrollTo(y: offset) }
            }
        }
        .frame(maxHeight: maxHeight)
    }
}

/// The three tabs. A yellow dot marks one holding something that waits on the owner; the counts
/// stay in the bar.
struct PanelTabs: View {
    @EnvironmentObject var client: DaemonClient
    @Binding var nav: PanelNav

    static let height: CGFloat = 36

    var body: some View {
        HStack(spacing: 0) {
            ForEach(PanelTab.allCases) { tab in
                let selected = nav.tab == tab
                Button { nav.open = true; nav.select(tab) } label: {
                    HStack(spacing: 6) {
                        Text(tab.title)
                        if waiting(tab) { Circle().fill(HeaderPalette.yellow).frame(width: 6, height: 6) }
                    }
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(selected ? AnyShapeStyle(.white) : AnyShapeStyle(.secondary))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(RoundedRectangle(cornerRadius: 6).fill(.white.opacity(selected ? 0.13 : 0)))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityValue(waiting(tab) ? "waiting on you" : "")
            }
        }
        .padding(2)
        .frame(height: 30)
        .background(RoundedRectangle(cornerRadius: 8).fill(.black.opacity(0.3)))
        .padding(.horizontal, 14).padding(.top, 2).padding(.bottom, 4)
    }

    private func waiting(_ tab: PanelTab) -> Bool {
        switch tab {
        case .sessions: client.needsYou > 0
        case .chats: client.waitingChats > 0
        case .scheduled: client.waitingSchedules > 0
        }
    }
}

/// The one header: the yellow needs-you count, the green working count, and the ticker of rows
/// that just came back to the owner. Collapsed it also carries the chats and schedules that wait;
/// open, the tabs say that and the ticker takes the room. The rest of the bar stays draggable so
/// the panel can be repositioned.
struct CompactBar: View {
    @Environment(\.panelAbove) private var above
    @EnvironmentObject var client: DaemonClient
    @Binding var nav: PanelNav

    var body: some View {
        HStack(spacing: 0) {
            if client.online && client.setupRequired {
                Text("setup required").font(.system(size: 13, weight: .medium)).foregroundStyle(HeaderPalette.yellow)
                Spacer(minLength: 6)
            } else if client.online {
                HStack(spacing: 10) {
                    needsYouCount
                    if client.working > 0 { workingCount }
                }
                if !fresh.isEmpty {
                    FreshTicker(items: fresh)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Spacer(minLength: 6)
                }
            } else {
                Text("daemon offline").font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary)
                Spacer(minLength: 6)
            }
            if !nav.open {
                BarIcon(systemName: "bubble.left", name: "Chats", count: client.waitingChats) { nav.show(.chats) }
                BarIcon(systemName: "calendar", name: "Scheduled", count: client.waitingSchedules) { nav.show(.scheduled) }
            }
            Button { nav.open.toggle() } label: {
                Image(systemName: nav.open != above ? "chevron.up" : "chevron.down")
                    .font(.system(size: 11, weight: .semibold)).foregroundStyle(.white.opacity(0.6))
                    .frame(width: 24, height: 32)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(nav.open ? "Collapse the panel" : "Expand the panel")
        }
        .padding(.leading, 14).padding(.trailing, 6)
        .frame(height: 44)
        .contentShape(Rectangle())
        .dragsPanel()
    }

    private var needsYouCount: some View {
        let count = client.needsYou
        return HStack(alignment: .firstTextBaseline, spacing: 5) {
            Image(systemName: count > 0 ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(count > 0 ? HeaderPalette.yellow : .white.opacity(0.38))
            Text(verbatim: "\(count)")
                .font(HeaderPalette.numeral)
                .foregroundStyle(count > 0 ? HeaderPalette.yellow : .white.opacity(0.45))
        }
    }

    private var workingCount: some View {
        HStack(spacing: 5) {
            ZStack {
                Circle().fill(HeaderPalette.green.opacity(0.22)).frame(width: 14, height: 14)
                Circle().fill(HeaderPalette.green).frame(width: 8, height: 8)
            }
            Text(verbatim: "\(client.working)").font(HeaderPalette.numeral).foregroundStyle(HeaderPalette.green)
        }
    }

    /// Threads whose turn finished in the last 5 min — what the soft pulse cycles through.
    private var fresh: [SessionStateRow] { client.freshNeedsYou() }
}

/// A door into one tab, with the number waiting behind it.
private struct BarIcon: View {
    let systemName: String
    let name: String
    let count: Int
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Image(systemName: systemName)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(.white.opacity(hovering ? 0.95 : 0.7))
                if count > 0 {
                    Text(verbatim: "\(count)")
                        .font(.system(size: 10.5, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(.black)
                        .padding(.horizontal, 4)
                        .frame(minWidth: 15, minHeight: 15)
                        .background(HeaderPalette.yellow, in: Capsule())
                        .fixedSize()
                }
            }
            .padding(.horizontal, 4)
            .frame(minWidth: 26, minHeight: 32, maxHeight: 32)
            .background(RoundedRectangle(cornerRadius: 8).fill(.white.opacity(hovering ? 0.08 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(name)
        .accessibilityLabel(name)
        .accessibilityValue(count == 0 ? "" : "\(count) waiting on you")
    }
}

extension View {
    /// Drags the floating panel from this view: background dragging (`isMovableByWindowBackground`)
    /// does not move the panel when the press lands on SwiftUI content.
    func dragsPanel() -> some View { modifier(PanelDrag()) }
}

private struct PanelDrag: ViewModifier {
    @State private var start: (panel: NSPoint, mouse: NSPoint)?

    func body(content: Content) -> some View {
        content.gesture(
            DragGesture(minimumDistance: 2)
                .onChanged { _ in
                    guard let panel = NSApp.windows.first(where: { $0 is FloatingPanel }) as? FloatingPanel else { return }
                    let mouse = NSEvent.mouseLocation
                    let from = start ?? (panel.barTopLeft, mouse)
                    start = from
                    // Track the top-left: the list height changes when the panel crosses to a screen of another size.
                    panel.placeBar(at: NSPoint(x: from.panel.x + mouse.x - from.mouse.x, y: from.panel.y + mouse.y - from.mouse.y))
                }
                .onEnded { _ in start = nil }
        )
    }
}

enum HeaderPalette {
    static let yellow = Color(red: 1.0, green: 0.82, blue: 0.16)
    static let green = Color(red: 0.36, green: 0.90, blue: 0.52)
    static let tickerRepo = Color(red: 0.55, green: 0.82, blue: 1.0)
    static let numeral = Font.system(size: 17, weight: .bold, design: .rounded).monospacedDigit()
}

private let projectBlue = Color(red: 0.40, green: 0.76, blue: 1.0)

/// The project name: bold blue, so the owner can tell which project a row belongs to at a glance.
private func repoAttributes(size: CGFloat, color: Color = projectBlue) -> AttributeContainer {
    var a = AttributeContainer()
    a.foregroundColor = color
    a.font = .system(size: size, weight: .semibold)
    return a
}

private func lineText(_ r: SessionStateRow) -> Text {
    var out = AttributedString(r.repo, attributes: repoAttributes(size: 13, color: HeaderPalette.tickerRepo))
    var step = AttributeContainer(); step.foregroundColor = .white.opacity(0.96)
    out.append(AttributedString("  \(r.displayStatusSummary ?? r.title)", attributes: step))
    guard let mark = AppBadge.textMark(for: r.app) else { return Text(out) }
    return mark + Text(" ") + Text(out)
}

/// All fresh items joined into one ticker line, separated by a dim dot.
private func tickerText(_ rows: [SessionStateRow]) -> Text {
    var out = Text(verbatim: "")
    for (i, r) in rows.enumerated() {
        if i > 0 {
            var sep = AttributeContainer(); sep.foregroundColor = .white.opacity(0.38)
            out = out + Text(AttributedString("    ·    ", attributes: sep))
        }
        out = out + lineText(r)
    }
    return out
}

/// A slow looping ticker: sit at the beginning for 10s, then scroll the whole line slowly through —
/// the end wraps into the beginning seamlessly (two copies; when the first scrolls off, the second
/// sits exactly where the first started, so resetting to 0 is invisible) — then sit again. Only
/// animates during the scroll; fully idle while sitting. `gen` cancels stale timers if data changes.
struct FreshTicker: View {
    let items: [SessionStateRow]

    @State private var offset: CGFloat = 0
    @State private var textWidth: CGFloat = 0
    @State private var containerWidth: CGFloat = 0
    @State private var gen = 0
    @State private var timer: Timer?

    /// Text starts past the leading fade and scrolls out under both, so no letter is cut in half.
    private let lead: CGFloat = 14
    private let fade: CGFloat = 20
    private let gap: CGFloat = 56     // blank between the loop's end and its repeat
    private let speed: Double = 26    // points/sec — slow
    private let sitSeconds: Double = 10

    var body: some View {
        GeometryReader { geo in
            HStack(spacing: gap) {
                tickerText(items).font(.system(size: 13, weight: .medium)).lineLimit(1).fixedSize()
                    .background(GeometryReader { g in
                        Color.clear.preference(key: TickerTextWidthKey.self, value: g.size.width)
                    })
                tickerText(items).font(.system(size: 13, weight: .medium)).lineLimit(1).fixedSize()
            }
            .offset(x: lead + offset)
            .id(gen) // SwiftUI adds an unfinished scroll to the next offset, which would push the text out of view
            .frame(width: geo.size.width, height: 18, alignment: .leading)
            .clipped()
            .mask {
                HStack(spacing: 0) {
                    LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing).frame(width: lead)
                    Color.black
                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: fade)
                }
            }
            .onAppear { containerWidth = geo.size.width; restart() }
            .onChange(of: geo.size.width) { _, width in containerWidth = width }
        }
        .frame(height: 18)
        .shadow(color: .black.opacity(0.45), radius: 1, y: 0.5)
        .onPreferenceChange(TickerTextWidthKey.self) { textWidth = $0; restart() }
        .onDisappear { timer?.invalidate(); timer = nil }
    }

    private func restart() {
        timer?.invalidate()
        gen += 1
        offset = 0
        sit(gen)
    }

    /// Hold at the beginning, then scroll once through.
    private func sit(_ g: Int) {
        timer = Timer.scheduledTimer(withTimeInterval: sitSeconds, repeats: false) { _ in
            if g == gen { scrollThrough(g) }
        }
    }

    private func scrollThrough(_ g: Int) {
        guard textWidth > containerWidth - lead - fade else { sit(g); return } // it all fits → just keep sitting
        let distance = Double(textWidth + gap)
        let dur = distance / speed
        withAnimation(.linear(duration: dur)) { offset = -CGFloat(distance) }
        DispatchQueue.main.asyncAfter(deadline: .now() + dur) {
            guard g == gen else { return }
            offset = 0 // invisible: the 2nd copy is already here — end == beginning
            sit(g)
        }
    }
}

private struct TickerTextWidthKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}


/// Where a section's rows line up: the header text's leading edge, past the chevron.
enum SectionInset {
    static let edge: CGFloat = 8
    static let chevron: CGFloat = 10
    static let gap: CGFloat = 6
    static let text = edge + chevron + gap
}

/// A small caps header with its count, ruled off from its rows while open. A folded section still
/// shows how many unread rows it holds.
struct SectionHeader: View {
    let title: String
    let count: Int
    var unread = 0
    @Binding var open: Bool

    var body: some View {
        Button { open.toggle() } label: {
            HStack(spacing: SectionInset.gap) {
                Image(systemName: "chevron.right").font(.system(size: 10, weight: .bold))
                    .rotationEffect(.degrees(open ? 90 : 0))
                    .frame(width: SectionInset.chevron, height: SectionInset.chevron)
                Text(title.uppercased()).tracking(0.6)
                Text(verbatim: "\(count)").foregroundStyle(.tertiary)
                if !open && unread > 0 {
                    Spacer(minLength: 0)
                    HStack(spacing: 5) {
                        Image(systemName: "envelope").font(.system(size: 12, weight: .semibold))
                        Text(verbatim: "\(unread)").font(.system(size: 12, weight: .semibold).monospacedDigit())
                    }
                    .foregroundStyle(.yellow)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(unread) unread")
                }
            }
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(.secondary)
            .padding(.horizontal, SectionInset.edge).padding(.top, 4).padding(.bottom, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .bottom) { if open { Divider() } }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "expanded" : "collapsed")
        .padding(.top, 10) // outside the click target, so it never reaches the control above
    }
}

/// Session rows keep daemon order on either side of the disclosure.
struct SectionView: View {
    @Environment(\.panelAbove) private var above
    @EnvironmentObject var client: DaemonClient
    let section: SectionRows
    @Binding var open: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            let header = SectionHeader(title: section.kind.title, count: section.count, open: $open)
            if !above { header }

            if open {
                if section.rows.isEmpty {
                    Text("Nothing needs you").font(.system(size: 12)).foregroundStyle(.secondary)
                        .padding(.leading, SectionInset.text).padding(.vertical, 6)
                }
                ForEach(Array(section.rows.enumerated()), id: \.element.id) { index, row in
                    RowView(
                        row: row,
                        onOpen: { client.open(row) },
                        onSnooze: { client.snooze(row.id, until: $0) },
                        onWake: { client.wake(row.id) },
                        onDone: { client.markDone(row.id) },
                        onRename: { client.rename(row.id, to: $0) }
                    )
                    .overlay(alignment: .top) {
                        if index > 0 && row.depth == 0 { Divider().padding(.leading, RowView.titleInset) }
                    }
                }
            }
            if above { header }
        }
    }
}

/// A session row as the approved mock lays it out: logo; title and time on line 1; blue repo,
/// status summary, and diff on line 2. Hovering a root swaps the right column for snooze (or
/// wake) and done buttons. A delegated child is one indented line with no actions.
struct RowView: View {
    @Environment(\.panelAbove) private var above
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @EnvironmentObject private var screen: PanelScreen
    let row: SessionStateRow
    let onOpen: () -> Void
    let onSnooze: (Date?) -> Void
    let onWake: () -> Void
    let onDone: () -> Void
    let onRename: (String) -> Void
    @State private var hovering = false
    @State private var editing = false
    @State private var statusSummaryExpanded = false
    @State private var draft = ""
    @FocusState private var titleFocused: Bool

    static let badgeSize: CGFloat = 16
    static let badgeGap: CGFloat = 10
    /// A root row's title edge, where its divider starts.
    static let titleInset = SectionInset.text + badgeSize + badgeGap

    private var isChild: Bool { row.depth > 0 }
    private var hasActions: Bool { !isChild && !row.awaitingTranscript }
    private var showActions: Bool { hovering && hasActions && !editing }

    var body: some View {
        HStack(alignment: .top, spacing: Self.badgeGap) {
            AppBadge(app: row.app, size: Self.badgeSize, origin: row.origin)
                .frame(width: Self.badgeSize, height: Self.badgeSize, alignment: .leading)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                if above && isChild { childSummary }
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    title
                    statusSummaryDisclosure
                }
                if !isChild {
                    line2
                } else if !above {
                    childSummary
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            rightColumn
        }
        .fixedSize(horizontal: false, vertical: true) // lets the right column span the row's height
        .padding(.vertical, isChild ? 4 : 8)
        .padding(.leading, SectionInset.text + CGFloat(row.depth) * 26)
        .padding(.trailing, 8)
        .background(RoundedRectangle(cornerRadius: 8).fill(hovering ? Color.primary.opacity(0.06) : Color.clear))
        .contentShape(Rectangle())
        .onTapGesture { onOpen() }
        .onHover { hovering = $0 }
        .help(row.link == nil && row.fallbackBundleID == nil ? "" : "Open in \(row.app)")
        .contextMenu {
            if !row.awaitingTranscript {
                Button("Rename…") { startEditing() }
                if row.isRenamed {
                    Button("Use AI title") { onRename("") }
                }
            }
        }
    }

    /// The title, or its inline editor while renaming. Return commits, Escape cancels. Renaming
    /// starts from the row's context menu; a click falls through to opening the thread.
    @ViewBuilder private var title: some View {
        if editing {
            TextField("title", text: $draft, axis: .vertical)
                .textFieldStyle(.plain).font(.system(size: isChild ? 13 : 14))
                .fixedSize(horizontal: false, vertical: true)
                .background(RoundedRectangle(cornerRadius: 3).fill(Color.primary.opacity(0.08)).padding(-2))
                .focused($titleFocused)
                .onSubmit { editing = false; commit() }
                .onExitCommand { editing = false }
        } else {
            Text(row.title)
                .font(.system(size: isChild ? 13 : 14, weight: !isChild && row.section == .needsYou ? .semibold : .regular))
                .foregroundStyle(isChild ? AnyShapeStyle(.secondary) : AnyShapeStyle(.primary))
                .lineLimit(1).truncationMode(.tail)
        }
    }

    /// Age, yellow when the row needs you and behind a green dot while it works; a snoozed row
    /// shows when it comes back instead.
    @ViewBuilder private var timeColumn: some View {
        let age = shortAge(row.lastActive)
        Group {
            if row.section == .snoozed && !isChild {
                Text(row.snooze.map { snoozeLabel($0) } ?? age).foregroundStyle(.secondary)
            } else if isChild ? row.state == .working : row.section == .working {
                HStack(spacing: 5) {
                    Circle().fill(Color.green).frame(width: 6, height: 6)
                    Text(age).foregroundStyle(.secondary)
                }
            } else if !isChild && row.section == .needsYou {
                Text(age).foregroundStyle(.yellow).fontWeight(.semibold)
            } else {
                Text(age).foregroundStyle(.secondary)
            }
        }
        .font(.system(size: 12))
    }

    private var line2: some View {
        var out = AttributedString(row.repo, attributes: repoAttributes(size: 13))
        if let statusSummary = row.displayStatusSummary {
            var summary = AttributeContainer(); summary.foregroundColor = .secondary
            out.append(AttributedString("  \(statusSummary)", attributes: summary))
        }
        return Text(out).font(.system(size: 13)).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var diff: some View {
        if row.diffAdded != nil || row.diffDeleted != nil {
            HStack(spacing: 4) {
                // Verbatim: a localized interpolation groups digits ("2 037").
                Text(verbatim: "+\(row.diffAdded ?? 0)").foregroundStyle(.green)
                Text(verbatim: "−\(row.diffDeleted ?? 0)").foregroundStyle(.red)
            }
            .font(.system(size: 10.5).monospacedDigit())
        }
    }

    private var rightColumn: some View {
        ZStack(alignment: .topTrailing) {
            VStack(alignment: .trailing, spacing: 0) {
                timeColumn.padding(.top, 2)
                if !isChild {
                    Spacer(minLength: 3)
                    diff
                }
            }
            .frame(maxHeight: .infinity, alignment: .top)
            .opacity(showActions ? 0 : 1)
            if hasActions {
                actions.opacity(showActions ? 1 : 0).allowsHitTesting(showActions)
            }
        }
    }

    private var actions: some View {
        HStack(spacing: 4) {
            if row.section == .snoozed {
                IconButton(systemName: "arrow.up.to.line", help: "Wake now", action: onWake)
            } else {
                Menu {
                    ForEach(SnoozePreset.available()) { preset in
                        Button(menuTitle(preset)) { onSnooze(preset.wake()) }
                    }
                } label: {
                    Image(systemName: "clock").font(.system(size: 12))
                }
                .menuStyle(.borderlessButton).menuIndicator(.hidden)
                .frame(width: 24, height: 24)
                .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.08)))
                .help("Snooze")
            }
            IconButton(systemName: "checkmark", help: "Mark done", action: onDone)
        }
    }

    private func menuTitle(_ preset: SnoozePreset) -> String {
        guard let wake = preset.wake() else { return preset.label }
        return "\(preset.label)    \(snoozeLabel(.until(wake)))"
    }

    /// A delegated child keeps its status summary folded until the owner opens it.
    @ViewBuilder private var childSummary: some View {
        if statusSummaryExpanded, let summary = row.displayStatusSummary {
            Text(summary).font(.system(size: 12)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private var statusSummaryDisclosure: some View {
        if row.statusSummaryStartsCollapsed, row.displayStatusSummary != nil {
            Button {
                if statusSummaryExpanded && !reduceMotion { screen.panel?.captureOutgoing() }
                statusSummaryExpanded.toggle()
            } label: {
                Image(systemName: statusSummaryExpanded ? (above ? "chevron.up" : "chevron.down") : "chevron.right")
                    .font(.system(size: 9)).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .frame(width: 10)
            .help(statusSummaryExpanded ? "Hide this delegated run's status summary" : "Show this delegated run's status summary")
        }
    }

    private func startEditing() {
        draft = row.title
        editing = true
        titleFocused = true
    }

    private func commit() {
        let t = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        // Empty clears the rename (AI titles resume); an unchanged title is a no-op.
        if t != row.title { onRename(t) }
    }
}

/// A row of the Chats and Scheduled tabs: icon, title, and age on line 1, then one line of what was
/// said. Waiting is bold with a yellow dot and age, as a session that needs the owner is.
struct ItemRow: View {
    enum Mark { case none, waiting, working }

    let icon: String
    let title: String
    let age: String
    let mark: Mark
    let line: String
    var failed = false
    var detail: String?
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: RowView.badgeGap) {
                Image(systemName: icon).font(.system(size: 13)).foregroundStyle(.secondary)
                    .frame(width: RowView.badgeSize, height: RowView.badgeSize)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(title)
                            .font(.system(size: 14, weight: mark == .waiting ? .semibold : .regular))
                            .frame(maxWidth: .infinity, alignment: .leading)
                        ItemAge(age: age, mark: mark)
                    }
                    if !line.isEmpty {
                        Text(line).font(.system(size: 13))
                            .foregroundStyle(failed ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
                    }
                    if let detail { Text(detail).font(.system(size: 12)).foregroundStyle(.tertiary) }
                }
                .lineLimit(1).truncationMode(.tail)
            }
            .padding(.vertical, 8).padding(.leading, SectionInset.text).padding(.trailing, SectionInset.edge)
            .background(RoundedRectangle(cornerRadius: 8).fill(hovering ? Color.primary.opacity(0.06) : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

/// An age behind its dot: yellow while it waits on the owner, green while it works.
struct ItemAge: View {
    let age: String
    let mark: ItemRow.Mark

    var body: some View {
        HStack(spacing: 5) {
            if mark != .none { Circle().fill(mark == .waiting ? Color.yellow : Color.green).frame(width: 6, height: 6) }
            Text(age).fontWeight(mark == .waiting ? .semibold : .regular)
                .foregroundStyle(mark == .waiting ? AnyShapeStyle(.yellow) : AnyShapeStyle(.secondary))
        }
        .font(.system(size: 12))
        .fixedSize()
        .accessibilityElement(children: .combine)
        .accessibilityValue(mark == .waiting ? "waiting on you" : mark == .working ? "working" : "")
    }
}

/// Who started a run from off this Mac: the caller's mark, at 60% of the harness logo, centered
/// on the logo's lower-right corner. A thin ring knocks the logo out around it, so the panel shows
/// between the two and both stay readable. A caller with no bundled mark gets a generic one. A
/// logo with no origin is left untouched.
struct OriginBadge: ViewModifier {
    let origin: String?
    let logoSize: CGFloat
    static let scale: CGFloat = 0.6
    static let ring: CGFloat = 1

    @ViewBuilder func body(content: Content) -> some View {
        if let origin {
            let mark = logoSize * Self.scale, outer = mark + 2 * Self.ring
            content
                .mask { CornerCutout(diameter: outer).fill(style: FillStyle(eoFill: true)) }
                .overlay(alignment: .bottomTrailing) {
                    Group {
                        if let m = AppBadge.mark(forOrigin: origin) {
                            Image(nsImage: m.image).renderingMode(m.template ? .template : .original)
                                .resizable().interpolation(.high)
                        } else {
                            Image(systemName: "globe").resizable()
                        }
                    }
                    .scaledToFit().frame(width: mark, height: mark)
                    .foregroundStyle(.white)
                    .offset(x: mark / 2, y: mark / 2)
                    .help("Started by \(origin)")
                }
        } else {
            content
        }
    }

    /// The logo's frame minus a circle centered on its lower-right corner.
    private struct CornerCutout: Shape {
        let diameter: CGFloat

        func path(in rect: CGRect) -> Path {
            var path = Path(rect)
            path.addEllipse(in: CGRect(x: rect.maxX - diameter / 2, y: rect.maxY - diameter / 2, width: diameter, height: diameter))
            return path
        }
    }
}

/// A 24pt icon button, the mock's hover action.
struct IconButton: View {
    let systemName: String
    let help: String
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName).font(.system(size: 12, weight: .semibold))
                .frame(width: 24, height: 24)
                .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(hovering ? 0.18 : 0.08)))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(hovering ? .primary : .secondary)
        .onHover { hovering = $0 }
        .help(help)
    }
}

/// The origin line's app tag: the tool's real logo (a background-free mark rendered from the
/// brand SVG, bundled in Resources/), app name on hover — every app in the canonical
/// vocabulary (see detectUi in the scan skill) has one. Claude and Codex marks cover all
/// their variants (CLI / App / SDK). Monochrome marks render as templates so they tint to the
/// current foreground in light and dark; color marks (Claude's terracotta, Antigravity's
/// arch, PostHog's hedgehog) keep their brand colors. An unrecognized app falls back to the
/// plain text tag.
struct AppBadge: View {
    let app: String
    var size: CGFloat = 11
    /// Who started the run, worn as a corner badge on the mark.
    var origin: String? = nil

    /// resource name + whether it's a monochrome template mark (tinted) vs a full-color mark.
    private static let logos: [(prefix: String, resource: String, template: Bool)] = [
        ("Claude", "claude", false),
        ("Codex", "codex", true),
        ("Conductor", "conductor", true),
        ("Cursor", "cursor", true),
        ("Superset", "superset", true),
        ("PostHog", "posthog", false),
        ("Antigravity", "antigravity", false),
        ("Grok", "grok", true),
        ("opencode", "opencode", true),
        ("pi", "pi", true),
        ("Owner Operator", "owner-operator", true),
    ]
    private static var cache: [String: (image: NSImage, template: Bool)] = [:]

    /// The tool's mark, point-sized to ride beside 11-13pt text (the hi-res rep keeps it crisp
    /// on retina). Shared by the badge and the inline `Text` uses (calm line, ticker).
    static func mark(for app: String) -> (image: NSImage, template: Bool)? {
        guard let hit = logos.first(where: { app.lowercased().hasPrefix($0.prefix.lowercased()) }) else { return nil }
        return mark(resource: hit.resource, template: hit.template)
    }

    /// A delegation origin is free-form. An origin that is an app of its own (`grok-bot`) wears
    /// that app's mark; any other matches a tool's mark by resource name. The Grok Bot mark ships
    /// a hand-hinted 11px rep so its eye cutouts stay crisp on a non-Retina display.
    static func mark(forOrigin origin: String) -> (image: NSImage, template: Bool)? {
        let name = origin.lowercased()
        if name == "grok-bot" { return mark(resource: "grok-bot", template: true) }
        if name == "oo-widget-chat" { return mark(for: "Owner Operator") }
        return logos.first(where: { name.hasPrefix($0.resource) }).flatMap { mark(for: $0.prefix) }
    }

    private static func mark(resource: String, template: Bool) -> (image: NSImage, template: Bool)? {
        if let m = cache[resource] { return m }
        guard let img = Bundle.module.image(forResource: resource) else { return nil }
        img.size = NSSize(width: 11, height: 11)
        let m = (img, template)
        cache[resource] = m
        return m
    }

    /// The mark as a `Text`-inline image, nudged down to sit optically centered on the line.
    static func textMark(for app: String) -> Text? {
        guard let m = mark(for: app) else { return nil }
        return Text(Image(nsImage: m.image).renderingMode(m.template ? .template : .original))
            .foregroundColor(.secondary) // tints template marks; full-color marks ignore it
            .baselineOffset(-2)
    }

    @State private var hovering = false

    var body: some View {
        // The mark alone carries the tag; hovering reveals the name as an OVERLAY floating to
        // the mark's left (inline .help() tooltips don't show reliably in a nonactivating
        // panel). An overlay takes no layout space, so hovering moves nothing — the mark and
        // every neighbor stay put.
        if let m = Self.mark(for: app) {
            Image(nsImage: m.image)
                .renderingMode(m.template ? .template : .original)
                .resizable().interpolation(.high).scaledToFit()
                .frame(width: size, height: size)
                .foregroundStyle(.secondary) // tints template marks; full-color marks ignore it
                .modifier(OriginBadge(origin: origin, logoSize: size))
                .onHover { hovering = $0 }
                .overlay(alignment: .trailing) {
                    if hovering {
                        Text(app).foregroundStyle(.secondary).font(.system(size: 10))
                            .padding(.horizontal, 4).padding(.vertical, 1)
                            .background(RoundedRectangle(cornerRadius: 3).fill(.background))
                            .fixedSize()
                            .offset(x: -(size + 3)) // float just left of the mark
                            .allowsHitTesting(false)
                    }
                }
        } else {
            Text(app).foregroundStyle(.tertiary).font(.system(size: 10))
        }
    }
}
