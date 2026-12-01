// The panel's one-off ask: a question to a fresh Operator session and its final answer, nothing
// between. While the Operator works, the panel shows only that it is working and for how long;
// the transcript keeps every tool call for anyone who wants them.

import SwiftUI

struct AskView: View {
    @EnvironmentObject var client: DaemonClient
    @EnvironmentObject var panelScreen: PanelScreen
    @State private var draft = ""
    @FocusState private var focused: Bool

    private var pending: Bool { client.ask?.isPending == true }
    private var canSend: Bool { !pending && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        VStack(spacing: 0) {
            if let ask = client.ask {
                ScrollView {
                    AskExchange(ask: ask).padding(.horizontal, 14).padding(.vertical, 12)
                }
                .frame(maxHeight: panelScreen.visibleHeight * 0.6)
                Divider()
            }
            composer
        }
        .onAppear { focused = true }
    }

    /// Docked under the exchange, as a phone chat docks it above the keyboard. Return sends,
    /// Option-Return breaks the line.
    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField("Ask Owner Operator", text: $draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .lineLimit(1...6)
                .focused($focused)
                .onSubmit(send)
                .padding(.vertical, 4)
            if pending {
                IconButton(systemName: "stop.fill", help: "Stop the Operator") {
                    if let prompt = client.stopAsk() { draft = prompt }
                }
            } else {
                IconButton(systemName: "arrow.up", help: "Send", action: send)
                    .disabled(!canSend)
                    .opacity(canSend ? 1 : 0.4)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private func send() {
        guard canSend else { return }
        client.send(draft)
        draft = ""
    }
}

/// The question as the owner's bubble on the right, then the answer unboxed at full width.
struct AskExchange: View {
    let ask: Ask

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(ask.prompt)
                .font(.system(size: 13))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 10).padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.white.opacity(0.12)))
                .padding(.leading, 56)
                .frame(maxWidth: .infinity, alignment: .trailing)
            switch ask.reply {
            case .pending:
                AskWorking(since: ask.sent)
            case .answered(let text):
                Text(answerMarkdown(text))
                    .font(.system(size: 13))
                    .lineSpacing(2)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            case .failed(let message):
                Label(message, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(.yellow)
            }
        }
    }
}

/// The working row's green dot and an elapsed count, so a long turn reads as alive, not stuck.
struct AskWorking: View {
    let since: Date

    var body: some View {
        TimelineView(.periodic(from: since, by: 1)) { context in
            HStack(spacing: 6) {
                Circle().fill(Color.green).frame(width: 6, height: 6)
                Text(verbatim: "Working · \(elapsed(context.date))").foregroundStyle(.secondary)
            }
            .font(.system(size: 12))
        }
    }

    private func elapsed(_ now: Date) -> String {
        let seconds = max(0, Int(now.timeIntervalSince(since)))
        return seconds < 60 ? "\(seconds)s" : "\(seconds / 60)m \(seconds % 60)s"
    }
}

/// Bold, code, and links render; block syntax stays as written, line breaks kept.
func answerMarkdown(_ text: String) -> AttributedString {
    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
    return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
}
