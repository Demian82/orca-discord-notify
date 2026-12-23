// How long the person has not touched the keyboard or mouse, on Windows (GetLastInputInfo).
// Elsewhere, or when the check fails, it answers null and the caller sends anyway.
import { execFile } from 'node:child_process'

const SCRIPT = `
Add-Type -TypeDefinition '
using System;
using System.Runtime.InteropServices;
public static class OrcaDiscordIdle {
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
  public static uint Milliseconds() {
    var info = new LastInput();
    info.cbSize = (uint)Marshal.SizeOf(info);
    if (!GetLastInputInfo(ref info)) { return 0; }
    return unchecked((uint)Environment.TickCount - info.dwTime);
  }
}
'
[OrcaDiscordIdle]::Milliseconds()
`

const ENCODED = Buffer.from(SCRIPT, 'utf16le').toString('base64')

export function idleSeconds(): Promise<number | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED],
      { timeout: 15_000, windowsHide: true },
      (error, stdout) => {
        const ms = Number(String(stdout).trim())
        resolve(error || !Number.isFinite(ms) ? null : ms / 1000)
      }
    )
  })
}
