$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class ButlerWin32 {
    [StructLayout(LayoutKind.Sequential)]
    public struct Point { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct MouseInput {
        public int X, Y;
        public uint Data, Flags, Time;
        public UIntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct KeyInput {
        public ushort Code, Scan;
        public uint Flags, Time;
        public UIntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    struct InputData {
        [FieldOffset(0)] public MouseInput Mouse;
        [FieldOffset(0)] public KeyInput Key;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Input { public uint Type; public InputData Data; }

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint count, [In] Input[] inputs, int size);
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")]
    static extern int GetSystemMetrics(int metric);
    [DllImport("user32.dll")]
    public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    const uint MoveAbsoluteVirtualDesktop = 0x8000 | 0x4000 | 0x0001;
    const uint LeftDown = 0x0002, LeftUp = 0x0004, Wheel = 0x0800, HorizontalWheel = 0x1000;
    const uint ExtendedKey = 0x0001, KeyUp = 0x0002, Unicode = 0x0004;
    const int VirtualLeft = 76, VirtualTop = 77, VirtualWidth = 78, VirtualHeight = 79;

    public static Point Cursor() {
        Point point;
        if (!GetCursorPos(out point)) throw new Win32Exception();
        return point;
    }

    public static uint ProcessId(IntPtr window) {
        uint processId;
        GetWindowThreadProcessId(window, out processId);
        return processId;
    }

    static Input Mouse(uint flags, int x = 0, int y = 0, int delta = 0) {
        return new Input { Data = new InputData { Mouse = new MouseInput {
            X = x, Y = y, Data = unchecked((uint)delta), Flags = flags
        } } };
    }

    static Input Key(ushort code, ushort scan, uint flags) {
        return new Input { Type = 1, Data = new InputData { Key = new KeyInput {
            Code = code, Scan = scan, Flags = flags
        } } };
    }

    static void Send(params Input[] inputs) {
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input))) != inputs.Length)
            throw new InvalidOperationException("SendInput did not post all input events");
    }

    public static void Move(double x, double y) {
        int width = GetSystemMetrics(VirtualWidth), height = GetSystemMetrics(VirtualHeight);
        if (width < 2 || height < 2) throw new InvalidOperationException("no virtual desktop");
        int nx = (int)Math.Round((x - GetSystemMetrics(VirtualLeft)) * 65535 / (width - 1));
        int ny = (int)Math.Round((y - GetSystemMetrics(VirtualTop)) * 65535 / (height - 1));
        Send(Mouse(MoveAbsoluteVirtualDesktop, nx, ny));
    }

    public static void Click() { Send(Mouse(LeftDown), Mouse(LeftUp)); }

    public static void Drag(double[] x, double[] y, int durationMs, bool cancelOnEOF) {
        var cancel = cancelOnEOF ? Console.OpenStandardInput().ReadAsync(new byte[1], 0, 1) : null;
        if (cancel != null && cancel.IsCompleted) throw new OperationCanceledException("drag cancelled");
        Send(Mouse(LeftDown));
        try {
            Thread.Sleep(15);
            var clock = Stopwatch.StartNew();
            double segmentMs = (double)durationMs / (x.Length - 1);
            for (int i = 1; i < x.Length; i++) {
                int steps = Math.Max(1, (int)Math.Ceiling(segmentMs / 8));
                for (int step = 1; step <= steps; step++) {
                    double t = (double)step / steps;
                    double delay = ((i - 1) + t) * segmentMs - clock.Elapsed.TotalMilliseconds;
                    if (delay > 0) Thread.Sleep(TimeSpan.FromMilliseconds(delay));
                    if (cancel != null && cancel.IsCompleted) throw new OperationCanceledException("drag cancelled");
                    double ratio = t < 0.5 ? 4 * t * t * t : 1 - Math.Pow(2 - 2 * t, 3) / 2;
                    Move(x[i - 1] + (x[i] - x[i - 1]) * ratio, y[i - 1] + (y[i] - y[i - 1]) * ratio);
                }
            }
        } finally {
            Send(Mouse(LeftUp));
        }
    }

    public static void Scroll(int dx, int dy) {
        var inputs = new List<Input>();
        if (dy != 0) inputs.Add(Mouse(Wheel, delta: dy));
        if (dx != 0) inputs.Add(Mouse(HorizontalWheel, delta: -dx));
        Send(inputs.ToArray());
    }

    public static void TypeText(string text) {
        var inputs = new List<Input>(text.Length * 2);
        foreach (char ch in text) {
            inputs.Add(Key(0, ch, Unicode));
            inputs.Add(Key(0, ch, Unicode | KeyUp));
        }
        if (inputs.Count > 0) Send(inputs.ToArray());
    }

    static uint KeyFlags(ushort code) {
        return (code >= 0x25 && code <= 0x28) || code == 0x2e || code == 0x5b ? ExtendedKey : 0;
    }

    public static void PressKey(ushort code, ushort[] modifiers) {
        var inputs = new List<Input>();
        foreach (ushort modifier in modifiers) inputs.Add(Key(modifier, 0, KeyFlags(modifier)));
        inputs.Add(Key(code, 0, KeyFlags(code)));
        inputs.Add(Key(code, 0, KeyFlags(code) | KeyUp));
        for (int i = modifiers.Length - 1; i >= 0; i--)
            inputs.Add(Key(modifiers[i], 0, KeyFlags(modifiers[i]) | KeyUp));
        Send(inputs.ToArray());
    }
}
'@

$perMonitorV2 = [IntPtr]::new(-4)
if ([ButlerWin32]::SetThreadDpiAwarenessContext($perMonitorV2) -eq [IntPtr]::Zero) {
    throw 'could not set per-monitor DPI awareness'
}
$walker = [Windows.Automation.TreeWalker]::ControlViewWalker
$interactiveRoles = @('Button', 'Edit', 'ComboBox', 'CheckBox', 'RadioButton', 'Hyperlink', 'TabItem',
    'ListItem', 'TreeItem', 'MenuItem', 'Slider', 'Spinner', 'SplitButton')
$menuBarCondition = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::MenuBar)
$menuItemCondition = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::MenuItem)

function Write-Json($data) {
    ConvertTo-Json -InputObject $data -Depth 6 -Compress
}

function Get-AppName([IntPtr]$window) {
    $processId = [ButlerWin32]::ProcessId($window)
    if ($processId -eq 0) { return '' }
    $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if ($null -eq $process) { return '' }
    return $process.ProcessName
}

function Find-AppExecutable([string]$name) {
    if ($name -notmatch '^[\p{L}\p{N}][\p{L}\p{N} .+-]{0,199}$') { throw 'open requires an application name, not a path or arguments' }
    $exe = if ($name.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { $name } else { "$name.exe" }
    $systemApp = Join-Path ([Environment]::SystemDirectory) $exe
    if (Test-Path -LiteralPath $systemApp -PathType Leaf) { return $systemApp }
    foreach ($hive in @('HKCU:', 'HKLM:')) {
        $keyPath = "$hive\Software\Microsoft\Windows\CurrentVersion\App Paths\$exe"
        $key = Get-Item -LiteralPath $keyPath -ErrorAction SilentlyContinue
        if ($null -eq $key) { continue }
        try { $registered = ([string]$key.GetValue('')).Trim('"') } finally { $key.Dispose() }
        if ($registered -match '^[A-Za-z]:\\.*\.exe$' -and (Test-Path -LiteralPath $registered -PathType Leaf)) {
            return $registered
        }
    }
    throw 'application executable not found in System32 or registered App Paths'
}

function Get-CursorPoint {
    $position = [ButlerWin32]::Cursor()
    return @{ x = $position.X; y = $position.Y }
}

function Move-Cursor([double]$x, [double]$y, [int]$durationMs) {
    if ($durationMs -lt 0 -or $durationMs -gt 5000) { throw 'invalid mouse duration' }
    $target = [Drawing.Point]::new([int][Math]::Round($x), [int][Math]::Round($y))
    $screen = [Windows.Forms.Screen]::AllScreens | Where-Object { $_.Bounds.Contains($target) } | Select-Object -First 1
    if ($null -eq $screen) { throw 'point is outside the active displays' }
    $start = Get-CursorPoint
    $steps = [Math]::Max(1, [Math]::Floor($durationMs / 16))
    for ($step = 1; $step -le $steps; $step++) {
        $fraction = $step / $steps
        [ButlerWin32]::Move($start.x + ($target.X - $start.x) * $fraction, $start.y + ($target.Y - $start.y) * $fraction)
        if ($step -lt $steps) { Start-Sleep -Milliseconds 16 }
    }
    Start-Sleep -Milliseconds 30
    return @{ start = $start; end = Get-CursorPoint; method = 'SendInput' }
}

function Confirm-CursorPosition($movement, [double]$x, [double]$y) {
    if ([Math]::Abs($movement.end.x - $x) -gt 1 -or [Math]::Abs($movement.end.y - $y) -gt 1) {
        throw 'cursor did not reach the requested point'
    }
}

function Get-UiaNodes($element, $budget, [int]$depth = 0) {
    if ($null -eq $element -or $depth -gt 8 -or $budget.visited -ge 650) { return }
    $budget.visited++
    $element
    if ($depth -eq 8) { return }
    $child = $walker.GetFirstChild($element)
    while ($null -ne $child -and $budget.visited -lt 650) {
        Get-UiaNodes $child $budget ($depth + 1)
        $child = $walker.GetNextSibling($child)
    }
}

function Get-InteractiveElements($root, [int]$limit) {
    $index = 0
    Get-UiaNodes $root @{ visited = 0 } | ForEach-Object {
        $current = $_.Current
        $role = $current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
        $bounds = $current.BoundingRectangle
        if ($role -in $interactiveRoles -and !$current.IsOffscreen -and !$bounds.IsEmpty -and $bounds.Width -gt 2 -and $bounds.Height -gt 2) {
            $index++
            $label = [string]$current.Name
            @{
                element = $_
                data = @{
                    ref = "@e$index"
                    role = $role
                    label = $label.Substring(0, [Math]::Min(80, $label.Length))
                    x = [int][Math]::Round($bounds.X + $bounds.Width / 2)
                    y = [int][Math]::Round($bounds.Y + $bounds.Height / 2)
                    w = [int][Math]::Round($bounds.Width)
                    h = [int][Math]::Round($bounds.Height)
                }
            }
        }
    } | Select-Object -First $limit
}

function Get-MenuHeadings($root) {
    foreach ($bar in $root.FindAll([Windows.Automation.TreeScope]::Descendants, $menuBarCondition)) {
        foreach ($heading in $bar.FindAll([Windows.Automation.TreeScope]::Children, $menuItemCondition)) {
            $heading
        }
    }
}

function Invoke-MenuItem($element) {
    $pattern = $null
    if ($element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($element.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        $pattern.Expand()
    } else {
        throw 'menu item does not support invocation'
    }
}

try {
    if ($args.Count -eq 0) { throw 'missing butler-uia command' }
    $command = $args[0]
    $arguments = @($args | Select-Object -Skip 1)
    if ($command -in @('frontmost', 'tree', 'focused', 'press', 'menus', 'menu-press')) {
        $window = [ButlerWin32]::GetForegroundWindow()
        $app = Get-AppName $window
        if ($command -in @('tree', 'press', 'menus', 'menu-press')) {
            if ($window -eq [IntPtr]::Zero) { throw 'no foreground window' }
            $root = [Windows.Automation.AutomationElement]::FromHandle($window)
        }
    }
    switch ($command) {
        'frontmost' { Write-Json @{ app = $app } }
        'open' {
            $name = Find-AppExecutable $arguments[0]
            Start-Process -FilePath $name -WorkingDirectory ([IO.Path]::GetDirectoryName($name))
            Write-Json @{ ok = $true }
        }
        'position' { Write-Json (Get-CursorPoint) }
        { $_ -in @('move', 'click') } {
            $x = [double]$arguments[0]
            $y = [double]$arguments[1]
            $movement = Move-Cursor $x $y $arguments[2]
            if ($command -eq 'click') {
                Confirm-CursorPosition $movement $x $y
                [ButlerWin32]::Click()
                $movement.end = Get-CursorPoint
            }
            Write-Json $movement
        }
        'drag' {
            if ($arguments.Count -lt 1 -or $arguments.Count -gt 2) { throw 'usage: butler-uia drag <x1,y1;x2,y2;...> [durationMs]' }
            $pairs = $arguments[0].Split(';')
            if ($pairs.Count -lt 2 -or $pairs.Count -gt 64) { throw 'drag requires 2 to 64 points' }
            $duration = if ($arguments.Count -eq 2) { [int]::Parse($arguments[1]) } else { 400 }
            $duration = [Math]::Min(5000, [Math]::Max(0, $duration))
            $culture = [Globalization.CultureInfo]::InvariantCulture
            $screens = [Windows.Forms.Screen]::AllScreens
            $xs = [double[]]::new($pairs.Count)
            $ys = [double[]]::new($pairs.Count)
            for ($i = 0; $i -lt $pairs.Count; $i++) {
                $coordinates = $pairs[$i].Split(',')
                if ($coordinates.Count -ne 2) { throw 'drag points require finite x,y coordinates' }
                $x = [double]::Parse($coordinates[0], [Globalization.NumberStyles]::Float, $culture)
                $y = [double]::Parse($coordinates[1], [Globalization.NumberStyles]::Float, $culture)
                if (!([Math]::Abs($x) -le 100000 -and [Math]::Abs($y) -le 100000)) { throw 'invalid drag coordinates' }
                $point = [Drawing.Point]::new([int][Math]::Round($x), [int][Math]::Round($y))
                if (!($screens | Where-Object { $_.Bounds.Contains($point) } | Select-Object -First 1)) {
                    throw 'drag point is outside the active displays'
                }
                $xs[$i] = $point.X
                $ys[$i] = $point.Y
            }
            $movement = Move-Cursor $xs[0] $ys[0] 120
            Confirm-CursorPosition $movement $xs[0] $ys[0]
            [ButlerWin32]::Drag($xs, $ys, $duration, ($env:BUTLER_DRAG_CANCEL_ON_EOF -eq '1'))
            Start-Sleep -Milliseconds 25
            Write-Json @{ start = @{ x = $xs[0]; y = $ys[0] }; end = Get-CursorPoint; method = 'drag' }
        }
        'scroll' {
            $dx = [int]::Parse($arguments[0])
            $dy = [int]::Parse($arguments[1])
            if ([Math]::Abs([long]$dx) -gt 2000 -or [Math]::Abs([long]$dy) -gt 2000 -or ($dx -eq 0 -and $dy -eq 0)) {
                throw 'scroll requires integer deltas in [-2000, 2000] with at least one nonzero'
            }
            [ButlerWin32]::Scroll($dx, $dy)
            Write-Json @{ ok = $true; dx = $dx; dy = $dy }
        }
        'type' {
            $value = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($arguments[0]))
            [ButlerWin32]::TypeText($value)
            Write-Json @{ ok = $true }
        }
        'key' {
            $key = $arguments[0].ToLowerInvariant()
            $specialKeys = @{ enter = 0x0D; tab = 0x09; space = 0x20; delete = 0x2E; escape = 0x1B
                left = 0x25; up = 0x26; right = 0x27; down = 0x28 }
            if ($key -cmatch '^[a-z0-9]$') {
                $code = [ushort][char]$key.ToUpperInvariant()
            } elseif ($specialKeys.ContainsKey($key)) {
                $code = [ushort]$specialKeys[$key]
            } else { throw 'unsupported key' }
            $modifierCodes = @{ control = 0x11; command = 0x5B; option = 0x12; shift = 0x10 }
            [ushort[]]$modifiers = @()
            if ($arguments.Count -gt 1 -and $arguments[1]) {
                $modifiers = @($arguments[1].Split(',') | ForEach-Object {
                    if (!$modifierCodes.ContainsKey($_)) { throw 'unsupported modifier' }
                    [ushort]$modifierCodes[$_]
                })
            }
            [ButlerWin32]::PressKey($code, $modifiers)
            Write-Json @{ ok = $true }
        }
        'tree' {
            $limit = [Math]::Min(80, [Math]::Max(5, [int]$arguments[0]))
            $elements = @(Get-InteractiveElements $root $limit | ForEach-Object { $_.data })
            $fallback = @{ needed = $elements.Count -le 2 }
            if ($fallback.needed) { $fallback.reason = 'sparse_uia_tree' }
            Write-Json @{ app = $app; window = [string]$root.Current.Name; elements = $elements; visualFallback = $fallback }
        }
        'focused' {
            $result = @{ app = $app; role = ''; label = ''; value = '' }
            $element = [Windows.Automation.AutomationElement]::FocusedElement
            if ($null -ne $element) {
                $current = $element.Current
                $result.role = $current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
                $result.label = [string]$current.Name
                $password = $element.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsPasswordProperty, $true)
                $pattern = $null
                if ($password -is [bool] -and !$password -and !$current.IsPassword -and
                    $element.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                    $value = [string]$pattern.Current.Value
                    $result.value = $value.Substring(0, [Math]::Min(500, $value.Length))
                }
            }
            Write-Json $result
        }
        'press' {
            if ($arguments.Count -lt 5) { throw 'press requires the snapshot app, role, and label' }
            if ($arguments[0] -cnotmatch '^@e[1-9][0-9]*$') { throw 'invalid element ref' }
            $index = [int]::Parse($arguments[0].Substring(2))
            if ($index -gt 80) { throw 'element ref not found' }
            $duration = [int]$arguments[1]
            $expectedApp = [string]$arguments[2]
            $expectedRole = [string]$arguments[3]
            $expectedLabel = [string]$arguments[4]
            if ($app -cne $expectedApp) { throw 'foreground app changed since the snapshot' }
            $elements = @(Get-InteractiveElements $root $index)
            if ($elements.Count -lt $index) { throw 'element ref not found' }
            $target = $elements[$index - 1]
            if ($target.data.role -cne $expectedRole -or $target.data.label -cne $expectedLabel) {
                throw 'element ref no longer matches the snapshot role and label'
            }
            $movement = Move-Cursor $target.data.x $target.data.y $duration
            Confirm-CursorPosition $movement $target.data.x $target.data.y
            if ([ButlerWin32]::GetForegroundWindow() -ne $window -or $target.element.Current.IsOffscreen) {
                throw 'target is no longer visible in the foreground window'
            }
            $pattern = $null
            if ($target.element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
                $pattern.Invoke()
                $movement.method = 'UIAInvoke'
            } else {
                $bounds = $target.element.Current.BoundingRectangle
                if (!$bounds.Contains([double]$movement.end.x, [double]$movement.end.y)) { throw 'target moved' }
                [ButlerWin32]::Click()
                $movement.end = Get-CursorPoint
            }
            Write-Json $movement
        }
        'menus' {
            $limit = [Math]::Min(120, [Math]::Max(10, [int]$arguments[0]))
            $items = @(Get-MenuHeadings $root | ForEach-Object {
                $menu = [string]$_.Current.Name
                if ($menu) {
                    $children = $_.FindAll([Windows.Automation.TreeScope]::Descendants, $menuItemCondition)
                    if ($children.Count -eq 0) { @{ menu = $menu; title = $menu } }
                    foreach ($child in $children) {
                        $title = [string]$child.Current.Name
                        if ($title) { @{ menu = $menu; title = $title } }
                    }
                }
            } | Select-Object -First $limit)
            Write-Json @{ app = $app; items = $items }
        }
        'menu-press' {
            $menus = @(Get-MenuHeadings $root | Where-Object { $_.Current.Name -eq $arguments[0] } | Select-Object -First 2)
            if ($menus.Count -ne 1 -or [ButlerWin32]::GetForegroundWindow() -ne $window) { throw 'menu is missing or ambiguous' }
            $menu = $menus[0]
            if ($menu.Current.Name -eq $arguments[1]) {
                Invoke-MenuItem $menu
            } else {
                $pattern = $null
                if ($menu.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern) -and
                    $pattern.Current.ExpandCollapseState -eq [Windows.Automation.ExpandCollapseState]::Collapsed) {
                    $pattern.Expand()
                    Start-Sleep -Milliseconds 60
                }
                $items = @($menu.FindAll([Windows.Automation.TreeScope]::Descendants, $menuItemCondition) |
                    Where-Object { $_.Current.Name -eq $arguments[1] } | Select-Object -First 2)
                if ($items.Count -ne 1 -or [ButlerWin32]::GetForegroundWindow() -ne $window) { throw 'menu item is missing or ambiguous' }
                Invoke-MenuItem $items[0]
            }
            Write-Json @{ ok = $true }
        }
        'screenshot' {
            $bounds = [Windows.Forms.SystemInformation]::VirtualScreen
            $bitmap = [Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
            try {
                $graphics = [Drawing.Graphics]::FromImage($bitmap)
                try { $graphics.CopyFromScreen($bounds.Location, [Drawing.Point]::Empty, $bounds.Size) }
                finally { $graphics.Dispose() }
                $stream = [IO.File]::Open($arguments[0], [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
                try { $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png) } finally { $stream.Dispose() }
            } finally { $bitmap.Dispose() }
            Write-Json @{ ok = $true }
        }
        default { throw 'unknown butler-uia command' }
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
