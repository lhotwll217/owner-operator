// Records what moves while the owner switches around the widget. It drives the real WidgetRoot in
// the real FloatingPanel with clicks, over fixture data and a stubbed client, and writes what each
// journey did frame by frame. The panel is fully transparent, ignores the mouse, and never takes
// the keyboard, so nothing shows while it runs. It reads no daemon and no file under ~/.owner-operator.
//
// Build it as its own SwiftPM executable over the widget's sources minus main.swift, so one copy of
// this file measures any commit. To measure another commit, extract its sources first:
//   git archive <commit> apps/widget | tar -x -C /tmp/motion-base
//   mkdir -p /tmp/motion-proof/Sources/motion-proof && cd /tmp/motion-proof
//   for f in <widget>/Sources/oo-widget/*.swift; do [ "$(basename $f)" = main.swift ] || ln -sf $f Sources/motion-proof/; done
//   ln -sfn <widget>/Sources/oo-widget/Resources Sources/motion-proof/Resources
//   ln -sf <widget>/Tests/MotionProof.swift Sources/motion-proof/
//   a Package.swift with one executableTarget "motion-proof", resources [.process("Resources")], platform macOS 15
//   swift build -c release
// Run it with a new output directory; it takes about a minute:
//   .build/release/motion-proof /tmp/motion-after
//
// summary.md has one line per journey. Each journey's folder has frames.csv (the panel frame, the
// header and tab positions on screen, the focused control, and which image the frame shows),
// server.csv (the bounds the window server held, polled from another thread), the images, and a
// video of the panel in its place on the screen when ffmpeg is installed.

import AppKit
import SwiftUI

@main
struct MotionProof {
    @MainActor static func main() throws {
        guard CommandLine.arguments.count == 2 else {
            FileHandle.standardError.write(Data("Pass a new output directory.\n".utf8))
            exit(2)
        }
        setvbuf(stdout, nil, _IOLBF, 0)
        let out = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: false)
        NSApplication.shared.setActivationPolicy(.prohibited)
        neverTakeTheKeyboard()

        // The scrolling ticker takes 10 s to start, so its panels wait while the other journeys run.
        let tickers = [false, true].map { Stage(.top, reduceMotion: $0, ticker: true) }
        var results: [Result] = []
        for journey in Journey.all where journey.animated {
            results.append(try Recorder.record(journey, on: Stage(.top, reduceMotion: true), into: out))
        }
        for stage in tickers {
            while stage.age < 13 { pump(0.05) }
            results.append(try Recorder.record(.ticker, on: stage, into: out))
        }
        for place in Place.allCases {
            for journey in Journey.all { results.append(try Recorder.record(journey, on: Stage(place), into: out)) }
        }
        try Recorder.summarize(results, to: out.appendingPathComponent("summary.md"))
        Recorder.encodeVideos(results.map(\.folder))
        print("wrote \(results.count) journeys to \(out.path)")
    }

    /// The panel makes itself key on a click, which would take typing from the app in front.
    private static func neverTakeTheKeyboard() {
        let key: @convention(block) (NSWindow) -> Bool = { _ in true }
        let becomeKey: @convention(block) (NSWindow) -> Void = { _ in }
        for (name, block) in [("isKeyWindow", key as Any), ("becomeKeyWindow", becomeKey as Any)] {
            let selector = NSSelectorFromString(name)
            class_addMethod(FloatingPanel.self, selector, imp_implementationWithBlock(block), method_getTypeEncoding(class_getInstanceMethod(NSWindow.self, selector)!))
        }
    }
}

@MainActor private func pump(_ seconds: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }

// MARK: - Journeys

/// Where the collapsed bar sits on the screen.
enum Place: String, CaseIterable {
    case top, bottom, left, right

    @MainActor func origin(of size: NSSize, in screen: NSRect) -> NSPoint {
        let edge: CGFloat = 16 // the gap `showTopRight` leaves
        let middle = NSPoint(x: screen.midX - size.width / 2, y: screen.midY - size.height / 2)
        return switch self {
        case .top: NSPoint(x: middle.x, y: screen.maxY - size.height - edge)
        case .bottom: NSPoint(x: middle.x, y: screen.minY + edge)
        case .left: NSPoint(x: screen.minX + edge, y: middle.y)
        case .right: NSPoint(x: screen.maxX - size.width - edge, y: middle.y)
        }
    }
}

enum Target: String {
    case chevron, bubble, sessionsTab, chatsTab, scheduledTab, firstChat, todayHeader, firstSchedule, back, firstDone

    /// From the panel's top-left corner.
    var point: NSPoint {
        switch self {
        case .chevron: NSPoint(x: 422, y: 22)
        case .bubble: NSPoint(x: 371, y: 22)
        case .sessionsTab: NSPoint(x: 82, y: 61)
        case .chatsTab: NSPoint(x: 220, y: 61)
        case .scheduledTab: NSPoint(x: 358, y: 61)
        case .firstChat: NSPoint(x: 200, y: 171)
        case .todayHeader: NSPoint(x: 100, y: 143)
        case .firstSchedule: NSPoint(x: 200, y: 111)
        case .back: NSPoint(x: 22, y: 100)
        case .firstDone: NSPoint(x: 414, y: 135)
        }
    }
}

struct Journey {
    let name: String
    /// Something in it animates, so Reduce Motion has an effect to show.
    var animated: Bool { name.hasPrefix("fold") || name == "done" }
    /// Clicks made and settled before recording.
    let setup: [Target]
    /// Recorded clicks, each at its time after recording starts.
    let clicks: [(at: TimeInterval, target: Target)]

    static let all: [Journey] = [
        pair("tabs", [.chevron], .chatsTab, .sessionsTab),
        pair("chat-and-back", [.bubble], .firstChat, .back),
        pair("run-and-back", [.chevron, .scheduledTab], .firstSchedule, .back),
        pair("collapse-tall", [.bubble], .chevron, .chevron),
        pair("open-short", [], .chevron, .chevron),
        pair("fold", [.bubble], .todayHeader, .todayHeader),
    ].flatMap { $0 } + [Journey(name: "done", setup: [.chevron], clicks: [(0.05, .firstDone)])]
    static let ticker = Journey(name: "ticker", setup: [], clicks: [(0.1, .chevron), (0.5, .chevron)])

    /// One change and its reversal, once after the change settles and once while it is under way.
    private static func pair(_ name: String, _ setup: [Target], _ there: Target, _ back: Target) -> [Journey] {
        [Journey(name: name, setup: setup, clicks: [(0.05, there), (0.5, back)]),
         Journey(name: "\(name)-reversed-at-once", setup: setup, clicks: [(0.05, there), (0.13, back)])]
    }
}

// MARK: - The panel under test

@MainActor
final class Stage {
    let place: Place
    let reduceMotion: Bool
    let panel: FloatingPanel
    private let host: NSViewController
    private let born = CACurrentMediaTime()

    var age: TimeInterval { CACurrentMediaTime() - born }
    var label: String { place.rawValue + (reduceMotion ? "-reduce-motion" : "") }

    init(_ place: Place, reduceMotion: Bool = false, ticker: Bool = false) {
        self.place = place
        self.reduceMotion = reduceMotion
        let client = Fixture.client(ticker: ticker)
        Task { await client.refresh() }
        while !client.schedulesLoaded { pump(0.01) }
        let screen = PanelScreen()
        let root = WidgetRoot().environmentObject(client).environmentObject(screen)
        // `accessibilityReduceMotion` is read-only, and the system setting belongs to the owner.
        let host = NSHostingController(rootView: root.environment(\._accessibilityReduceMotion, reduceMotion))
        host.sizingOptions = [.preferredContentSize]
        self.host = host
        panel = FloatingPanel(contentViewController: host, panelScreen: screen)
        panel.isReleasedWhenClosed = false
        panel.alphaValue = 0
        panel.ignoresMouseEvents = true
        panel.showTopRight()
        pump(0.1)
        panel.setFrameOrigin(place.origin(of: panel.frame.size, in: NSScreen.main!.visibleFrame))
        pump(0.05)
    }

    func click(_ target: Target) {
        if target == .firstDone { hover(target) }
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            panel.sendEvent(NSEvent.mouseEvent(
                with: type, location: NSPoint(x: target.point.x, y: panel.frame.height - target.point.y), modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!)
        }
    }

    /// A session row takes a click on Done only while the pointer is over it.
    private func hover(_ target: Target) {
        guard let area = host.view.trackingAreas.first(where: { $0.owner === host.view }) else { return }
        let location = NSPoint(x: target.point.x, y: panel.frame.height - target.point.y), time = ProcessInfo.processInfo.systemUptime
        host.view.mouseEntered(with: NSEvent.enterExitEvent(
            with: .mouseEntered, location: location, modifierFlags: [], timestamp: time, windowNumber: panel.windowNumber,
            context: nil, eventNumber: 1, trackingNumber: unsafeBitCast(area, to: Int.self), userData: nil)!)
        host.view.mouseMoved(with: NSEvent.mouseEvent(
            with: .mouseMoved, location: location, modifierFlags: [], timestamp: time, windowNumber: panel.windowNumber,
            context: nil, eventNumber: 1, clickCount: 0, pressure: 0)!)
        pump(0.05)
    }

    var focus: String {
        switch panel.firstResponder {
        case let editor as NSTextView: editor.accessibilityLabel() ?? "text"
        case is NSWindow, nil: "none"
        case let other?: String(describing: type(of: other)).prefix { $0 != "<" }.description
        }
    }

    /// What the panel draws now, one pixel per point.
    func image() -> NSBitmapImageRep {
        let view = host.view
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(view.bounds.width), pixelsHigh: Int(view.bounds.height),
                                   bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                   colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        view.cacheDisplay(in: view.bounds, to: rep)
        return rep
    }

    func close() { panel.orderOut(nil); panel.close() }
}

enum Fixture {
    @MainActor static func client(ticker: Bool) -> DaemonClient {
        let now = isoString(Date())
        let since = ticker ? now : "2026-01-01T00:00:00.000Z"
        let summary = ticker ? (1...4).map { "step \($0) of the release checklist is done" }.joined(separator: ", ") : "Ready for review."
        let data: [String: String] = [
            "/ready": #"{"setupRequired":false}"#,
            "/chats": "[" + (0..<40).map { #"{"id":"c\#($0)","title":"Chat number \#($0)","preview":"The reply to chat \#($0).","lastMessageAt":"\#(now)"}"# }.joined(separator: ",") + "]",
            "/chats/c0": """
            {"chatId":"c0","activeTurnId":null,"turns":[{"turnId":"t0","question":"Which sessions need me?","answer":"\((1...30).map { "Line \($0) of a saved reply." }.joined(separator: "\\n"))","state":"completed"}]}
            """,
            "/schedules": #"[{"id":"ci","name":"Check CI on main","enabled":true,"trigger":{"kind":"every","everyMs":7200000,"anchorMs":0},"payload":{"kind":"command"},"nextRunAt":null}]"#,
            "/schedule-runs": #"[{"id":"r1","scheduleId":"ci","status":"completed","startedAt":"\#(now)","finishedAt":"\#(now)","error":null,"preview":"All green","unread":false}]"#,
            "/schedule-runs/r1": #"{"id":"r1","stdoutTail":"All green","stderrTail":null}"#,
        ]
        let sessions = Sessions(rows: (1...3).map {
            (id: "s\($0)", json: #"{"id":"s\#($0)","repo":"alpha","app":"Claude","topic":"Fix login redirect \#($0)","statusSummary":"\#(summary)","state":"needs-you","section":"needs-you","lastActive":"2 minutes ago","stateSince":"\#(since)"}"#)
        })
        return DaemonClient(
            discover: { DaemonClient.Discovery(port: 1, authToken: "fixture") },
            fetchData: { path, _ in
                if path == "/session-state" { return await sessions.json }
                guard let body = data[path] else { throw URLError(.badURL) }
                return Data(body.utf8)
            },
            postData: { path, body, _ in
                if path == "/done" { await sessions.finish(body) }
            },
            exchange: { _, _, _ in throw URLError(.badURL) },
            turnEvents: { _, _, _ in AsyncThrowingStream { $0.finish() } }
        )
    }
}

/// The sessions the stubbed daemon holds: one marked done leaves the next read.
actor Sessions {
    private var rows: [(id: String, json: String)]
    init(rows: [(id: String, json: String)]) { self.rows = rows }
    var json: Data { Data("[\(rows.map(\.json).joined(separator: ","))]".utf8) }

    func finish(_ body: Data) {
        let ids = (try? JSONSerialization.jsonObject(with: body) as? [String: [String]])?["ids"] ?? []
        rows.removeAll { ids.contains($0.id) }
    }
}

// MARK: - Recording

struct Frame {
    let at: TimeInterval
    let panel: NSRect
    let focus: String
    let pixels: Pixels
    /// The first frame that looked like this one.
    let image: Int
    var headerY: CGFloat?
    var tabsY: CGFloat?
    var tickerShift: CGFloat?
}

struct Result {
    let journey: Journey
    let stage: String
    let folder: URL
    let frames: [Frame]
    let serverBounds: [(at: TimeInterval, bounds: NSRect)]
    let serverSamples: Int
}

@MainActor
enum Recorder {
    static func record(_ journey: Journey, on stage: Stage, into out: URL) throws -> Result {
        defer { stage.close() }
        for target in journey.setup { stage.click(target); pump(0.2) }
        let landmarks = Landmarks(stage.image())
        let server = ServerBounds(window: stage.panel.windowNumber)
        let start = CACurrentMediaTime()
        var frames: [Frame] = []
        var images: [NSBitmapImageRep] = []
        var pending = journey.clicks[...]
        let end = journey.clicks.last!.at + 0.4
        func capture() {
            let image = stage.image()
            let pixels = Pixels(image)
            let same = frames.last.map { $0.pixels == pixels } ?? false
            if !same { images.append(image) }
            frames.append(Frame(at: CACurrentMediaTime() - start, panel: stage.panel.frame, focus: stage.focus, pixels: pixels, image: images.count - 1))
        }
        capture()
        while CACurrentMediaTime() - start < end {
            if let next = pending.first, CACurrentMediaTime() - start >= next.at {
                stage.click(next.target)
                pending.removeFirst()
            }
            pump(0.004)
            capture()
        }
        let (bounds, samples) = server.stop(since: start)
        for i in frames.indices { landmarks.locate(in: &frames[i]) }

        let folder = out.appendingPathComponent("\(journey.name)@\(stage.label)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let result = Result(journey: journey, stage: stage.label, folder: folder, frames: frames, serverBounds: bounds, serverSamples: samples)
        try write(result, images: images)
        return result
    }

    private static func write(_ result: Result, images: [NSBitmapImageRep]) throws {
        func text(_ value: CGFloat?) -> String { value.map { String(format: "%.1f", $0) } ?? "" }
        var csv = "ms,x,y,width,height,header_y,tabs_y,focus,image,ticker_shift\n"
        for f in result.frames {
            csv += "\(Int(f.at * 1000)),\(text(f.panel.minX)),\(text(f.panel.minY)),\(text(f.panel.width)),\(text(f.panel.height)),"
                + "\(text(f.headerY)),\(text(f.tabsY)),\(f.focus),\(f.image),\(text(f.tickerShift))\n"
        }
        try csv.write(to: result.folder.appendingPathComponent("frames.csv"), atomically: true, encoding: .utf8)
        let server = result.serverBounds.map { "\(Int($0.at * 1000)),\($0.bounds.minX),\($0.bounds.minY),\($0.bounds.width),\($0.bounds.height)\n" }.joined()
        try ("ms,x,y,width,height\n" + server).write(to: result.folder.appendingPathComponent("server.csv"), atomically: true, encoding: .utf8)

        // Each image is the panel where it sat on the screen, at half size.
        let screen = NSScreen.main!.visibleFrame
        var list = "ffconcat version 1.0\n"
        for (i, image) in images.enumerated() {
            let first = result.frames.first { $0.image == i }!
            let next = result.frames.first { $0.image == i + 1 }?.at ?? result.frames.last!.at + 0.3
            let canvas = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(screen.width / 4) * 2, pixelsHigh: Int(screen.height / 4) * 2,
                                          bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                          colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: canvas)
            NSColor(white: 0.35, alpha: 1).setFill()
            NSRect(origin: .zero, size: canvas.size).fill()
            let f = first.panel
            image.draw(in: NSRect(x: (f.minX - screen.minX) / 2, y: (f.minY - screen.minY) / 2, width: f.width / 2, height: f.height / 2),
                       from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: false, hints: nil)
            NSGraphicsContext.restoreGraphicsState()
            let name = String(format: "%03d.png", i)
            try canvas.representation(using: .png, properties: [:])!.write(to: result.folder.appendingPathComponent(name))
            list += "file \(name)\nduration \(next - first.at)\n"
        }
        try list.write(to: result.folder.appendingPathComponent("images.ffconcat"), atomically: true, encoding: .utf8)
    }

    static func summarize(_ results: [Result], to file: URL) throws {
        func travel(_ positions: [CGFloat]) -> String {
            String(format: "%.0f", zip(positions, positions.dropFirst()).reduce(0) { $0 + abs($1.1 - $1.0) })
        }
        var text = """
        Distances are points on the screen. "Travel" adds up every move over the journey, there and back. The header's
        includes opening and collapsing; the tabs' covers the open panel only. "Settled" is how many milliseconds after the
        last click the picture stopped changing.

        | journey | place | panel heights | header travel | tabs travel | settled | focus | server-only bounds | server samples |
        | --- | --- | --- | --- | --- | --- | --- | --- | --- |

        """
        for r in results {
            let last = r.journey.clicks.last!.at
            let shown = r.frames.map(\.panel)
            let strays = r.serverBounds.filter { b in !shown.contains { abs($0.minY - b.bounds.minY) < 1 && abs($0.height - b.bounds.height) < 1 } }
            var heights: [CGFloat] = [], focus: [String] = []
            for f in r.frames {
                if heights.last != f.panel.height { heights.append(f.panel.height) }
                if focus.last != f.focus { focus.append(f.focus) }
            }
            let settled = r.frames.first { $0.image == r.frames.last!.image }!.at
            text += "| \(r.journey.name) | \(r.stage) | \(heights.map { String(format: "%.0f", $0) }.joined(separator: " → ")) | \(travel(r.frames.compactMap(\.headerY))) | \(travel(r.frames.compactMap(\.tabsY))) | \(String(format: "%.0f", max(0, settled - last) * 1000)) | \(focus.joined(separator: " → ")) | \(strays.count) | \(r.serverSamples) |\n"
        }
        text += "\n"
        for r in results where r.journey.name == "ticker" {
            let shifts = r.frames.map { $0.tickerShift.map { String(format: "%.0f", $0) } ?? "gone" }
            text += "Ticker text position per frame, \(r.stage): \(shifts.joined(separator: " "))\n"
        }
        try text.write(to: file, atomically: true, encoding: .utf8)
        print(text)
    }

    static func encodeVideos(_ folders: [URL]) {
        guard let ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].first(where: FileManager.default.isExecutableFile) else {
            return print("ffmpeg is not installed, so there are images and no videos")
        }
        DispatchQueue.concurrentPerform(iterations: folders.count) { i in
            let run = Process()
            run.executableURL = URL(fileURLWithPath: ffmpeg)
            run.currentDirectoryURL = folders[i]
            run.arguments = ["-v", "error", "-threads", "1", "-i", "images.ffconcat", "-vf", "fps=60", "-pix_fmt", "yuv420p", "journey.mp4"]
            do { try run.run(); run.waitUntilExit() } catch { print("no video for \(folders[i].lastPathComponent): \(error)") }
        }
    }
}

/// Polls the window server from its own thread, so a frame AppKit corrected in the same turn of the
/// run loop still shows up if the server ever held it.
final class ServerBounds: @unchecked Sendable {
    private let lock = NSLock()
    private var log: [(at: TimeInterval, bounds: NSRect)] = []
    private var samples = 0
    private var running = true

    init(window: Int) {
        let top = NSScreen.screens[0].frame.maxY
        Thread.detachNewThread { [self] in
            var ids = [UnsafeRawPointer(bitPattern: UInt(window))]
            let list = CFArrayCreate(nil, &ids, 1, nil)
            while lock.withLock({ running }) {
                if let info = (CGWindowListCreateDescriptionFromArray(list) as? [[String: Any]])?.first,
                   let raw = info[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: raw) {
                    let bounds = NSRect(x: r.minX, y: top - r.maxY, width: r.width, height: r.height)
                    lock.withLock {
                        samples += 1
                        if log.last?.bounds != bounds { log.append((CACurrentMediaTime(), bounds)) }
                    }
                }
                usleep(200)
            }
        }
    }

    func stop(since start: TimeInterval) -> ([(at: TimeInterval, bounds: NSRect)], Int) {
        lock.withLock {
            running = false
            return (log.map { ($0.at - start, $0.bounds) }, samples)
        }
    }
}

// MARK: - Finding landmarks in the picture

/// A picture's brightness, top row first.
struct Pixels: Equatable {
    let width: Int
    let height: Int
    let values: [UInt8]

    init(_ image: NSBitmapImageRep) {
        width = image.pixelsWide
        height = image.pixelsHigh
        let data = image.bitmapData!, stride = image.bytesPerRow
        var values = [UInt8](repeating: 0, count: width * height)
        for y in 0..<height {
            for x in 0..<width {
                let p = data + y * stride + x * 4
                values[y * width + x] = UInt8((Int(p[0]) + Int(p[1]) + Int(p[2])) / 3)
            }
        }
        self.values = values
    }

    private func patch(_ r: (x: Int, y: Int, w: Int, h: Int)) -> [Double]? {
        guard r.x >= 0, r.y >= 0, r.x + r.w <= width, r.y + r.h <= height else { return nil }
        var out: [Double] = []
        out.reserveCapacity(r.w * r.h)
        for y in r.y..<(r.y + r.h) { for x in r.x..<(r.x + r.w) { out.append(Double(values[y * width + x])) } }
        let mean = out.reduce(0, +) / Double(out.count)
        let size = out.reduce(0) { $0 + ($1 - mean) * ($1 - mean) }.squareRoot()
        return size < 1 ? nil : out.map { ($0 - mean) / size }
    }

    /// Where `region` of `reference` appears here, as its shift. Brightness does not matter, so a
    /// selected tab's label matches the same label unselected.
    func find(_ region: (x: Int, y: Int, w: Int, h: Int), of reference: Pixels, dx: ClosedRange<Int> = 0...0, dy: ClosedRange<Int> = 0...0) -> (x: Int, y: Int)? {
        guard let wanted = reference.patch(region) else { return nil }
        var best: (score: Double, x: Int, y: Int) = (0.8, 0, 0), found = false
        for y in dy { for x in dx {
            guard let here = patch((region.x + x, region.y + y, region.w, region.h)) else { continue }
            let score = zip(wanted, here).reduce(0) { $0 + $1.0 * $1.1 }
            if score > best.score { (best, found) = ((score, x, y), true) }
        } }
        return found ? (best.x, best.y) : nil
    }
}

/// The needs-you mark stands for the header and the Scheduled label for the tabs: neither changes
/// its drawing between journeys except in brightness.
@MainActor
struct Landmarks {
    private let before: Pixels
    private static let header = (x: 13, y: 12, w: 20, h: 20)
    private static let tabs = (x: 320, y: 50, w: 76, h: 20)
    private static let ticker = (x: 150, y: 14, w: 80, h: 16)
    private static let open: Pixels = {
        let stage = Stage(.top)
        defer { stage.close() }
        stage.click(.chevron)
        pump(0.3)
        return Pixels(stage.image())
    }()

    init(_ image: NSBitmapImageRep) {
        before = Pixels(image)
        _ = Self.open
    }

    func locate(in frame: inout Frame) {
        if let at = frame.pixels.find(Self.header, of: before, dy: -12...60) {
            frame.headerY = frame.panel.maxY - CGFloat(Self.header.y + at.y)
        }
        if let at = frame.pixels.find(Self.tabs, of: Self.open, dy: -50...60) {
            frame.tabsY = frame.panel.maxY - CGFloat(Self.tabs.y + at.y)
        }
        frame.tickerShift = (frame.pixels.find(Self.ticker, of: before, dx: -140...180)?.x).map { CGFloat($0) }
    }
}
