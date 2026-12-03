param(
  [int]$TargetPid = 0,
  [string]$TextBase64 = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class QQType {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool WriteConsoleInputW(IntPtr h, INPUT_RECORD[] buf, uint len, out uint written);

  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
  public struct KEY_EVENT_RECORD {
    [FieldOffset(0)] public int bKeyDown;
    [FieldOffset(4)] public ushort wRepeatCount;
    [FieldOffset(6)] public ushort wVirtualKeyCode;
    [FieldOffset(8)] public ushort wVirtualScanCode;
    [FieldOffset(10)] public char UnicodeChar;
    [FieldOffset(12)] public uint dwControlKeyState;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUT_RECORD {
    [FieldOffset(0)] public ushort EventType;
    [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent;
  }

  // Build the record in C#: PowerShell cannot reliably assign nested struct fields.
  public static INPUT_RECORD Key(char ch, bool down, ushort vk) {
    return KeyEx(ch, down, vk, 0);
  }
  public static INPUT_RECORD KeyEx(char ch, bool down, ushort vk, ushort scan) {
    INPUT_RECORD r = new INPUT_RECORD();
    r.EventType = 1;
    r.KeyEvent.bKeyDown = down ? 1 : 0;
    r.KeyEvent.wRepeatCount = 1;
    r.KeyEvent.wVirtualKeyCode = vk;
    r.KeyEvent.wVirtualScanCode = scan;
    r.KeyEvent.UnicodeChar = ch;
    r.KeyEvent.dwControlKeyState = 0;
    return r;
  }
}
"@

if ($TargetPid -le 0) { throw 'TargetPid is required' }
$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($TextBase64))
$text = $text -replace "`r`n", ' ' -replace "`n", ' ' -replace "`r", ' '

[QQType]::FreeConsole() | Out-Null
if (-not [QQType]::AttachConsole([uint32]$TargetPid)) {
  $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  throw "AttachConsole failed: $err"
}

try {
  # GENERIC_READ|GENERIC_WRITE, FILE_SHARE_READ|WRITE, OPEN_EXISTING
  $access = [Convert]::ToUInt32('C0000000', 16)
  $h = [QQType]::CreateFileW('CONIN$', $access, 3, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)
  if ($h -eq [IntPtr](-1)) {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    throw "CreateFile(CONIN$) failed: $err"
  }

  $chars = $text.ToCharArray()
  $records = New-Object 'QQType+INPUT_RECORD[]' ($chars.Length * 2)
  $i = 0
  foreach ($c in $chars) {
    $records[$i] = [QQType]::Key($c, $true, [uint16]0); $i++
    $records[$i] = [QQType]::Key($c, $false, [uint16]0); $i++
  }

  $written = 0
  if ($records.Length -gt 0) {
    if (-not [QQType]::WriteConsoleInputW($h, $records, [uint32]$records.Length, [ref]$written)) {
      $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
      throw "WriteConsoleInput (text) failed: $err"
    }
  }

  # Send Enter as its own keypress after the text has been rendered.
  Start-Sleep -Milliseconds 300
  $enterDown = New-Object 'QQType+INPUT_RECORD[]' 1
  $enterDown[0] = [QQType]::KeyEx([char]13, $true, [uint16]13, [uint16]0x1C)
  $n = 0
  if (-not [QQType]::WriteConsoleInputW($h, $enterDown, 1, [ref]$n)) {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    throw "WriteConsoleInput (enter down) failed: $err"
  }
  Start-Sleep -Milliseconds 80
  $enterUp = New-Object 'QQType+INPUT_RECORD[]' 1
  $enterUp[0] = [QQType]::KeyEx([char]13, $false, [uint16]13, [uint16]0x1C)
  if (-not [QQType]::WriteConsoleInputW($h, $enterUp, 1, [ref]$n)) {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    throw "WriteConsoleInput (enter up) failed: $err"
  }
  Write-Output "OK"
} finally {
  [QQType]::FreeConsole() | Out-Null
}
