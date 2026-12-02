// An accessory app shows no menu bar, but AppKit still routes Command-key equivalents through
// the main menu. Without an Edit menu, Cut, Copy, Paste, Select All, and Undo do nothing in the
// widget's text fields, and AppKit has nowhere to add its Start Dictation item.

import AppKit

func makeMainMenu() -> NSMenu {
    let edit = NSMenu(title: "Edit")
    edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    edit.addItem(.separator())
    edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

    let main = NSMenu()
    main.addItem(NSMenuItem(title: "oo-widget", action: nil, keyEquivalent: ""))
    let editItem = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
    editItem.submenu = edit
    main.addItem(editItem)
    return main
}
