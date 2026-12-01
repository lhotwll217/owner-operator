# apps/widget — macOS floating HUD

Always-on-top SwiftUI panel (borderless `NSPanel`, all Spaces). Collapses to a bar, expands to the
current session state. Read-only over coding transcripts; owner state (mark done, rename a title)
goes through the daemon.

## Thin client over the daemon

Owns no state — the daemon does.

- port — `~/.owner-operator/daemon.json`
- live — SSE `/events`; short poll as fallback

UI (layout, controls, animation) lives in [`Sources/oo-widget/UI.swift`](Sources/oo-widget/UI.swift), not here.

## Build · run · test

Needs the loopback daemon + a GUI session. SwiftPM — no Xcode project, no signing.

```sh
make run       # launch
make once      # print the session state and exit — headless smoke test
make install   # pins HEAD as the runtime and installs its widget + daemon LaunchAgents; make uninstall removes both
swift test     # unit tests — sections, decode, owner writes, snooze presets, fresh-window
```

`swift test` needs XCTest (Xcode, not CLT): `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test`.
Behavior and wire ownership live in [`docs/widget.md`](../../docs/widget.md).

## Notes

- Read-only over your sessions. Owner actions write only owner state: mark done and snooze
  (hover a row), and rename (the row's context menu; your title shows instead of the AI's — which
  keeps titling underneath as an audit trail — until you clear the rename via an empty title or
  Use AI title). Clicking a row opens its thread when it has a link.
- The bar's bubble asks the Operator a one-off question and shows only its answer
  ([`docs/widget.md`](../../docs/widget.md#ask)).
- Not WidgetKit — can't float on top or hold a live connection.
