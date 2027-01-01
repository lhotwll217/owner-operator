// The Scheduled tab: one row per schedule with its latest result, the runs before it behind a
// disclosure, and one run in full with a composer that asks about it in a new chat.

import SwiftUI

struct ScheduleList: View {
    @EnvironmentObject var client: DaemonClient
    let onOpen: (String) -> Void
    /// The schedule whose earlier runs show.
    @Binding var unfolded: String?

    var body: some View {
        if client.schedules.isEmpty {
            Text("No schedules yet").font(.system(size: 12)).foregroundStyle(.secondary)
                .padding(.leading, SectionInset.text).padding(.vertical, 12)
        }
        VStack(spacing: 0) {
            ForEach(client.schedules) { schedule in
                ScheduleItem(schedule: schedule, onOpen: onOpen, unfolded: Binding(
                    get: { unfolded == schedule.id },
                    set: { unfolded = $0 ? schedule.id : nil }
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
    let schedule: ScheduleRow
    let onOpen: (String) -> Void
    @Binding var unfolded: Bool

    private var latest: ScheduleRunRow? { schedule.runs.first }
    private var running: Bool { latest?.status == .running }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            TimelineView(.periodic(from: .now, by: running ? 1 : 60)) { context in
                ItemRow(icon: "calendar", title: schedule.name, age: latest.map(age) ?? "",
                        mark: schedule.waiting ? .waiting : running ? .working : .none,
                        line: latest.map { runLine($0, now: context.date) } ?? "Has not run yet",
                        failed: latest?.failed == true,
                        detail: cadenceLabel(schedule, now: context.date)) {
                    if let latest { onOpen(latest.id) }
                }
            }
            .overlay(alignment: .topLeading) {
                if schedule.runs.count > 1 { disclosure }
            }
            if unfolded {
                VStack(spacing: 0) {
                    ForEach(schedule.runs.dropFirst()) { run in
                        PastRunRow(run: run, age: age(run)) { onOpen(run.id) }
                    }
                }
                .padding(.bottom, 6)
            }
        }
    }

    private var disclosure: some View {
        Button { withAnimation(.easeInOut(duration: 0.2)) { unfolded.toggle() } } label: {
            Image(systemName: "chevron.right").font(.system(size: 10, weight: .bold)).foregroundStyle(.tertiary)
                .rotationEffect(.degrees(unfolded ? 90 : 0))
                .frame(width: SectionInset.text, height: 34)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(unfolded ? "Hide earlier runs" : "Show earlier runs")
        .accessibilityLabel("Earlier runs of \(schedule.name)")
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
    @EnvironmentObject var client: DaemonClient
    let schedule: ScheduleRow
    let run: ScheduleRunRow
    let maxHeight: CGFloat
    let onBack: () -> Void
    /// The chat that now holds the question.
    let onAsked: (String) -> Void
    @State private var loadFailed = false
    @State private var composerFocused = false

    var body: some View {
        VStack(spacing: 0) {
            PanelNavBar(title: schedule.name, backHelp: "All schedules", onBack: onBack) { EmptyView() }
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
            .frame(maxHeight: maxHeight - PanelNavBar<EmptyView>.height - 24 - Composer.height)
            Composer(draft: DaemonClient.runDraft(run.id), placeholder: "Ask about this run in a new chat", focused: $composerFocused,
                     canSend: client.online) {
                if let chat = client.askAboutRun(run.id) { onAsked(chat) }
            }
        }
        // A run opened while it was going is read again once it ends.
        .task(id: run.status) {
            guard run.status != .running else { return client.markRunSeen(run.id) }
            while !Task.isCancelled {
                if await client.loadRun(run.id) { return client.markRunSeen(run.id) }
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
        } else {
            Text(loadFailed ? "Couldn't load this run. Retrying…" : "Loading run…").font(.system(size: 14)).foregroundStyle(.secondary)
        }
    }
}
