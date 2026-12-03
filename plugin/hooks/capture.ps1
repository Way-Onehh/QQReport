param(
  [string]$Mode = 'screen',
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class QQRCapture {
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@

function Save-Screen {
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap $vs.Width, $vs.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
  } finally {
    $g.Dispose()
  }
  $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

function Save-ConsoleWindow {
  $hwnd = [QQRCapture]::GetConsoleWindow()
  if ($hwnd -eq [IntPtr]::Zero) { return $false }
  $r = New-Object 'QQRCapture+RECT'
  if (-not [QQRCapture]::GetWindowRect($hwnd, [ref]$r)) { return $false }
  $w = $r.Right - $r.Left
  $h = $r.Bottom - $r.Top
  if ($w -lt 50 -or $h -lt 50) { return $false }
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  $ok = $false
  try {
    $ok = [QQRCapture]::PrintWindow($hwnd, $hdc, 2)
  } finally {
    $g.ReleaseHdc($hdc)
    $g.Dispose()
  }
  if (-not $ok) {
    $bmp.Dispose()
    return $false
  }
  $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  return $true
}

if ($Mode -eq 'console') {
  if (-not (Save-ConsoleWindow)) { Save-Screen }
} else {
  Save-Screen
}

if (Test-Path $Out) {
  Write-Output "OK $Out"
} else {
  Write-Error "capture failed"
}
