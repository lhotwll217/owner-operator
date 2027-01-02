import AppKit
import Combine

@MainActor
final class PanelScreen: ObservableObject {
    @Published var visibleHeight: CGFloat = NSScreen.main?.visibleFrame.height ?? 900
    @Published var above = false
    @Published var room: CGFloat = .infinity
    @Published var settledHeight: CGFloat? = WidgetRoot.barHeight
    weak var panel: FloatingPanel?

    func targetHeight(for height: CGFloat) -> CGFloat {
        min(height.rounded(.up), WidgetRoot.barHeight + room)
    }
}

final class FloatingPanel: NSPanel {
    private let panelScreen: PanelScreen
    private let host: NSViewController
    private var bar = NSRect(x: 0, y: 0, width: 440, height: 44)
    private var timer: Timer?
    private let outgoing = DepartingRows()
    private var pendingImage: NSImage?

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
        vc.view.frame = bar
        viewport.addSubview(vc.view)
        // Dim the clipped remainder so departing controls read as inactive.
        outgoing.alphaValue = 0.65
        outgoing.imageScaling = .scaleNone
        outgoing.clipsToBounds = true
        viewport.addSubview(outgoing)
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

    func interrupt() {
        timer?.invalidate()
    }

    func captureOutgoing(leavingDetail: Bool = false) {
        // A fold in a capped list may not trigger a replacement resize.
        guard let view = contentView, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
        // Preserve the full composer in the departing pixels without a live insertion point.
        let editor = leavingDetail ? firstResponder as? NSTextView : nil
        let color = editor?.insertionPointColor
        editor?.insertionPointColor = .clear
        view.cacheDisplay(in: view.bounds, to: rep)
        if let color { editor?.insertionPointColor = color }
        let image = NSImage(size: view.bounds.size)
        image.addRepresentation(rep)
        pendingImage = image
    }

    // A collapse clips the current composition, including a shrink already in progress.
    func clipOutgoing(at height: CGFloat) {
        interrupt()
        defer { pendingImage = nil }
        if height == bar.height { return }
        // Async output can change the live boundary before the old list has finished leaving.
        let source = pendingImage ?? outgoing.image
        outgoing.image = nil
        outgoing.frame = .zero
        guard let image = source, height < frame.height, height < image.size.height else { return }
        let size = image.size
        outgoing.image = image
        let above = panelScreen.above
        outgoing.above = above
        outgoing.imageAlignment = above ? .alignTop : .alignBottom
        outgoing.frame = NSRect(x: 0, y: above ? height : 0, width: size.width, height: size.height - height)
    }

    func resize(to height: CGFloat, reduced: Bool) {
        let start = frame.height
        let end = panelScreen.targetHeight(for: height)
        timer?.invalidate()
        guard !reduced, start != end else { finish(end); return }
        panelScreen.settledHeight = nil
        host.view.setFrameSize(NSSize(width: bar.width, height: max(start, end)))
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
                if t == 1 {
                    clock.invalidate()
                    self.finish(end)
                } else {
                    self.present((start + (end - start) * progress).rounded())
                }
            }
        }
        timer = clock
        RunLoop.main.add(clock, forMode: .common)
    }

    private func finish(_ height: CGFloat) {
        outgoing.image = nil
        outgoing.frame = .zero
        host.view.setFrameSize(NSSize(width: bar.width, height: height))
        present(height)
        panelScreen.settledHeight = height
    }

    private func present(_ height: CGFloat) {
        let height = min(height, bar.height + panelScreen.room)
        let above = panelScreen.above
        let rect = NSRect(x: bar.minX, y: above ? bar.minY : bar.maxY - height, width: bar.width, height: height)
        setFrame(rect, display: false)
        let target = host.view.frame.height
        host.view.setFrameOrigin(NSPoint(x: 0, y: above ? 0 : height - target))
        if let size = outgoing.image?.size {
            // Crossing the screen midpoint moves the strip to the other free edge.
            outgoing.above = above
            let boundary = size.height - outgoing.frame.height
            outgoing.setFrameOrigin(NSPoint(x: 0, y: above ? boundary : height - size.height))
        }
        contentView?.displayIfNeeded()
    }
}

/// Fade the cut through the old rows so partial labels never join the new list.
private final class DepartingRows: NSImageView {
    var above = false

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let background = NSColor(white: 0.1, alpha: 1)
        let top = above == isFlipped
        let start = NSPoint(x: 0, y: top ? bounds.maxY - 24 : bounds.minY + 24)
        let end = NSPoint(x: 0, y: start.y + (top ? -40 : 40))
        NSGradient(starting: background, ending: background.withAlphaComponent(0))?
            .draw(from: start, to: end, options: [.drawsBeforeStartingLocation])
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}
