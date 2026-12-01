// The widget's one-off ask: what the owner sees from sending a question to the answer, a failure,
// or a stop.

import Testing
import Foundation
@testable import oo_widget

private actor StubOperator {
    private(set) var prompts: [String] = []
    private var held: CheckedContinuation<String, Error>?

    func answer(_ prompt: String) async throws -> String {
        prompts.append(prompt)
        switch prompt {
        case "fail": throw DaemonClient.AskFailure(message: "model turn stopped with an error")
        case "drop": throw URLError(.networkConnectionLost)
        case "slow": throw URLError(.timedOut)
        case "empty": return ""
        case "hold": return try await withCheckedThrowingContinuation { held = $0 }
        default: return "answer to \(prompt)"
        }
    }

    func isHolding() -> Bool { held != nil }
    func release(_ text: String) {
        held?.resume(returning: text)
        held = nil
    }
}

@MainActor
@Suite("ask")
struct AskTests {
    private func client(_ stub: StubOperator, online: Bool = true) -> DaemonClient {
        DaemonClient(
            discover: { online ? DaemonClient.Discovery(port: 47711, authToken: "test") : nil },
            fetchData: { _, _ in throw URLError(.badURL) },
            postData: { _, _, _ in },
            askOperator: { prompt, _ in try await stub.answer(prompt) }
        )
    }

    private func settled(_ client: DaemonClient) async {
        for _ in 0..<200 where client.ask?.isPending == true { try? await Task.sleep(nanoseconds: 5_000_000) }
    }

    @Test func anAskShowsOnlyTheFinalAnswer() async {
        let stub = StubOperator()
        let client = client(stub)
        client.send("  what needs me?\n")
        #expect(client.ask?.prompt == "what needs me?")
        #expect(client.ask?.reply == .pending, "the question shows at once, working")
        await settled(client)
        #expect(client.ask?.reply == .answered("answer to what needs me?"))
        #expect(await stub.prompts == ["what needs me?"])
    }

    @Test func aBlankAskSendsNothing() async {
        let stub = StubOperator()
        let client = client(stub)
        client.send(" \n ")
        #expect(client.ask == nil)
        #expect(await stub.prompts.isEmpty)
    }

    @Test func failuresSayWhy() async {
        let stub = StubOperator()
        let client = client(stub)
        for (prompt, reason) in [
            ("fail", "model turn stopped with an error"),
            ("drop", "Lost the daemon before it answered"),
            ("empty", "The Operator ended without an answer"),
            ("slow", "The Operator ran a full day without answering"),
        ] {
            client.send(prompt)
            await settled(client)
            #expect(client.ask?.reply == .failed(reason), "\(prompt) reports \(reason)")
        }
        let offline = self.client(stub, online: false)
        offline.send("anything")
        await settled(offline)
        #expect(offline.ask?.reply == .failed("Daemon offline"))
    }

    @Test func oneAskAtATimeAndStopClearsIt() async throws {
        let stub = StubOperator()
        let client = client(stub)
        client.send("hold")
        for _ in 0..<200 where !(await stub.isHolding()) { try await Task.sleep(nanoseconds: 5_000_000) }
        client.send("second")
        #expect(client.ask?.prompt == "hold", "a second ask waits for the first")
        #expect(client.stopAsk() == "hold", "stop hands the question back for editing")
        #expect(client.ask == nil, "stop clears the exchange")
        await stub.release("late answer")
        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(client.ask == nil, "a stopped ask's late answer never shows")
        #expect(await stub.prompts == ["hold"])
    }

    @Test func markdownKeepsInlineStyleAndLineBreaks() {
        let rendered = answerMarkdown("**Two** need you:\n- `oo` row\n## Later")
        #expect(String(rendered.characters) == "Two need you:\n- oo row\n## Later")
    }
}
