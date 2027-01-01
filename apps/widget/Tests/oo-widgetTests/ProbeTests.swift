// TEMPORARY: what a click on the empty composer reaches.
import AppKit
import SwiftUI
import Testing
@testable import oo_widget

@Suite("probe", .serialized)
@MainActor
struct ProbeTests {
    private func describe(_ window: NativeChatWindow, _ name: String) {
        func find(_ view: NSView) -> NSTextView? { (view as? NSTextView) ?? view.subviews.lazy.compactMap(find).first }
        let root = window.contentView!
        let editor = find(root)
        let hit = root.hitTest(NSPoint(x: 90, y: root.isFlipped ? root.bounds.height - 34 : 34))
        let hitRaw = root.superview?.hitTest(NSPoint(x: 90, y: 34))
        print("PROBE \(name) key=\(window.isKeyWindow) app=\(NSApp.isActive) hit=\(hit.map { String(describing: type(of: $0)) } ?? "nil") raw=\(hitRaw.map { String(describing: type(of: $0)) } ?? "nil")",
              "editor=\(editor.map { "\($0.frame) inWindow \($0.convert($0.bounds, to: nil)) min \($0.minSize) max \($0.maxSize)" } ?? "nil") clip=\(editor?.superview.map { "\($0.frame)" } ?? "nil")",
              "firstMouse=\(editor?.acceptsFirstMouse(for: nil) ?? false) responder=\(window.firstResponder.map { String(describing: type(of: $0)) } ?? "nil")")
    }

    @Test func probe() async throws {
        for zero in [false, true] {
            let client = ChatTests().client(StubChatGateway())
            await client.refresh()
            let window = NativeChatWindow(ChatPanel(chatId: client.newChat(), onBack: {}, onNew: {}).environmentObject(client))
            try await Task.sleep(for: .milliseconds(300))
            func find(_ view: NSView) -> NSTextView? { (view as? NSTextView) ?? view.subviews.lazy.compactMap(find).first }
            let editor = find(window.contentView!)!
            if zero { editor.minSize = .zero; editor.sizeToFit() }
            describe(window, "zero=\(zero) focused")
            window.makeFirstResponder(nil)
            describe(window, "zero=\(zero) resigned")
            window.click(x: 90, y: 34)
            describe(window, "zero=\(zero) clicked")
            try await Task.sleep(for: .milliseconds(200))
            describe(window, "zero=\(zero) settled")
            editor.mouseDown(with: NSEvent.mouseEvent(with: .leftMouseUp, location: NSPoint(x: 90, y: 34), modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 0)!)
            describe(window, "zero=\(zero) direct")
            window.close()
        }
        // The editor as it was built before: a zero frame in a scroll view one line tall.
        let scroll = NSScrollView(), text = NSTextView(frame: .zero)
        text.isVerticallyResizable = true; text.autoresizingMask = [.width]
        scroll.documentView = text
        scroll.frame = NSRect(x: 0, y: 0, width: 300, height: 17)
        scroll.layoutSubtreeIfNeeded()
        print("PROBE before frame=\(text.frame) hit=\(scroll.hitTest(NSPoint(x: 50, y: 8)).map { String(describing: type(of: $0)) } ?? "nil")")
    }
}
