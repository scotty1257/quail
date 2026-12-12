// quail's macOS screen helper: reads and drives the desktop for quail's screen tools (issue #157).
//
// quail compiles this file with `swiftc -O` on first use (src/screen/index.ts) and caches the binary in its data
// folder under a name that carries the source's hash, so an edit here rebuilds it. One command per run, options on
// argv as `--name value`, one JSON object on stdout. A failure exits 1 with {"error": "...", "code": "..."}.
//
// Coordinates are global screen points with the origin at the top-left of the main display, the space that
// CGWindowList, the Accessibility API and CGEvent all share.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - Output

func writeJSON(_ object: [String: Any]) {
  let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
}

func succeed(_ object: [String: Any]) -> Never {
  writeJSON(object)
  exit(0)
}

func fail(_ message: String, code: String = "error") -> Never {
  writeJSON(["error": message, "code": code])
  exit(1)
}

let accessibilityHelp =
  "quail needs the Accessibility permission to read and control apps. Turn it on for the terminal app you run quail "
  + "in under System Settings → Privacy & Security → Accessibility, then restart that terminal app."
let screenRecordingHelp =
  "quail needs the Screen Recording permission to take screenshots. Turn it on for the terminal app you run quail "
  + "in under System Settings → Privacy & Security → Screen Recording, then restart that terminal app."

func requireAccessibility() {
  if !AXIsProcessTrusted() { fail(accessibilityHelp, code: "accessibility") }
}

func requireScreenRecording() {
  if !CGPreflightScreenCaptureAccess() { fail(screenRecordingHelp, code: "screen-recording") }
}

/// Plain words for the Accessibility errors an app gives back.
func axErrorText(_ error: AXError) -> String {
  switch error {
  case .cannotComplete: return "the app didn't answer (it may be busy or hung)"
  case .invalidUIElement: return "the element no longer exists"
  case .actionUnsupported, .attributeUnsupported: return "the element doesn't support that"
  case .apiDisabled: return "the Accessibility permission is off"
  case .notImplemented: return "the app doesn't support accessibility there"
  case .illegalArgument: return "the request was malformed"
  case .notificationUnsupported: return "the app doesn't send that notification"
  default: return "Accessibility error \(error.rawValue)"
  }
}

// MARK: - Which app input may go to

/// Private but long-stable: the app macOS holds responsible for a process (the terminal for a shell), the same one
/// the privacy settings ask about.
@_silgen_name("responsibility_get_pid_responsible_for_pid")
func responsibility_get_pid_responsible_for_pid(_ pid: pid_t) -> pid_t

func parentPid(_ pid: pid_t) -> pid_t? {
  var info = kinfo_proc()
  var size = MemoryLayout<kinfo_proc>.stride
  var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
  guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
  return info.kp_eproc.e_ppid
}

/// quail's own processes: every ancestor of this helper (node, the shell, the terminal app) and the app responsible
/// for each, which catches the terminal even when a tmux server or a terminal's own daemon sits between. Input must
/// never reach these: the model would be typing into its own conversation. Nil when the walk can't be completed (a
/// parent lookup failed before launchd, or macOS names no responsible app for this helper): callers then refuse.
func protectedPids() -> Set<Int>? {
  let me = responsibility_get_pid_responsible_for_pid(getpid())
  guard me > 0 else { return nil }
  var pids: Set<Int> = [Int(me)]
  var visited = Set<pid_t>()
  var pid = getppid()
  while pid != 1 {
    // pid 0 means the chain broke before launchd; a repeat or a very long chain means the table changed under us.
    guard pid > 1, visited.insert(pid).inserted, visited.count < 64 else { return nil }
    pids.insert(Int(pid))
    let responsible = responsibility_get_pid_responsible_for_pid(pid)
    if responsible > 1 { pids.insert(Int(responsible)) }
    guard let parent = parentPid(pid) else { return nil }
    pid = parent
  }
  return pids
}

/// Refuses `pid` when it is quail's own terminal (or one of its processes), and when that can't be ruled out.
func requireNotSelf(_ pid: Int) {
  guard let protected = protectedPids() else {
    fail("quail couldn't confirm the target isn't its own terminal", code: "self")
  }
  if protected.contains(pid) {
    fail("\(appName(pid)) is running quail itself; quail won't send it clicks or keys", code: "self")
  }
}

func appName(_ pid: Int) -> String {
  NSRunningApplication(processIdentifier: pid_t(pid))?.localizedName ?? "app \(pid)"
}

/// The frontmost app's pid, read fresh: NSWorkspace learns of activations through the run loop, which a command
/// line tool must turn for the answer to be current.
func frontmostPid() -> Int? {
  RunLoop.current.run(mode: .default, before: Date())
  return NSWorkspace.shared.frontmostApplication.map { Int($0.processIdentifier) }
}

func requireFront(_ pid: Int) {
  if frontmostPid() != pid { fail("\(appName(pid)) isn't in front; focus it first", code: "focus") }
}

/// Refuses input meant for quail's own terminal, for an app that quit or whose pid now belongs to another bundle, and
/// (unless `frontmost` is false) for an app that isn't in front, since keys and clicks land on whatever is in front.
/// `bundleId` is required whenever the app has one, so a pid reused by another app can't take the input.
///
/// This is checked before acting, and again just before each mouse-down and each shortcut key, but a gap remains:
/// another app can come to the front between the last check and the event reaching the window server (a few
/// milliseconds). Typed text avoids it by going to the target's process directly (postToPid).
func requireTarget(_ pid: Int, bundleId: String?, frontmost: Bool = true) {
  requireNotSelf(pid)
  guard let app = NSRunningApplication(processIdentifier: pid_t(pid)), !app.isTerminated else {
    fail("no app is running with pid \(pid); list apps again", code: "gone")
  }
  if let actual = app.bundleIdentifier, (bundleId ?? "").isEmpty {
    fail("--bundle is required for \(appName(pid)) (its bundle id is \(actual))", code: "usage")
  }
  if let wanted = bundleId, !wanted.isEmpty, app.bundleIdentifier != wanted {
    fail("pid \(pid) is now \(app.bundleIdentifier ?? "another app"), not \(wanted); list apps again", code: "gone")
  }
  if frontmost { requireFront(pid) }
}

/// The target of a keyboard, scroll or point-click command: --pid (required) and --bundle (checked when given).
func requireTargetOption(_ options: [String: String]) -> Int {
  guard let pid = intOption(options, "pid") else { fail("--pid is required", code: "usage") }
  requireTarget(pid, bundleId: options["bundle"])
  return pid
}

/// A click or scroll at `point` must land on the target's own window. Hit-tests every on-screen window at every
/// level, front to back (menus, panels and the Dock included), skipping fully transparent ones, and refuses unless
/// the topmost one under the point is the target's. Refuses too when no window is there; the bare desktop is a
/// Finder window, so this only happens off every screen.
func requirePointOwnedBy(_ pid: Int, _ point: CGPoint) {
  let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
  let hit = info.first { window in
    let alpha = window[kCGWindowAlpha as String] as? Double ?? 1
    return alpha > 0 && windowBounds(window).contains(point)
  }
  let where_ = "\(Int(point.x)),\(Int(point.y))"
  guard let window = hit else { fail("nothing is on screen at \(where_)", code: "focus") }
  let owner = window[kCGWindowOwnerPID as String] as? Int ?? 0
  if owner != pid {
    let name = window[kCGWindowOwnerName as String] as? String ?? appName(owner)
    fail("the point \(where_) is over \(name)'s window, not \(appName(pid))'s", code: "focus")
  }
}

// MARK: - Arguments

/// Flags that take no value; every other `--name` takes the next argument whatever it looks like (text can start with -).
let valuelessFlags: Set<String> = ["screen"]

func parseOptions(_ argv: [String]) -> [String: String] {
  var options: [String: String] = [:]
  var i = 0
  while i < argv.count {
    let token = argv[i]
    guard token.hasPrefix("--") else { fail("unexpected argument \(token)", code: "usage") }
    let name = String(token.dropFirst(2))
    if valuelessFlags.contains(name) {
      options[name] = "true"
      i += 1
      continue
    }
    guard i + 1 < argv.count else { fail("--\(name) needs a value", code: "usage") }
    options[name] = argv[i + 1]
    i += 2
  }
  return options
}

func intOption(_ options: [String: String], _ name: String) -> Int? {
  guard let raw = options[name] else { return nil }
  guard let value = Int(raw) else { fail("--\(name) must be a whole number, not \(raw)", code: "usage") }
  return value
}

func doubleOption(_ options: [String: String], _ name: String) -> Double? {
  guard let raw = options[name] else { return nil }
  guard let value = Double(raw) else { fail("--\(name) must be a number, not \(raw)", code: "usage") }
  return value
}

func requiredDouble(_ options: [String: String], _ name: String) -> Double {
  guard let value = doubleOption(options, name) else { fail("--\(name) is required", code: "usage") }
  return value
}

// MARK: - Geometry

func rectJSON(_ r: CGRect) -> [String: Any] {
  ["x": Int(r.origin.x.rounded()), "y": Int(r.origin.y.rounded()), "w": Int(r.width.rounded()), "h": Int(r.height.rounded())]
}

/// Every active display's bounds in global points.
func displayBounds() -> [CGRect] {
  var count: UInt32 = 0
  CGGetActiveDisplayList(0, nil, &count)
  var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
  CGGetActiveDisplayList(count, &ids, &count)
  return ids.map { CGDisplayBounds($0) }
}

func isOnScreen(_ r: CGRect, _ screens: [CGRect]) -> Bool {
  screens.contains { $0.intersects(r) }
}

// MARK: - apps, windows, perms

func listApps() -> Never {
  let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
  let apps = NSWorkspace.shared.runningApplications
    .filter { $0.activationPolicy == .regular }
    .map { app -> [String: Any] in
      [
        "name": app.localizedName ?? "",
        "bundleId": app.bundleIdentifier ?? NSNull(),
        "pid": Int(app.processIdentifier),
        "frontmost": app.processIdentifier == front,
      ]
    }
  succeed(["apps": apps])
}

/// On-screen windows at the normal level (0), front to back, as CGWindowList reports them.
func cgWindows() -> [[String: Any]] {
  let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
  return (info as? [[String: Any]] ?? []).filter { ($0[kCGWindowLayer as String] as? Int) == 0 }
}

func windowBounds(_ window: [String: Any]) -> CGRect {
  guard let dict = window[kCGWindowBounds as String] as? NSDictionary,
    let rect = CGRect(dictionaryRepresentation: dict as CFDictionary)
  else { return .zero }
  return rect
}

func listWindows() -> Never {
  let windows = cgWindows().map { w -> [String: Any] in
    var out: [String: Any] = [
      "id": w[kCGWindowNumber as String] as? Int ?? 0,
      "pid": w[kCGWindowOwnerPID as String] as? Int ?? 0,
      "app": w[kCGWindowOwnerName as String] as? String ?? "",
      "bounds": rectJSON(windowBounds(w)),
    ]
    if let title = w[kCGWindowName as String] as? String { out["title"] = title }
    return out
  }
  succeed(["windows": windows, "titles": CGPreflightScreenCaptureAccess()])
}

func perms() -> Never {
  succeed(["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()])
}

// MARK: - Accessibility

/// Private but long-stable: the CGWindowID behind an AXWindow, so `--window` can name the same window as `windows`.
@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
  var value: AnyObject?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func stringAttribute(_ element: AXUIElement, _ name: String) -> String? {
  guard let value = attribute(element, name) else { return nil }
  if let s = value as? String { return s }
  if let n = value as? NSNumber {
    // Scroll bars and sliders report doubles such as 0.1851851791143417; three places say as much.
    let d = n.doubleValue
    return d == d.rounded() ? n.stringValue : String(format: "%.3g", d)
  }
  return nil
}

func boolAttribute(_ element: AXUIElement, _ name: String) -> Bool? {
  (attribute(element, name) as? NSNumber)?.boolValue
}

func children(_ element: AXUIElement) -> [AXUIElement] {
  attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
}

func frame(_ element: AXUIElement) -> CGRect? {
  guard let p = attribute(element, kAXPositionAttribute), let s = attribute(element, kAXSizeAttribute),
    CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID()
  else { return nil }
  var point = CGPoint.zero
  var size = CGSize.zero
  AXValueGetValue(p as! AXValue, .cgPoint, &point)
  AXValueGetValue(s as! AXValue, .cgSize, &size)
  return CGRect(origin: point, size: size)
}

func windowID(_ window: AXUIElement) -> Int {
  var id: CGWindowID = 0
  return _AXUIElementGetWindow(window, &id) == .success ? Int(id) : 0
}

func truncate(_ s: String, _ limit: Int = 80) -> String {
  let flat = s.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
  return flat.count > limit ? String(flat.prefix(limit - 1)) + "…" : flat
}

func appElement(_ pid: Int) -> AXUIElement {
  if kill(pid_t(pid), 0) != 0 { fail("no app is running with pid \(pid); list apps again", code: "gone") }
  let app = AXUIElementCreateApplication(pid_t(pid))
  AXUIElementSetMessagingTimeout(app, 3)
  return app
}

/// The window `tree` reads: the one with `windowId`, else the focused window, else the main one, else the first.
func pickWindow(_ app: AXUIElement, windowId: Int?) -> AXUIElement? {
  if let wanted = windowId { return findWindow(app, id: wanted) }
  for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
    if let value = attribute(app, name), CFGetTypeID(value) == AXUIElementGetTypeID() { return (value as! AXUIElement) }
  }
  var value: AnyObject?
  let result = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value)
  if result != .success, result != .noValue { fail("couldn't read the app's windows: \(axErrorText(result))") }
  return (value as? [AXUIElement])?.first
}

/// The window or sheet with CGWindowID `id`. A sheet (a save dialog) is its own CG window but is missing from
/// AXWindows: it is a child of its document window, and often the app's focused window.
func findWindow(_ app: AXUIElement, id: Int) -> AXUIElement? {
  let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
  var candidates = windows
  for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
    if let value = attribute(app, name), CFGetTypeID(value) == AXUIElementGetTypeID() {
      candidates.append(value as! AXUIElement)
    }
  }
  for window in windows {
    candidates += children(window).filter { stringAttribute($0, kAXRoleAttribute) == "AXSheet" }
  }
  return candidates.first { windowID($0) == id }
}

/// Roles that only group other elements: without text of their own and with a single child they add nothing.
let containerRoles: Set<String> = [
  "AXGroup", "AXScrollArea", "AXSplitGroup", "AXLayoutArea", "AXLayoutItem", "AXUnknown", "AXGenericElement",
]

/// What a numbered element looked like when `tree` listed it. `press` and `click --element` act only when the element
/// found again by its path still looks the same, so a number never lands on a different control.
struct Snapshot: Codable {
  struct Entry: Codable {
    var path: [Int]
    var role: String
    var texts: [String: String]
    var frame: [Double]
  }
  var id: String
  var pid: Int
  var bundleId: String?
  var windowId: Int
  var elements: [String: Entry]
}

/// A frame may drift this many points (a window nudged, a scroll bar resized) and still be the same element.
let frameTolerance = 4.0

/// The snapshot file the caller owns (one per quail session, in a private folder): --state is required.
func statePath(_ options: [String: String]) -> URL {
  guard let path = options["state"], !path.isEmpty else { fail("--state is required", code: "usage") }
  return URL(fileURLWithPath: path)
}

func saveSnapshot(_ snapshot: Snapshot, to url: URL) {
  guard let data = try? JSONEncoder().encode(snapshot) else { fail("couldn't save the element list") }
  do {
    try data.write(to: url, options: .atomic)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  } catch {
    fail("couldn't save the element list to \(url.path): \(error.localizedDescription)")
  }
}

/// Title, description, value and placeholder, each truncated, under the keys the JSON uses.
func elementTexts(_ element: AXUIElement) -> [String: String] {
  var texts: [String: String] = [:]
  for (key, name) in [
    ("title", kAXTitleAttribute), ("description", kAXDescriptionAttribute), ("value", kAXValueAttribute),
    ("label", "AXPlaceholderValue"),
  ] {
    if let s = stringAttribute(element, name), !s.isEmpty { texts[key] = truncate(s) }
  }
  return texts
}

func tree(_ options: [String: String]) -> Never {
  requireAccessibility()
  guard let pid = intOption(options, "pid") else { fail("--pid is required", code: "usage") }
  let state = statePath(options)
  let maxElements = intOption(options, "max") ?? 300
  let maxDepth = intOption(options, "depth") ?? 12
  let app = appElement(pid)
  guard let window = pickWindow(app, windowId: intOption(options, "window")) else {
    if let id = options["window"] { fail("app \(pid) has no window \(id); list windows again", code: "gone") }
    fail("app \(pid) has no open window", code: "gone")
  }
  let screens = displayBounds()
  var elements: [[String: Any]] = []
  var entries: [String: Snapshot.Entry] = [:]
  var truncated = false

  func walk(_ element: AXUIElement, path: [Int], depth: Int, level: Int) {
    if elements.count >= maxElements {
      truncated = true
      return
    }
    let bounds = frame(element)
    if let b = bounds, b.width < 1 || b.height < 1 || !isOnScreen(b, screens) { return }
    let role = stringAttribute(element, kAXRoleAttribute) ?? "AXUnknown"
    let kids = depth < maxDepth ? children(element) : []
    let texts = elementTexts(element)
    let bare = containerRoles.contains(role) && texts.isEmpty && kids.count <= 1
    var childLevel = level
    if let b = bounds, !bare {
      let n = elements.count + 1
      var out: [String: Any] = ["n": n, "depth": level, "role": role, "bounds": rectJSON(b)]
      if let subrole = stringAttribute(element, kAXSubroleAttribute) { out["subrole"] = subrole }
      for (key, value) in texts { out[key] = value }
      if boolAttribute(element, kAXEnabledAttribute) == false { out["enabled"] = false }
      if boolAttribute(element, kAXFocusedAttribute) == true { out["focused"] = true }
      elements.append(out)
      entries[String(n)] = Snapshot.Entry(
        path: path, role: role, texts: texts,
        frame: [Double(b.origin.x), Double(b.origin.y), Double(b.width), Double(b.height)])
      childLevel = level + 1
    }
    for (i, child) in kids.enumerated() { walk(child, path: path + [i], depth: depth + 1, level: childLevel) }
  }

  walk(window, path: [], depth: 0, level: 0)
  let id = windowID(window)
  let snapshotId = String(UUID().uuidString.prefix(8)).lowercased()
  let bundleId = NSRunningApplication(processIdentifier: pid_t(pid))?.bundleIdentifier
  saveSnapshot(
    Snapshot(id: snapshotId, pid: pid, bundleId: bundleId, windowId: id, elements: entries), to: state)
  succeed(["pid": pid, "window": id, "snapshot": snapshotId, "elements": elements, "truncated": truncated])
}

/// Element `n` of the snapshot named by --snapshot, found again by its path. Fails as `gone` when the snapshot is not
/// the latest, the app or window changed, or the element no longer has the role, text and place it was listed with.
func resolveElement(_ n: Int, _ options: [String: String]) -> (AXUIElement, Snapshot) {
  let state = statePath(options)
  guard let wanted = options["snapshot"], !wanted.isEmpty else { fail("--snapshot is required", code: "usage") }
  guard let data = try? Data(contentsOf: state), let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data)
  else { fail("there is no element list yet; read the window's tree first", code: "gone") }
  guard snapshot.id == wanted else {
    fail("snapshot \(wanted) is out of date (the latest is \(snapshot.id)); read the tree again", code: "gone")
  }
  guard let entry = snapshot.elements[String(n)] else {
    fail("element \(n) isn't in snapshot \(wanted); look again", code: "gone")
  }
  let gone = "element \(n) is gone or changed; look again"
  requireNotSelf(snapshot.pid)
  let running = NSRunningApplication(processIdentifier: pid_t(snapshot.pid))
  if running == nil || running?.bundleIdentifier != snapshot.bundleId { fail(gone, code: "gone") }
  guard snapshot.windowId != 0 else {
    fail("quail can't find that window again to act on element \(n); click a point instead", code: "gone")
  }
  let app = appElement(snapshot.pid)
  guard var current = findWindow(app, id: snapshot.windowId) else { fail(gone, code: "gone") }
  for index in entry.path {
    let kids = children(current)
    guard index < kids.count else { fail(gone, code: "gone") }
    current = kids[index]
  }
  let role = stringAttribute(current, kAXRoleAttribute) ?? ""
  if !sameElement(entry, role: role, texts: elementTexts(current), frame: frame(current)) { fail(gone, code: "gone") }
  return (current, snapshot)
}

/// Whether an element found again by its path is still the one `tree` listed: same role, same texts, and a frame
/// within `frameTolerance` points on every edge. Mirrored by sameElement in src/screen/geometry.ts, which is tested.
func sameElement(_ entry: Snapshot.Entry, role: String, texts: [String: String], frame now: CGRect?) -> Bool {
  guard role == entry.role, texts == entry.texts, let now = now, entry.frame.count == 4 else { return false }
  let then = entry.frame
  let moved = [Double(now.origin.x) - then[0], Double(now.origin.y) - then[1], Double(now.width) - then[2],
    Double(now.height) - then[3]]
  return moved.allSatisfy { abs($0) <= frameTolerance }
}

func actions(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
  return names as? [String] ?? []
}

func press(_ options: [String: String]) -> Never {
  requireAccessibility()
  guard let n = intOption(options, "element") else { fail("--element is required", code: "usage") }
  let (element, _) = resolveElement(n, options)
  guard actions(element).contains(kAXPressAction) else {
    fail("element \(n) can't be pressed; click it instead", code: "unsupported")
  }
  let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
  if result != .success { fail("pressing element \(n) failed: \(axErrorText(result))") }
  succeed(["ok": true, "element": n, "via": "press"])
}

// MARK: - Mouse and keyboard

func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int) {
  guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
  else { return }
  event.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
  event.post(tap: .cghidEventTap)
}

/// Clicks `point` for `pid`, re-checking just before each mouse-down that the app is still in front and still owns the
/// point, to narrow the gap described at requireTarget.
func clickAt(_ point: CGPoint, right: Bool, count: Int, for pid: Int) {
  let button: CGMouseButton = right ? .right : .left
  let down: CGEventType = right ? .rightMouseDown : .leftMouseDown
  let up: CGEventType = right ? .rightMouseUp : .leftMouseUp
  postMouse(.mouseMoved, at: point, button: button, clickState: 0)
  usleep(30_000)
  for click in 1...max(1, count) {
    requireFront(pid)
    requirePointOwnedBy(pid, point)
    postMouse(down, at: point, button: button, clickState: click)
    usleep(20_000)
    postMouse(up, at: point, button: button, clickState: click)
    usleep(40_000)
  }
}

func click(_ options: [String: String]) -> Never {
  requireAccessibility()
  let button = options["button"] ?? "left"
  guard button == "left" || button == "right" else { fail("--button must be left or right", code: "usage") }
  let count = intOption(options, "count") ?? 1
  guard count == 1 || count == 2 else { fail("--count must be 1 or 2", code: "usage") }
  if let n = intOption(options, "element") {
    let (element, snapshot) = resolveElement(n, options)
    if button == "left", count == 1, actions(element).contains(kAXPressAction),
      AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
    {
      succeed(["ok": true, "element": n, "via": "press"])
    }
    guard let b = frame(element) else { fail("element \(n) has no position to click", code: "unsupported") }
    let centre = CGPoint(x: b.midX, y: b.midY)
    requireTarget(snapshot.pid, bundleId: snapshot.bundleId)
    requirePointOwnedBy(snapshot.pid, centre)
    clickAt(centre, right: button == "right", count: count, for: snapshot.pid)
    succeed(["ok": true, "element": n, "via": "click", "x": Int(centre.x), "y": Int(centre.y)])
  }
  let point = CGPoint(x: requiredDouble(options, "x"), y: requiredDouble(options, "y"))
  let pid = requireTargetOption(options)
  requirePointOwnedBy(pid, point)
  clickAt(point, right: button == "right", count: count, for: pid)
  succeed(["ok": true, "x": point.x, "y": point.y])
}

let keyCodes: [String: CGKeyCode] = [
  "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05, "z": 0x06, "x": 0x07, "c": 0x08, "v": 0x09,
  "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10, "t": 0x11, "1": 0x12, "2": 0x13, "3": 0x14,
  "4": 0x15, "6": 0x16, "5": 0x17, "=": 0x18, "9": 0x19, "7": 0x1A, "-": 0x1B, "8": 0x1C, "0": 0x1D, "]": 0x1E,
  "o": 0x1F, "u": 0x20, "[": 0x21, "i": 0x22, "p": 0x23, "l": 0x25, "j": 0x26, "'": 0x27, "k": 0x28, ";": 0x29,
  "\\": 0x2A, ",": 0x2B, "/": 0x2C, "n": 0x2D, "m": 0x2E, ".": 0x2F, "`": 0x32,
  "return": 0x24, "enter": 0x24, "tab": 0x30, "space": 0x31, "delete": 0x33, "backspace": 0x33, "esc": 0x35,
  "escape": 0x35, "forwarddelete": 0x75, "home": 0x73, "end": 0x77, "pageup": 0x74, "pagedown": 0x79,
  "left": 0x7B, "right": 0x7C, "down": 0x7D, "up": 0x7E,
  "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76, "f5": 0x60, "f6": 0x61, "f7": 0x62, "f8": 0x64, "f9": 0x65,
  "f10": 0x6D, "f11": 0x67, "f12": 0x6F,
]

let modifierFlags: [String: CGEventFlags] = [
  "cmd": .maskCommand, "command": .maskCommand, "shift": .maskShift, "alt": .maskAlternate, "option": .maskAlternate,
  "opt": .maskAlternate, "ctrl": .maskControl, "control": .maskControl, "fn": .maskSecondaryFn,
]

/// Typed text goes straight to the target's process (postToPid), so a focus change mid-way can't send it elsewhere.
/// Shortcuts can't: an app only runs menu shortcuts such as cmd+w for events from the system queue (measured in
/// TextEdit), so a combo with modifiers goes through the HID tap, after requireTarget checked the app is in front.
func postKey(_ code: CGKeyCode, flags: CGEventFlags, to pid: Int) {
  for down in [true, false] {
    guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { continue }
    event.flags = flags
    if flags.isEmpty {
      event.postToPid(pid_t(pid))
    } else {
      if down { requireFront(pid) }
      event.post(tap: .cghidEventTap)
    }
    usleep(12_000)
  }
  usleep(100_000)
}

func key(_ options: [String: String]) -> Never {
  requireAccessibility()
  guard let combo = options["combo"], !combo.isEmpty else { fail("--combo is required", code: "usage") }
  // Mirrored by parseKeyCombo in src/screen/index.ts, which checks a combo before the helper runs.
  var parts = combo.lowercased().split(separator: "+", omittingEmptySubsequences: false).map(String.init)
  if parts.contains("") { fail("\(combo) has an empty part; write keys like cmd+shift+t", code: "usage") }
  guard let last = parts.popLast() else { fail("--combo is empty", code: "usage") }
  var flags: CGEventFlags = []
  for name in parts {
    guard let flag = modifierFlags[name] else {
      fail("\(name) in \(combo) isn't a modifier; use cmd, shift, alt, ctrl or fn", code: "usage")
    }
    flags.insert(flag)
  }
  guard let code = keyCodes[last] else {
    fail(
      "unknown key \(last) in \(combo); use a letter, a digit or a name like return, tab, esc, space, delete, left or f5",
      code: "usage")
  }
  let pid = requireTargetOption(options)
  postKey(code, flags: flags, to: pid)
  succeed(["ok": true, "combo": combo])
}

/// Typed as Unicode strings, so any character arrives as itself whatever the keyboard layout; newlines press Return.
func typeText(_ options: [String: String]) -> Never {
  requireAccessibility()
  guard let raw = options["text"] else { fail("--text is required", code: "usage") }
  let pid = requireTargetOption(options)
  let text = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
  let lines = text.components(separatedBy: "\n")
  for (i, line) in lines.enumerated() {
    if i > 0 { postKey(0x24, flags: [], to: pid) }
    var units = Array(line.utf16)
    while !units.isEmpty {
      // CGEvent carries at most 20 UTF-16 units per event.
      var end = min(20, units.count)
      if end < units.count, UTF16.isLeadSurrogate(units[end - 1]) { end -= 1 }
      let chunk = Array(units[0..<end])
      units.removeFirst(end)
      for down in [true, false] {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else { continue }
        event.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        event.postToPid(pid_t(pid))
        usleep(5_000)
      }
      usleep(15_000)
    }
  }
  // Posted events are delivered asynchronously; exiting at once dropped the last character in TextEdit.
  usleep(150_000)
  succeed(["ok": true, "typed": text.count])
}

/// Positive dy scrolls down (toward the end of a page), positive dx scrolls right; both count lines.
func scroll(_ options: [String: String]) -> Never {
  requireAccessibility()
  let dy = Int32(doubleOption(options, "dy") ?? 0)
  let dx = Int32(doubleOption(options, "dx") ?? 0)
  let pid = requireTargetOption(options)
  // Scrolling goes to the window under the mouse, so that must be the target's.
  guard let mouse = CGEvent(source: nil)?.location else {
    fail("quail couldn't tell where the mouse is, so it won't scroll", code: "focus")
  }
  requirePointOwnedBy(pid, mouse)
  guard
    let event = CGEvent(
      scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)
  else { fail("couldn't create a scroll event") }
  event.post(tap: .cghidEventTap)
  succeed(["ok": true, "dx": Int(dx), "dy": Int(dy)])
}

func focus(_ options: [String: String]) -> Never {
  guard let wanted = options["app"], !wanted.isEmpty else { fail("--app is required", code: "usage") }
  let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
  let match =
    apps.first { Int($0.processIdentifier) == Int(wanted) }
    ?? apps.first { $0.bundleIdentifier?.lowercased() == wanted.lowercased() }
    ?? apps.first { $0.localizedName?.lowercased() == wanted.lowercased() }
  guard let app = match else { fail("no running app matches \(wanted); list apps first", code: "gone") }
  // Bringing quail's own terminal forward would put the model's next keys into its own conversation.
  requireNotSelf(Int(app.processIdentifier))
  app.unhide()
  app.activate(options: [.activateAllWindows])
  if AXIsProcessTrusted() {
    let element = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetAttributeValue(element, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  }
  // Activation lands asynchronously; give it a moment so the caller's next action goes to this app.
  for _ in 0..<20 {
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier { break }
    RunLoop.current.run(until: Date().addingTimeInterval(0.05))
  }
  succeed([
    "ok": true, "name": app.localizedName ?? "", "pid": Int(app.processIdentifier),
    "frontmost": NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier,
  ])
}

// MARK: - Screenshot

struct Capture {
  var image: CGImage
  /// Where the captured area starts, in global screen points.
  var origin: CGPoint
  /// The captured area's size in points.
  var size: CGSize
}

/// Image pixels per screen point: the display's own density, lowered so the long edge fits in `maxPixels`.
func pixelsPerPoint(_ size: CGSize, backing: CGFloat, maxPixels: Int) -> CGFloat {
  let longEdge = max(size.width, size.height)
  guard longEdge > 0 else { return 1 }
  return min(backing, CGFloat(maxPixels) / longEdge)
}

func backingScale() -> CGFloat {
  NSScreen.main?.backingScaleFactor ?? 2
}

/// How long one capture may take before the helper gives up on it (quail's own timeout is 30 s).
let captureSeconds = 12.0

/// Runs async work from this synchronous command line tool, giving up after `captureSeconds`.
func blocking<T>(_ work: @escaping () async throws -> T) throws -> T {
  let semaphore = DispatchSemaphore(value: 0)
  var result: Result<T, Error>?
  Task {
    do { result = .success(try await work()) } catch { result = .failure(error) }
    semaphore.signal()
  }
  if semaphore.wait(timeout: .now() + captureSeconds) == .timedOut {
    throw NSError(domain: "quail", code: 2, userInfo: [NSLocalizedDescriptionKey: "the capture took too long"])
  }
  return try result!.get()
}

/// The screencapture child, so a SIGTERM from quail's timeout takes it down too instead of leaving it running.
var screencaptureChild: pid_t = 0

func captureWithScreenCaptureKit(windowId: Int?, maxPixels: Int) throws -> Capture {
  try blocking {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    let filter: SCContentFilter
    let area: CGRect
    if let id = windowId {
      guard let window = content.windows.first(where: { Int($0.windowID) == id }) else {
        throw NSError(domain: "quail", code: 1, userInfo: [NSLocalizedDescriptionKey: "window \(id) isn't on screen"])
      }
      filter = SCContentFilter(desktopIndependentWindow: window)
      area = window.frame
    } else {
      let main = CGMainDisplayID()
      guard let display = content.displays.first(where: { $0.displayID == main }) ?? content.displays.first else {
        throw NSError(domain: "quail", code: 1, userInfo: [NSLocalizedDescriptionKey: "no display to capture"])
      }
      filter = SCContentFilter(display: display, excludingWindows: [])
      area = CGDisplayBounds(display.displayID)
    }
    let k = pixelsPerPoint(area.size, backing: backingScale(), maxPixels: maxPixels)
    let config = SCStreamConfiguration()
    config.width = max(1, Int((area.width * k).rounded()))
    config.height = max(1, Int((area.height * k).rounded()))
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    return Capture(image: image, origin: area.origin, size: area.size)
  }
}

/// The fallback: the screencapture tool, then a CoreGraphics resize to fit `maxPixels`.
func captureWithScreencapture(windowId: Int?, maxPixels: Int, out: String) -> Capture? {
  let area: CGRect
  var args = ["-x", "-o"]
  if let id = windowId {
    guard let window = cgWindows().first(where: { ($0[kCGWindowNumber as String] as? Int) == id }) else {
      return nil
    }
    area = windowBounds(window)
    args.append("-l\(id)")
  } else {
    area = CGDisplayBounds(CGMainDisplayID())
    args.append("-m")
  }
  args.append(out)
  let process = Process()
  process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  process.arguments = args
  guard (try? process.run()) != nil else { return nil }
  screencaptureChild = process.processIdentifier
  let deadline = Date().addingTimeInterval(captureSeconds)
  while process.isRunning, Date() < deadline { usleep(50_000) }
  if process.isRunning {
    process.terminate()
    return nil
  }
  screencaptureChild = 0
  guard process.terminationStatus == 0,
    let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: out) as CFURL, nil),
    let full = CGImageSourceCreateImageAtIndex(source, 0, nil)
  else { return nil }
  let k = pixelsPerPoint(area.size, backing: CGFloat(full.width) / max(area.width, 1), maxPixels: maxPixels)
  let width = max(1, Int((area.width * k).rounded()))
  let height = max(1, Int((area.height * k).rounded()))
  guard width != full.width || height != full.height else { return Capture(image: full, origin: area.origin, size: area.size) }
  guard
    let context = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { return nil }
  context.interpolationQuality = .high
  context.draw(full, in: CGRect(x: 0, y: 0, width: width, height: height))
  guard let scaled = context.makeImage() else { return nil }
  return Capture(image: scaled, origin: area.origin, size: area.size)
}

func writePNG(_ image: CGImage, to path: String) -> Bool {
  let url = URL(fileURLWithPath: path)
  guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
    return false
  }
  CGImageDestinationAddImage(dest, image, nil)
  return CGImageDestinationFinalize(dest)
}

func screenshot(_ options: [String: String]) -> Never {
  requireScreenRecording()
  // ScreenCaptureKit's window filters assert unless this process has a window server connection, which AppKit opens.
  _ = NSApplication.shared
  guard let out = options["out"], !out.isEmpty else { fail("--out is required", code: "usage") }
  guard out.hasPrefix("/") else { fail("--out must be an absolute path", code: "usage") }
  let maxPixels = intOption(options, "max") ?? 1280
  guard maxPixels >= 16 else { fail("--max must be at least 16", code: "usage") }
  // A failed capture removes what it half-wrote, but never a file that was there before.
  let existed = FileManager.default.fileExists(atPath: out)
  func failCleanly(_ message: String, code: String = "error") -> Never {
    if !existed { try? FileManager.default.removeItem(atPath: out) }
    fail(message, code: code)
  }
  let windowId = options["screen"] == nil ? intOption(options, "window") : nil
  var capture: Capture
  var via = "screencapturekit"
  do {
    capture = try captureWithScreenCaptureKit(windowId: windowId, maxPixels: maxPixels)
  } catch {
    guard let fallback = captureWithScreencapture(windowId: windowId, maxPixels: maxPixels, out: out) else {
      if let id = windowId { failCleanly("window \(id) isn't on screen; list windows again", code: "gone") }
      failCleanly("couldn't capture the screen: \(error.localizedDescription)")
    }
    capture = fallback
    via = "screencapture"
  }
  guard writePNG(capture.image, to: out) else { failCleanly("couldn't write \(out)") }
  try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: out)
  let scale = capture.size.width / CGFloat(max(capture.image.width, 1))
  succeed([
    "path": out, "width": capture.image.width, "height": capture.image.height,
    "scale": NSDecimalNumber(string: String(format: "%.4f", Double(scale))),
    "origin": ["x": Int(capture.origin.x.rounded()), "y": Int(capture.origin.y.rounded())],
    "via": via,
  ])
}

// MARK: - Main

// Everything this helper creates (snapshots, screenshots, screencapture's output) is the user's alone: 0600.
umask(0o077)

signal(SIGTERM) { _ in
  if screencaptureChild > 0 { kill(screencaptureChild, SIGTERM) }
  _exit(1)
}

let argv = Array(CommandLine.arguments.dropFirst())
guard let command = argv.first else {
  fail("usage: helper <apps|windows|tree|press|screenshot|click|type|key|scroll|focus|perms> [--option value]", code: "usage")
}
let options = parseOptions(Array(argv.dropFirst()))
switch command {
case "apps": listApps()
case "windows": listWindows()
case "perms": perms()
case "tree": tree(options)
case "press": press(options)
case "screenshot": screenshot(options)
case "click": click(options)
case "type": typeText(options)
case "key": key(options)
case "scroll": scroll(options)
case "focus": focus(options)
default: fail("unknown command \(command)", code: "usage")
}
