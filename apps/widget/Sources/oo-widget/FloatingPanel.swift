import AppKit
import Combine

@MainActor
final class PanelScreen: ObservableObject {
    @Published var visibleHeight: CGFloat = NSScreen.main?.visibleFrame.height ?? 900
    @Published var above = false
    @Published var room: CGFloat = .infinity
    weak var panel: FloatingPanel?
}

final class FloatingPanel: NSPanel {
    private let panelScreen: PanelScreen
    private let host: NSViewController
    private var bar = NSRect(x: 0, y: 0, width: 440, height: 44)
    private var timer: Timer?
    private var previous: NSImage?
    private let strip = NSView()
    private let tail = NSImageView()

    init(contentViewController vc: NSViewController, panelScreen: PanelScreen) {
        self.panelScreen = panelScreen
        host = vc
        super.init(
            contentRect: bar,
            styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
            backing: .buffered, defer: false
        )
        panelScreen.panel = self
        let viewport = NSView(frame: bar)
        viewport.clipsToBounds = true
        viewport.wantsLayer = true
        viewport.layer?.cornerRadius = 16
        viewport.layer?.masksToBounds = true
        contentView = viewport
        tail.imageScaling = .scaleNone
        strip.clipsToBounds = true
        strip.addSubview(tail)
        viewport.addSubview(strip)
        vc.view.frame = bar
        viewport.addSubview(vc.view)
        isFloatingPanel = true
        level = .floating                  // above normal windows
        collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary]
        isMovableByWindowBackground = false
        appearance = NSAppearance(named: .darkAqua) // the header palette is drawn for dark only
        backgroundColor = .clear
        isOpaque = false
        hasShadow = true
        hidesOnDeactivate = false
        animationBehavior = .utilityWindow
    }

    // Borderless windows can't become key by default; allow it so SwiftUI buttons get clicks —
    // but never main, so we don't act like a foreground app.
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    // AppKit spends a click on an unfocused window on focusing it, and SwiftUI content never
    // accepts the first mouse, so a row or button took two clicks. Focus first, then dispatch.
    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown, !isKeyWindow { makeKey() }
        if event.type == .leftMouseDown, frame.height > bar.height { previous = snapshot() }
        super.sendEvent(event)
    }

    /// Park it in the top-right of the active screen and show it without activating the app.
    func showTopRight() {
        if let vf = NSScreen.main?.visibleFrame {
            placeBar(at: NSPoint(x: vf.maxX - bar.width - 16, y: vf.maxY - 16))
        }
        orderFrontRegardless()
    }

    var barTopLeft: NSPoint { NSPoint(x: bar.minX, y: bar.maxY) }

    func placeBar(at point: NSPoint) {
        guard let bounds = (NSScreen.screens.first { $0.frame.contains(point) } ?? screen)?.visibleFrame else { return }
        bar.origin.x = min(max(point.x, bounds.minX), bounds.maxX - bar.width)
        bar.origin.y = min(max(point.y - bar.height, bounds.minY), bounds.maxY - bar.height)
        let up = bounds.maxY - bar.maxY, down = bar.minY - bounds.minY
        panelScreen.above = up > down
        panelScreen.visibleHeight = bounds.height
        panelScreen.room = max(up, down)
        present(min(frame.height, bar.height + panelScreen.room))
    }

    private func snapshot() -> NSImage? {
        guard let view = contentView, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.cacheDisplay(in: view.bounds, to: rep)
        let image = NSImage(size: view.bounds.size)
        image.addRepresentation(rep)
        return image
    }

    func resize(to height: CGFloat, reduced: Bool) {
        let start = frame.height
        let end = min(height.rounded(.up), bar.height + panelScreen.room)
        timer?.invalidate()
        tail.image = end < start ? previous : nil
        previous = nil
        host.view.setFrameSize(NSSize(width: bar.width, height: end))
        guard !reduced, start != end else { present(end); return }
        present(start)
        var last = CACurrentMediaTime()
        var elapsed: TimeInterval = 0
        let clock = Timer(timeInterval: 1 / 120, repeats: true) { [weak self] clock in
            MainActor.assumeIsolated {
                guard let self else { clock.invalidate(); return }
                let now = CACurrentMediaTime()
                // A late draw must not spend the remaining transition in one frame.
                elapsed += min(now - last, 1 / 30)
                last = now
                let t = min(1, elapsed / 0.24)
                let progress = t * t * (3 - 2 * t)
                self.present((start + (end - start) * progress).rounded())
                if t == 1 { clock.invalidate() }
            }
        }
        timer = clock
        RunLoop.main.add(clock, forMode: .common)
    }

    private func present(_ height: CGFloat) {
        let height = min(height, bar.height + panelScreen.room)
        let above = panelScreen.above
        let rect = NSRect(x: bar.minX, y: above ? bar.minY : bar.maxY - height, width: bar.width, height: height)
        setFrame(rect, display: false)
        let target = host.view.frame.height
        host.view.setFrameOrigin(NSPoint(x: 0, y: above ? 0 : height - target))
        // Only the outgoing strip beyond the live destination survives a contraction.
        let extra = max(0, height - target)
        strip.frame = NSRect(x: 0, y: above ? target : 0, width: bar.width, height: extra)
        if let size = tail.image?.size {
            tail.frame = NSRect(origin: NSPoint(x: 0, y: above ? -target : height - size.height), size: size)
        }
        if extra == 0 { tail.image = nil }
        contentView?.displayIfNeeded()
    }
}
