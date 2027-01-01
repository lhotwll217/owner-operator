// TEMPORARY: renders the panel with sample data so its layout can be checked off a Mac.
import AppKit
import SwiftUI
import Testing
import Foundation
@testable import oo_widget

@Suite("shots", .serialized)
@MainActor
struct ShotTests {
    private func at(_ minutesAgo: Double) -> String { isoString(Date().addingTimeInterval(-minutesAgo * 60)) }

    @Test func shots() async throws {
        guard let out = ProcessInfo.processInfo.environment["SHOTS"] else { return }
        try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
        let stub = StubChatGateway()
        func session(_ id: String, _ app: String, _ repo: String, _ topic: String, _ summary: String, _ section: String, _ age: String, _ since: Double, _ add: Int?, _ del: Int?) -> String {
            #"{"id":"\#(id)","source":"x","repo":"\#(repo)","app":"\#(app)","topic":"\#(topic)","statusSummary":"\#(summary)","state":"\#(section == "snoozed" ? "idle" : section)","section":"\#(section)","depth":0,"lastActive":"\#(age)","lastActiveAt":"\#(at(since))","createdAt":"\#(at(since))","lastMessageAt":"\#(at(since))","stateSince":"\#(at(since))"\#(add.map { ",\"diffAdded\":\($0),\"diffDeleted\":\(del!)" } ?? "")\#(section == "snoozed" ? #","snooze":{"kind":"next-message"}"# : "")}"#
        }
        await stub.set(sessions: "[" + [
            session("a", "Claude Code", "storefront", "Fix checkout retry", "Asks whether to keep the old webhook or drop it with this change", "needs-you", "4 minutes ago", 4, 84, 12),
            session("b", "Codex", "owner-operator", "Search coverage audit", "Finished. Two sources need a decision before the next index run", "needs-you", "31 minutes ago", 31, 210, 46),
            session("c", "Codex", "owner-operator", "Nest delegated children", "Running integration tests", "working", "2 minutes ago", 2, 37, 5),
            session("d", "Claude Code", "website", "Release notes draft", "Draft is complete", "idle", "3 hours ago", 180, 61, 0),
            session("e", "Owner Operator", "owner-operator", "Compare worktree plans", "Compared both plans and recommended the smaller one", "idle", "4 hours ago", 240, nil, nil),
            session("f", "Claude Code", "storefront", "Upgrade Node", "Waiting for the next release", "snoozed", "1 day ago", 1500, nil, nil),
        ].joined(separator: ",") + "]")
        func chat(_ id: String, _ title: String, _ preview: String, _ age: Double, _ unread: Bool) -> String {
            #"{"id":"\#(id)","title":"\#(title)","preview":"\#(preview)","unread":\#(unread),"lastMessageAt":"\#(at(age))","lastReplyAt":"\#(at(age))","createdAt":"\#(at(age))","lastTurnState":"completed"}"#
        }
        await stub.set(chats: "[" + [
            chat("c1", "Plan the worktree fix", "Which of the two should I start?", 1, true),
            chat("c2", "What changed overnight?", "Three sessions finished, one is blocked.", 3, false),
            chat("c3", "Codex allowance", "62% used, resets Friday.", 5, false),
            chat("c4", "Compare embeddings servers", "The local one is enough for now.", 1500, true),
            chat("c5", "Draft the release post", "Draft below.", 2900, true),
            chat("c6", "Old branch cleanup", "Eleven branches are merged.", 5800, false),
        ].joined(separator: ",") + "]")
        await stub.set(transcript: #"{"chatId":"c1","activeTurnId":null,"turns":[{"turnId":"t0","question":"How do we stop two runs sharing a checkout?","answer":"There are two ways. Give every run its own worktree, or refuse a second run in the same checkout. Refusing is smaller. Which of the two should I start?","state":"completed","replyAt":"\#(at(12))"}]}"#)
        func job(_ id: String, _ name: String, _ trigger: String, _ next: Double) -> String {
            #"{"id":"\#(id)","name":"\#(name)","enabled":true,"trigger":\#(trigger),"payload":{"kind":"prompt"},"nextRunAt":"\#(at(-next))"}"#
        }
        func run(_ id: String, _ job: String, _ status: String, _ age: Double, _ preview: String?, _ error: String?, _ unread: Bool) -> String {
            #"{"id":"\#(id)","scheduleId":"\#(job)","status":"\#(status)","startedAt":"\#(at(age + 0.6))","finishedAt":\#(status == "running" ? "null" : "\"\(at(age))\""),"preview":\#(preview.map { "\"\($0)\"" } ?? "null"),"error":\#(error.map { "\"\($0)\"" } ?? "null"),"unread":\#(unread)}"#
        }
        await stub.set(schedules: "[" + [
            job("s1", "Check CI on main", #"{"kind":"every","everyMs":7200000,"anchorMs":0}"#, 40),
            job("s2", "Morning summary", #"{"kind":"cron","expression":"45 8 * * 1-5","timeZone":"\#(TimeZone.current.identifier)"}"#, 4000),
            job("s3", "Dependency scan", #"{"kind":"cron","expression":"10 18 * * 0","timeZone":"\#(TimeZone.current.identifier)"}"#, 3000),
            job("s4", "Triage new issues", #"{"kind":"every","everyMs":14400000,"anchorMs":0}"#, 240),
        ].joined(separator: ",") + "]", runs: "[" + [
            run("r6", "s4", "running", 0, nil, nil, false), run("r7", "s4", "completed", 240, "One new issue, labeled bug", nil, false),
            run("r1", "s1", "failed", 60, nil, "timed out after 300s", true), run("r2", "s1", "completed", 180, "All checks green", nil, false), run("r0", "s1", "failed", 300, nil, "process exited 1", false),
            run("r3", "s2", "completed", 300, "Two sessions need a decision", nil, true), run("r5", "s3", "completed", 7200, "No new advisories", nil, false),
        ].joined(separator: ",") + "]")
        await stub.set(runDetail: #"{"id":"r3","stdoutTail":"**Two sessions** need a decision: the checkout retry and the search audit. Nothing else moved overnight.","stderrTail":null}"#)
        let client = ChatTests().client(stub)
        await client.refresh()
        let screen = PanelScreen(); screen.visibleHeight = 1000

        func shot(_ name: String, _ nav: PanelNav, _ act: ((NativeChatWindow) async -> Void)? = nil) async throws {
            let window = NativeChatWindow(WidgetRoot(nav: nav).environmentObject(client).environmentObject(screen), fit: true)
            window.backgroundColor = NSColor(red: 0.11, green: 0.12, blue: 0.13, alpha: 1)
            await window.settle()
            if let act { await act(window); await window.settle() }
            let view = window.contentView!
            let scale = 2
            let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(view.bounds.width) * scale, pixelsHigh: Int(view.bounds.height) * scale, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
            image.size = view.bounds.size
            view.cacheDisplay(in: view.bounds, to: image)
            try image.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).png"))
            print("SHOT \(name) \(view.bounds.size)")
            window.close()
        }
        func nav(_ change: (inout PanelNav) -> Void) -> PanelNav { var nav = PanelNav(); change(&nav); return nav }
        try await shot("1-bar", PanelNav())
        try await shot("2-sessions", nav { $0.show(.sessions) })
        try await shot("3-chats", nav { $0.show(.chats) })
        try await shot("4-scheduled", nav { $0.show(.scheduled) })
        try await shot("5-scheduled-open", nav { $0.show(.scheduled) }) { $0.click(x: 18, top: 44 + 36 + 6 + 74 + 17) }
        try await shot("6-chats-earlier", nav { $0.show(.chats) }) { $0.click(x: 100, top: $0.frame.height - 24) }
        try await shot("7-run", nav { $0.openRun("r3") })
        try await shot("8-chat", nav { $0.openChat("c1") })
        try await shot("9-new-chat", nav { $0.openChat(client.newChat()) })
        let asked = client.newChat()
        client.drafts[asked] = "Which sessions need me?"
        client.sendDraft(asked)
        try await shot("a-replying", nav { $0.openChat(asked) })
        try await shot("b-chats-replying", nav { $0.show(.chats) })
    }
}
