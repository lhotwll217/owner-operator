// Tests for leaving an open chat and coming back: what its thread shows on every frame of the
// return, read from the pixels it drew, driven through the whole widget in a real window.

import AppKit
import SwiftUI
import Testing
import Foundation
@testable import oo_widget

@Suite("chat continuity", .serialized)
@MainActor
struct ChatContinuityTests {
    enum Absence: CaseIterable { case settled, reversed, collapsed }
    enum Meanwhile { case grows, anotherReply, earlierReplyChanges }
    enum Progress { case pending, streaming, streamsMeanwhile, finishesMeanwhile }

    private static let replyAt = "2026-12-01T10:02:00.000Z", laterReplyAt = "2026-12-01T10:03:00.000Z"
    /// The thread from its top to the end of a just-sent question: the sliver of the previous turn and the bubble.
    private static let questionStrip = 0..<79
    /// Three numbered lines of a reply, which appear nowhere else.
    private static let passageStrip = 100..<160

    /// The widget with a long saved reply open, and the Gateway's side of the turn asked next.
    @MainActor
    private final class Scene {
        let stub = StubChatGateway()
        let client: DaemonClient
        let window: NativeChatWindow
        private let stream: AsyncThrowingStream<(seq: Int, event: ChatTurnEvent), Error>.Continuation
        private var seq = 0
        private var saved = [Scene.turn("a", "First question", Scene.lines("Alpha", 40))]

        init() async throws {
            let (events, stream) = AsyncThrowingStream<(seq: Int, event: ChatTurnEvent), Error>.makeStream()
            self.stream = stream
            client = ChatTests().client(stub, turnEvents: { _, _, _ in events })
            await stub.set(transcript: Scene.transcript(saved))
            await stub.set(chats: Scene.chats(lastReplyAt: nil))
            await client.refresh()
            let screen = PanelScreen()
            screen.visibleHeight = 900
            var nav = PanelNav()
            nav.openChat("c0")
            window = NativeChatWindow(WidgetRoot(nav: nav).environmentObject(client).environmentObject(screen), fit: true)
            await settle()
        }

        static let tabTop: CGFloat = 44 + 17, sessionsTab: CGFloat = 80, chatsTab: CGFloat = 220, chevron: CGFloat = 422

        static func lines(_ name: String, _ count: Int) -> String {
            (1...count).map { "\(name) line \($0)" }.joined(separator: "\n")
        }

        static func turn(_ id: String, _ question: String, _ answer: String, replyAt: String? = nil) -> [String: Any] {
            var turn: [String: Any] = ["turnId": id, "question": question, "answer": answer, "state": "completed"]
            turn["replyAt"] = replyAt
            return turn
        }

        static func transcript(_ turns: [[String: Any]]) -> String {
            String(decoding: try! JSONSerialization.data(withJSONObject: ["chatId": "c0", "turns": turns]), as: UTF8.self)
        }

        func close() {
            stream.finish()
            window.close()
        }

        /// Lets SwiftUI draw, and the window take its size.
        func settle() async {
            for _ in 0..<2 {
                try? await Task.sleep(for: .milliseconds(60))
                window.fit()
            }
        }

        func openFromList() { window.click(x: 200, top: 44 + 36 + 6 + 33 + 32 + 20) }

        /// The chat's row in the list, unread once it has a dated reply.
        private static func chats(lastReplyAt: String?) -> String {
            let reply = lastReplyAt.map { #","unread":true,"lastReplyAt":"\#($0)""# } ?? ""
            return #"[{"id":"c0","title":"Chat","lastMessageAt":"\#(isoString(Date()))"\#(reply)}]"#
        }

        func ask() async {
            window.press("Q", code: 12)
            window.press("\r", code: 36)
            await ChatTests().until { client.chatTurns["c0"]?.last?.turnId == "t1" }
            await settle()
        }

        func say(_ text: String) async {
            seq += 1
            let before = client.chatTurns["c0"]?.last?.reply
            stream.yield((seq, .text(message: 0, delta: text)))
            await ChatTests().until { client.chatTurns["c0"]?.last?.reply != before }
        }

        func finish(_ text: String) async {
            seq += 1
            stream.yield((seq, .end(.completed, text: text, error: nil, replyAt: replyAt)))
            await ChatTests().until { client.chatTurns["c0"]?.last?.isRunning == false }
            saved.append(Scene.turn("t1", "Q", text, replyAt: replyAt))
            await stub.set(transcript: Scene.transcript(saved))
            await stub.set(chats: Scene.chats(lastReplyAt: replyAt))
            await client.refresh()
        }

        func anotherReplyArrives() async {
            saved.append(Scene.turn("t2", "Asked elsewhere", Scene.lines("Gamma", 40), replyAt: laterReplyAt))
            await stub.set(transcript: Scene.transcript(saved))
            await stub.set(chats: Scene.chats(lastReplyAt: laterReplyAt))
            await client.refresh()
        }

        func firstReplyChanges() async {
            saved[0] = Scene.turn("a", "First question", Scene.lines("Alpha", 55))
            await stub.set(transcript: Scene.transcript(saved))
        }

        func seen() async -> [String] { await stub.posts.compactMap { $0.body["through"] as? String } }

        /// The thread's viewport as drawn now; nil while another view shows.
        var thread: Shot? {
            guard composer != nil, let scroll = window.threadScrollView else { return nil }
            return Shot(scroll)
        }

        var composer: NSTextView? {
            func editors(in view: NSView) -> [NSTextView] { (view as? NSTextView).map { [$0] } ?? view.subviews.flatMap(editors) }
            return window.contentView.flatMap { editors(in: $0).first(where: \.isEditable) }
        }

        /// Leaves the chat, lets `meanwhile` happen, returns, and gives what `show` read in each frame since.
        func leaveAndReturn<Seen: Equatable>(_ absence: Absence, showing show: @escaping @MainActor () -> Seen?,
                                             meanwhile: () async -> Void = {}) async throws -> [Seen] {
            let collapse = absence == .collapsed
            window.click(x: collapse ? Self.chevron : Self.sessionsTab, top: collapse ? 22 : Self.tabTop)
            if absence != .reversed { await settle() }
            await meanwhile()
            await ChatTests().until { thread == nil }
            window.fit()
            try #require(thread == nil, "the chat is out of view")

            return await frames(showing: show) {
                window.click(x: collapse ? Self.chevron : Self.chatsTab, top: collapse ? 22 : Self.tabTop)
            }
        }

        /// What `show` read in each frame after `action`, without repeats.
        func frames<Seen: Equatable>(showing show: @escaping @MainActor () -> Seen?, after action: () -> Void) async -> [Seen] {
            var frames: [Seen] = []
            // Core Animation commits a frame from an observer of order 2,000,000; this runs just after.
            let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 2_000_001) { _, _ in
                MainActor.assumeIsolated { if let seen = show(), seen != frames.last { frames.append(seen) } }
            }
            CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
            action()
            await window.settle()
            CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes)
            return frames
        }
    }

    /// The rows of pixels a scroll view drew, left of its scroller.
    private struct Shot: Equatable, CustomStringConvertible {
        var description: String { "the thread" }
        private static let scale = 2
        private let rows: [Int]
        let image: CGImage // DIAG
        static func == (a: Shot, b: Shot) -> Bool { a.rows == b.rows } // DIAG

        @MainActor init(_ view: NSView) {
            let width = 420 * Self.scale, height = Int(view.bounds.height) * Self.scale
            let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            context.translateBy(x: 0, y: CGFloat(height))
            context.scaleBy(x: CGFloat(Self.scale), y: -CGFloat(Self.scale))
            view.layer!.render(in: context)
            let bytes = UnsafeRawBufferPointer(start: context.data!, count: width * 4 * height)
            rows = (0..<height).map { row in
                var hasher = Hasher()
                hasher.combine(bytes: UnsafeRawBufferPointer(rebasing: bytes[row * width * 4..<(row + 1) * width * 4]))
                return hasher.finalize()
            }
            image = context.makeImage()! // DIAG
        }

        /// DIAG: where each 20 pt slice of `strip` is now.
        func slices(_ strip: [Int]) -> [Double?] { stride(from: 0, to: strip.count - 39, by: 40).map { place(of: Array(strip[$0..<$0 + 40])) } }
        func save(_ name: String) { // DIAG
            try? FileManager.default.createDirectory(atPath: "/tmp/diag", withIntermediateDirectories: true)
            try? NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "/tmp/diag/\(name).png"))
        }

        func strip(_ points: Range<Int>) -> [Int] {
            Array(rows[points.lowerBound * Self.scale..<points.upperBound * Self.scale])
        }

        /// How far down the viewport `strip` starts, in points; nil when it is not fully in view.
        func place(of strip: [Int]) -> Double? {
            (0...max(0, rows.count - strip.count)).first { rows[$0..<min(rows.count, $0 + strip.count)].elementsEqual(strip) }
                .map { Double($0) / Double(Self.scale) }
        }
    }

    private func places(of strip: [Int], in frames: [Shot]) -> [Double?] {
        frames.map { $0.place(of: strip) }.reduce(into: []) { if $0.last != .some($1) { $0.append($1) } }
    }

    @Test(arguments: [(Absence.settled, Progress.pending), (.reversed, .streaming), (.settled, .streamsMeanwhile), (.collapsed, .finishesMeanwhile)])
    func aQuestionStillBeingAnsweredKeepsItsPlaceAndItsRoom(absence: Absence, progress: Progress) async throws {
        let scene = try await Scene()
        defer { scene.close() }
        await scene.ask()
        if progress == .streaming { await scene.say("Beta line 0\n") }
        await scene.settle()
        let question = try #require(scene.thread).strip(Self.questionStrip)

        let frames = try await scene.leaveAndReturn(absence, showing: { scene.thread }) {
            if progress == .streamsMeanwhile { await scene.say("Beta line 0\n") }
            if progress == .finishesMeanwhile { await scene.finish(Scene.lines("Beta", 5)) }
        }
        #expect(places(of: question, in: frames) == [0])

        guard progress != .finishesMeanwhile else { return }
        await scene.say(Scene.lines("Beta", 12))
        await scene.settle()
        #expect(scene.thread?.place(of: question) == 0, "the reply streams into the room below the question")
    }

    @Test(arguments: [(Absence.reversed, Meanwhile.grows), (.settled, .anotherReply), (.collapsed, .earlierReplyChanges)])
    func anEarlierPassageKeepsItsPlace(absence: Absence, meanwhile: Meanwhile) async throws {
        let scene = try await Scene()
        defer { scene.close() }
        await scene.ask()
        let reply = Scene.lines("Beta", 60)
        await scene.say(reply)
        if meanwhile == .earlierReplyChanges { await scene.finish(reply) }
        await scene.settle()
        scene.window.scrollUp()
        await scene.settle()
        let passage = try #require(scene.thread).strip(Self.passageStrip)
        let seen = await scene.seen()

        let frames = try await scene.leaveAndReturn(absence, showing: { scene.thread }) {
            switch meanwhile {
            case .grows: await scene.say("\n" + Scene.lines("Delta", 20))
            case .anotherReply:
                await scene.finish(reply)
                await scene.anotherReplyArrives()
            case .earlierReplyChanges: await scene.firstReplyChanges()
            }
        }
        #expect(places(of: passage, in: frames) == [100])
        if meanwhile == .anotherReply { #expect(scene.client.chatTurns["c0"]?.count == 3) }
        #expect(await scene.seen() == seen, "nothing below the passage was seen")
        if meanwhile == .earlierReplyChanges {
            let again = try await scene.leaveAndReturn(absence, showing: { scene.thread })
            #expect(places(of: passage, in: again) == [100], "a second return")
        }

        scene.window.click(x: 220, y: 78) // Jump to latest
        try await Task.sleep(for: .milliseconds(400))
        await scene.settle()
        #expect(scene.thread?.place(of: passage) == nil)
        switch meanwhile {
        case .grows: break
        case .earlierReplyChanges: #expect(await scene.seen().last == Self.replyAt)
        case .anotherReply: #expect(await scene.seen().last == Self.laterReplyAt)
        }
    }

    @Test(arguments: Absence.allCases)
    func followingAReplyResumesAtItsLiveEdge(absence: Absence) async throws {
        let scene = try await Scene()
        defer { scene.close() }
        await scene.ask()
        await scene.say(Scene.lines("Beta", 60))
        await scene.settle()

        let frames = try await scene.leaveAndReturn(absence, showing: { scene.thread }) { await scene.say("\n" + Scene.lines("Delta", 20)) }
        let edge = try #require(scene.thread).strip(400..<540)
        #expect(places(of: edge, in: frames) == [400])

        func diag(_ step: String) { // DIAG
            guard let shot = scene.thread, let scroll = scene.window.threadScrollView else { return print("DIAG \(absence) \(step) no thread") }
            let doc = scroll.documentView!
            print("DIAG \(absence) \(step) offset=\(scroll.contentView.bounds.minY) viewport=\(scroll.contentView.bounds.height) content=\(doc.frame.height) backing=\(scene.window.backingScaleFactor) place=\(String(describing: shot.place(of: edge))) slices=\(shot.slices(edge).map { $0.map { "\($0)" } ?? "nil" })")
            shot.save("\(absence)-\(step)")
        }
        diag("0-returned")
        await scene.settle()
        diag("1-idle")
        await scene.say("\n" + Scene.lines("Epsilon", 3))
        diag("2-said")
        await scene.settle()
        diag("3-settled")
        await scene.window.settle()
        diag("4-later")
        #expect(scene.thread?.place(of: edge) == 340, "three more lines push the last ones up")
    }

    @Test func openingFromTheListShowsTheLatestMessage() async throws {
        let scene = try await Scene()
        defer { scene.close() }
        let latest = try #require(scene.thread).strip(400..<560)
        scene.window.scrollUp()
        await scene.settle()
        #expect(scene.thread?.place(of: latest) == nil)

        scene.window.click(x: 22, top: 44 + 36 + 20) // back
        await scene.settle()
        let frames = await scene.frames(showing: { scene.thread }) { scene.openFromList() }
        #expect(places(of: latest, in: frames) == [400])
    }

    @Test func aTallDraftShowsItsSelectionBeforeAnyTyping() async throws {
        let scene = try await Scene()
        defer { scene.close() }
        let draft = Scene.lines("Draft", 14)
        scene.client.drafts["c0"] = draft
        await scene.settle()
        let selection = (draft as NSString).range(of: "line 12")
        try #require(scene.composer).setSelectedRange(selection)
        func shows(_ text: String) -> Bool? {
            guard let composer = scene.composer, let window = composer.window, let scroll = composer.enclosingScrollView else { return nil }
            let onScreen = composer.firstRect(forCharacterRange: (draft as NSString).range(of: text), actualRange: nil)
            return scroll.convert(scroll.bounds, to: nil).insetBy(dx: 0, dy: -1).contains(window.convertFromScreen(onScreen))
        }

        let frames = try await scene.leaveAndReturn(.settled, showing: { shows("line 12") })
        #expect(frames == [true])
        #expect(shows("line 1\n") == false, "the draft is taller than the composer")
        #expect(scene.composer?.selectedRange() == selection)
    }
}
