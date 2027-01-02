// The Scheduled tab: one row per schedule with its latest result, the runs before it behind a
// disclosure, and one run in full with a composer that asks about it in a new chat.

import SwiftUI

struct ScheduleList: View {
    @EnvironmentObject var client: DaemonClient
    let onOpen: (String) -> Void
    /// The schedules whose other runs show.
    @Binding var unfolded: Set<String>

    var body: some View {
        if client.schedules.isEmpty {
            Text(client.schedulesLoaded ? "No schedules yet" : "Couldn't load schedules").font(.system(size: 12)).foregroundStyle(.secondary)
                .padding(.leading, SectionInset.text).padding(.vertical, 12)
        }
        VStack(spacing: 0) {
            ForEach(client.schedules) { schedule in
                ScheduleItem(schedule: schedule, onOpen: onOpen, unfolded: Binding(
                    get: { unfolded.contains(schedule.id) },
                    set: { open in
                        if open { unfolded.insert(schedule.id) }
                        else { unfolded.remove(schedule.id) }
                    }
                ))
                .overlay(alignment: .top) {
                    if schedule.id != client.schedules.first?.id {
                        Divider().padding(.leading, RowView.titleInset).padding(.trailing, SectionInset.edge)
                    }
                }
            }
        }
        .padding(.top, 6)
    }
}

private struct ScheduleItem: View {
    @Environment(\.panelAbove) private var above
    let schedule: ScheduleRow
    let onOpen: (String) -> Void
    @Binding var unfolded: Bool

    private var headline: ScheduleRunRow? { schedule.headline }
    private var running: Bool { headline?.status == .running }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if above { otherRuns }
            TimelineView(.periodic(from: .now, by: running ? 1 : 60)) { context in
                ItemRow(icon: "calendar", title: schedule.name, age: headline.map(age) ?? "",
                        mark: schedule.waiting ? .waiting : running ? .working : .none,
                        line: headline.map { runLine($0, now: context.date) } ?? "Has not run yet",
                        failed: headline?.failed == true,
                        detail: cadenceLabel(schedule, now: context.date)) {
                    if let headline { onOpen(headline.id) }
                }
            }
            .overlay(alignment: .topLeading) {
                if schedule.runs.count > 1 { disclosure }
            }
            if !above { otherRuns }
        }
    }

    @ViewBuilder private var otherRuns: some View {
        if unfolded {
            VStack(spacing: 0) {
                ForEach(schedule.runs.filter { $0.id != headline?.id }) { run in
                    PastRunRow(run: run, age: age(run)) { onOpen(run.id) }
                }
            }
            .padding(.bottom, 6)
        }
    }

    private var disclosure: some View {
        Button { unfolded.toggle() } label: {
            Image(systemName: "chevron.right").font(.system(size: 10, weight: .bold)).foregroundStyle(.tertiary)
                .rotationEffect(.degrees(unfolded ? (above ? -90 : 90) : 0))
                .frame(width: SectionInset.text, height: 34)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(unfolded ? "Hide other runs" : "Show other runs")
        .accessibilityLabel("Other runs of \(schedule.name)")
    }

    private func age(_ run: ScheduleRunRow) -> String { chatAge(run.finishedAt ?? run.startedAt) }
}

private struct PastRunRow: View {
    let run: ScheduleRunRow
    let age: String
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(runLine(run)).font(.system(size: 13))
                    .foregroundStyle(run.failed ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
                    .lineLimit(1).truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                ItemAge(age: age, mark: run.unread ? .waiting : .none)
            }
            .padding(.vertical, 5).padding(.leading, RowView.titleInset).padding(.trailing, SectionInset.edge)
            .background(RoundedRectangle(cornerRadius: 8).fill(hovering ? Color.primary.opacity(0.06) : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

/// One run: when it runs and how it went, everything it printed, and a question about it.
struct RunPanel: View {
    @Environment(\.detailVisible) private var detailVisible
    @EnvironmentObject var client: DaemonClient
    let visit: PanelVisit
    let schedule: ScheduleRow
    let run: ScheduleRunRow
    let onBack: () -> Void
    /// The chat that now holds the question.
    let onAsked: (String) -> Void
    @State private var loadFailed = false
    @State private var composerFocused = true
    @State private var position: ScrollPosition

    init(visit: PanelVisit, schedule: ScheduleRow, run: ScheduleRunRow, onBack: @escaping () -> Void, onAsked: @escaping (String) -> Void) {
        self.visit = visit
        self.schedule = schedule
        self.run = run
        self.onBack = onBack
        self.onAsked = onAsked
        _position = State(initialValue: ScrollPosition(y: visit.runOffset))
    }

    @Environment(\.panelAbove) private var above

    private var navigation: some View {
        PanelNavBar(title: schedule.name, backHelp: "All schedules", onBack: onBack) { EmptyView() }
    }

    var body: some View {
        VStack(spacing: 0) {
            if !above { navigation }
            HStack(spacing: 6) {
                Text(cadenceLabel(schedule)).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                outcome
            }
            .font(.system(size: 12)).foregroundStyle(.secondary)
            .padding(.bottom, 8)
            .overlay(alignment: .bottom) { Divider() }
            .padding(.horizontal, 14)
            ScrollView {
                result
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14).padding(.vertical, 10)
            }
            .frame(minHeight: 40)
            .defaultScrollAnchor(above ? .bottom : .top, for: .alignment)
            .scrollPosition($position)
            .onScrollGeometryChange(for: CGFloat.self, of: { $0.contentOffset.y }) { _, offset in visit.runOffset = offset }
            Composer(visit: visit, draft: DaemonClient.runDraft(run.id), placeholder: "Ask about this run in a new chat", focused: $composerFocused,
                     canSend: client.online) {
                if let chat = client.askAboutRun(run.id) { onAsked(chat) }
            }
            if above { navigation }
        }
        // A run opened while it was going is read again once it ends.
        .task(id: run.status) {
            guard run.status != .running else { return }
            while !Task.isCancelled {
                if await client.loadRun(run.id) { return }
                guard !Task.isCancelled else { return }
                loadFailed = true
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    @ViewBuilder private var outcome: some View {
        let age = chatAge(run.finishedAt)
        let ago = age == "now" ? "just now" : "\(age) ago"
        switch run.status {
        case .running:
            Circle().fill(.green).frame(width: 6, height: 6)
            Text("Running now").fixedSize()
        case .completed: Text("Completed \(ago)").fixedSize()
        case .failed: Text("\(Text("Failed").foregroundStyle(.red)) \(ago)").fixedSize()
        case .interrupted: Text("\(Text("Cut off").foregroundStyle(.red)) \(ago)").fixedSize()
        }
    }

    @ViewBuilder private var result: some View {
        if run.status == .running {
            Text("This run is still going. Its result appears here when it finishes.").font(.system(size: 14)).foregroundStyle(.secondary)
        } else if let detail = client.runDetails[run.id] {
            let output = detail.output(failed: run.failed)
            VStack(alignment: .leading, spacing: 10) {
                if run.failed { Text(runFailure(run)).font(.system(size: 14)) }
                if output.isEmpty {
                    if !run.failed { Text("No output").font(.system(size: 14)).foregroundStyle(.secondary) }
                } else if schedule.isCommand {
                    Text(verbatim: output).font(.system(size: 12, design: .monospaced))
                } else {
                    ReplyText(reply: output).font(.system(size: 14)).lineSpacing(3)
                }
            }
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .overlay(alignment: .topLeading) { if detailVisible { seenMark } }
        } else {
            Text(loadFailed ? "Couldn't load this run. Retrying…" : "Loading run…").font(.system(size: 14)).foregroundStyle(.secondary)
        }
    }

    /// Marks the run seen once the start of its output is in view.
    private var seenMark: some View {
        Color.clear.frame(width: 1, height: 1)
            .onScrollVisibilityChange(threshold: 1) { visible in
                if visible { client.markRunSeen(run.id) }
            }
            .allowsHitTesting(false)
    }
}
