// Live proof of the panel's one-off ask against a running daemon: click the bar's ask button,
// type a question, press Return, and capture the panel while the Operator works and once it has
// answered. The first question is typed, then the panel is collapsed and reopened before it is
// sent. Then send a second question and click the stop button. The question returns to the
// composer, and the daemon's transcript for that ask should end aborted. Build with the widget's
// sources minus main.swift, then run with OO_HOME pointing at the daemon to ask:
//   ask-proof "<question>" <screenshot prefix> "<question to stop>"

import AppKit
import SwiftUI

@main
struct AskProof {
    @MainActor static func main() throws {
        let arguments = CommandLine.arguments
        precondition(arguments.count == 4, "Pass the question, a screenshot prefix, and a question to stop")
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let client = DaemonClient.shared
        client.start()
        let host = NSHostingView(rootView: WidgetRoot().environmentObject(client).environmentObject(PanelScreen()))
        let window = KeyWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 44), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        window.orderFrontRegardless()
        window.makeKey()
        func settle(_ seconds: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }
        func capture(_ suffix: String) throws {
            window.setContentSize(host.fittingSize)
            settle(0.3)
            let image = host.bitmapImageRepForCachingDisplay(in: host.bounds)!
            host.cacheDisplay(in: host.bounds, to: image)
            try image.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: arguments[2] + suffix + ".png"))
        }
        let deadline = Date().addingTimeInterval(20)
        while !client.online && Date() < deadline { settle(0.1) }
        precondition(client.online, "the widget must reach the daemon")

        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            window.sendEvent(NSEvent.mouseEvent(with: type, location: NSPoint(x: 388, y: host.bounds.height - 22), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!)
        }
        settle(0.5)
        window.setContentSize(host.fittingSize)
        settle(0.3)
        try capture("-empty")
        guard let draftField = window.firstResponder as? NSTextView else { fatalError("the ask opens with the composer focused") }
        draftField.insertText(arguments[1], replacementRange: NSRange(location: NSNotFound, length: 0))
        for _ in 0..<2 {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                window.sendEvent(NSEvent.mouseEvent(with: type, location: NSPoint(x: 388, y: host.bounds.height - 22), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!)
            }
            settle(0.5)
            window.setContentSize(host.fittingSize)
            settle(0.3)
        }
        guard let field = window.firstResponder as? NSTextView else { fatalError("the reopened ask focuses the composer") }
        precondition(field.string == arguments[1], "collapsing and reopening the panel keeps the unsent question")
        field.doCommand(by: #selector(NSResponder.insertNewline(_:)))
        settle(0.5)
        precondition(client.ask?.prompt == arguments[1] && client.ask?.isPending == true, "Return sends the question and the panel shows it working")
        settle(3)
        try capture("-working")

        let answerDeadline = Date().addingTimeInterval(600)
        while client.ask?.isPending == true && Date() < answerDeadline { settle(0.5) }
        try capture("-answered")
        guard case .answered(let text) = client.ask?.reply else { fatalError("no answer: \(String(describing: client.ask?.reply))") }
        print("ANSWER \(text)")
        print("PASS ask from the bar's button to the Operator's final answer, panel \(Int(host.bounds.width))×\(Int(host.bounds.height))")

        field.insertText(arguments[3], replacementRange: NSRange(location: NSNotFound, length: 0))
        field.doCommand(by: #selector(NSResponder.insertNewline(_:)))
        settle(4)
        precondition(client.ask?.prompt == arguments[3] && client.ask?.isPending == true, "the second ask is working")
        window.setContentSize(host.fittingSize)
        settle(0.3)
        try capture("-stopping")
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            window.sendEvent(NSEvent.mouseEvent(with: type, location: NSPoint(x: 414, y: 22), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!)
        }
        settle(1)
        precondition(client.ask == nil, "the stop button clears the exchange")
        precondition(field.string == arguments[3], "the stop button puts the question back in the composer")
        print("STOPPED at \(isoString(Date()))")
    }
}

/// A borderless window refuses key status by default, and the composer needs it to take typing.
final class KeyWindow: NSWindow {
    override var canBecomeKey: Bool { true }
}
