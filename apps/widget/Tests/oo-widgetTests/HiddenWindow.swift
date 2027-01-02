// Keeps the test run off the owner's desktop: windows that draw and take events without showing or
// taking the keyboard, and a clipboard of the test's own.

import AppKit
import ObjectiveC

extension NSWindow {
    /// Makes the window transparent to the eye and the mouse. It then reports itself key, as the widget
    /// does while the owner types in it, but never asks for the keyboard. Call it before ordering the
    /// window in. A window of the same class that is not hidden behaves as it ships.
    func hideFromOwner() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        alphaValue = 0
        ignoresMouseEvents = true
        func override(_ name: String, _ make: (Selector, IMP) -> Any) {
            let selector = NSSelectorFromString(name), method = class_getInstanceMethod(NSWindow.self, selector)!
            let block = make(selector, method_getImplementation(method))
            class_addMethod(type(of: self), selector, imp_implementationWithBlock(block), method_getTypeEncoding(method))
        }
        override("isKeyWindow") { selector, original in
            let original = unsafeBitCast(original, to: (@convention(c) (NSWindow, Selector) -> Bool).self)
            return { $0.alphaValue == 0 || original($0, selector) } as @convention(block) (NSWindow) -> Bool
        }
        // AppKit asks the window server for the keyboard here, whether from `makeKey` or from a press.
        override("becomeKeyWindow") { selector, original in
            let original = unsafeBitCast(original, to: (@convention(c) (NSWindow, Selector) -> Void).self)
            return { if $0.alphaValue > 0 { original($0, selector) } } as @convention(block) (NSWindow) -> Void
        }
    }
}

/// Runs `body` with `NSPasteboard.general` answering a private pasteboard, which AppKit's own Cut,
/// Copy, and Paste then use too.
@MainActor
func withPrivateClipboard(_ body: (NSPasteboard) throws -> Void) rethrows {
    let clipboard = NSPasteboard.withUniqueName()
    let method = class_getClassMethod(NSPasteboard.self, NSSelectorFromString("generalPasteboard"))!
    let answer: @convention(block) (AnyObject) -> NSPasteboard = { _ in clipboard }
    let original = method_setImplementation(method, imp_implementationWithBlock(answer))
    defer {
        method_setImplementation(method, original)
        clipboard.releaseGlobally()
    }
    try body(clipboard)
}
