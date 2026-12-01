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

    private func ask(_ client: DaemonClient, _ text: String) {
        client.askDraft = text
        client.sendDraft()
    }

    private func settled(_ client: DaemonClient) async {
        for _ in 0..<200 where client.ask?.isPending == true { try? await Task.sleep(nanoseconds: 5_000_000) }
    }

    @Test func anAskShowsOnlyTheFinalAnswer() async {
        let stub = StubOperator()
        let client = client(stub)
        ask(client, "  what needs me?\n")
        #expect(client.ask?.prompt == "what needs me?")
        #expect(client.askDraft.isEmpty, "a sent question leaves the composer")
        #expect(client.ask?.reply == .pending, "the question shows at once, working")
        await settled(client)
        #expect(client.ask?.reply == .answered("answer to what needs me?"))
        #expect(await stub.prompts == ["what needs me?"])
    }

    @Test func aBlankAskSendsNothing() async {
        let stub = StubOperator()
        let client = client(stub)
        ask(client, " \n ")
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
            ask(client, prompt)
            await settled(client)
            #expect(client.ask?.reply == .failed(reason), "\(prompt) reports \(reason)")
            #expect(client.askDraft == prompt, "a failed question returns to the composer to retry")
            client.askDraft = ""
        }
        let offline = self.client(stub, online: false)
        ask(offline, "anything")
        await settled(offline)
        #expect(offline.ask?.reply == .failed("Daemon offline"))
    }

    @Test func oneAskAtATimeAndStopClearsIt() async throws {
        let stub = StubOperator()
        let client = client(stub)
        ask(client, "hold")
        for _ in 0..<200 where !(await stub.isHolding()) { try await Task.sleep(nanoseconds: 5_000_000) }
        ask(client, "second")
        #expect(client.ask?.prompt == "hold", "a second ask waits for the first")
        #expect(client.askDraft == "second", "a question typed while one runs stays in the composer")
        client.stopAsk()
        #expect(client.askDraft == "second", "stop keeps what the owner typed meanwhile")
        #expect(client.ask == nil, "stop clears the exchange")
        await stub.release("late answer")
        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(client.ask == nil, "a stopped ask's late answer never shows")
        #expect(await stub.prompts == ["hold"])
    }

    @Test func stopHandsTheQuestionBackToAnEmptyComposer() async throws {
        let stub = StubOperator()
        let client = client(stub)
        ask(client, "hold")
        for _ in 0..<200 where !(await stub.isHolding()) { try await Task.sleep(nanoseconds: 5_000_000) }
        client.stopAsk()
        #expect(client.askDraft == "hold", "stop puts the question back for editing")
        await stub.release("late answer")
    }

    @Test func markdownKeepsInlineStyleAndLineBreaks() {
        let rendered = answerMarkdown("**Two** need you:\n- `oo` row\n## Later")
        #expect(String(rendered.characters) == "Two need you:\n- oo row\n## Later")
    }
}
