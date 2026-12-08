/**
 * Per-OS helper programs that draw the tray / menu-bar icon. Each is a tiny script run by an interpreter the OS already has
 * (macOS: osascript JXA, Windows: PowerShell, Linux: python3 with GTK and AppIndicator), so the Link binary needs no native dependency.
 *
 * Protocol (same on every OS): the first argument is a view file. Node writes {"tooltip", "items":[{id,label,enabled?,separator?}]} there;
 * the helper polls the file twice a second and rebuilds the menu when it changes. The helper prints one JSON line per event to stdout:
 * {"type":"ready"}, {"type":"click","id":"..."}, or {"type":"unavailable","reason":"..."} when it cannot show an icon.
 *
 * NOT VERIFIED on a real macOS, Windows or Linux desktop in this repository (see docs/DESKTOP-LINK.md section 4).
 */
export const MAC_JXA = String.raw`
ObjC.import('Cocoa');
ObjC.import('Foundation');
function out(o) { var s = JSON.stringify(o) + "\n"; $.NSFileHandle.fileHandleWithStandardOutput.writeData($(s).dataUsingEncoding($.NSUTF8StringEncoding)); }
function run(argv) {
  var viewFile = argv[0];
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var item = $.NSStatusBar.systemStatusBar.statusItemWithLength($.NSVariableStatusItemLength);
  item.button.title = "Kazini";
  var last = "";
  ObjC.registerSubclass({
    name: 'KaziniTrayTarget',
    methods: {
      'click:': { types: ['void', ['id']], implementation: function (sender) { out({ type: 'click', id: ObjC.unwrap(sender.representedObject) }); } },
      'tick:': { types: ['void', ['id']], implementation: function (t) {
        var raw = $.NSString.stringWithContentsOfFileEncodingError(viewFile, $.NSUTF8StringEncoding, null);
        if (!raw) return;
        var s = ObjC.unwrap(raw);
        if (s === last) return; last = s;
        var view = JSON.parse(s);
        item.button.toolTip = view.tooltip;
        var menu = $.NSMenu.alloc.init; menu.autoenablesItems = false;
        view.items.forEach(function (it) {
          if (it.separator) { menu.addItem($.NSMenuItem.separatorItem); return; }
          var mi = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(it.label, 'click:', '');
          mi.target = target; mi.representedObject = $(it.id); mi.enabled = it.enabled !== false;
          menu.addItem(mi);
        });
        item.menu = menu;
      } },
    },
  });
  var target = $.KaziniTrayTarget.alloc.init;
  $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(0.5, target, 'tick:', null, true);
  out({ type: 'ready' });
  app.run;
}
`;

export const WIN_PS1 = String.raw`
param([string]$ViewFile)
$ErrorActionPreference = 'Stop'
function Emit($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)); [Console]::Out.Flush() }
try { Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing } catch { Emit @{ type = 'unavailable'; reason = "$_" }; exit 3 }
$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Shield
$icon.Text = 'Kazini Link'
$icon.Visible = $true
$script:last = ''
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 500
$timer.Add_Tick({
  if (-not (Test-Path $ViewFile)) { return }
  $raw = Get-Content -Raw -Path $ViewFile
  if ($raw -eq $script:last) { return }
  $script:last = $raw
  $view = $raw | ConvertFrom-Json
  $icon.Text = ([string]$view.tooltip).Substring(0, [Math]::Min(63, ([string]$view.tooltip).Length))
  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  foreach ($it in $view.items) {
    if ($it.separator) { [void]$menu.Items.Add('-'); continue }
    $mi = New-Object System.Windows.Forms.ToolStripMenuItem ([string]$it.label)
    $mi.Enabled = ($it.enabled -ne $false)
    $mi.Tag = [string]$it.id
    $mi.Add_Click({ param($s, $e) Emit @{ type = 'click'; id = $s.Tag } })
    [void]$menu.Items.Add($mi)
  }
  $icon.ContextMenuStrip = $menu
})
$timer.Start()
Emit @{ type = 'ready' }
[System.Windows.Forms.Application]::Run()
$icon.Visible = $false
`;

export const LINUX_PY = String.raw`
import json, os, sys
def emit(o):
    sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
try:
    import gi
    gi.require_version('Gtk', '3.0')
    try:
        gi.require_version('AyatanaAppIndicator3', '0.1')
        from gi.repository import AyatanaAppIndicator3 as AppIndicator3
    except (ValueError, ImportError):
        gi.require_version('AppIndicator3', '0.1')
        from gi.repository import AppIndicator3
    from gi.repository import Gtk, GLib
except Exception as e:
    emit({"type": "unavailable", "reason": "GTK or AppIndicator is not installed: %s" % e}); sys.exit(3)
view_file = sys.argv[1]
ind = AppIndicator3.Indicator.new("kazini-link", "security-high", AppIndicator3.IndicatorCategory.APPLICATION_STATUS)
ind.set_status(AppIndicator3.IndicatorStatus.ACTIVE)
last = [""]
def click(_w, ident):
    emit({"type": "click", "id": ident})
def tick():
    try:
        raw = open(view_file, encoding="utf-8").read()
    except OSError:
        return True
    if raw == last[0]:
        return True
    last[0] = raw
    view = json.loads(raw)
    ind.set_title(view.get("tooltip", "Kazini Link"))
    menu = Gtk.Menu()
    for it in view.get("items", []):
        if it.get("separator"):
            menu.append(Gtk.SeparatorMenuItem()); continue
        mi = Gtk.MenuItem(label=it["label"])
        mi.set_sensitive(it.get("enabled", True) is not False)
        mi.connect("activate", click, it["id"])
        menu.append(mi)
    menu.show_all()
    ind.set_menu(menu)
    return True
GLib.timeout_add(500, tick)
emit({"type": "ready"})
Gtk.main()
`;
