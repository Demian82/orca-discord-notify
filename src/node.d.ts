// The few Node APIs the worker uses, so `tsc` needs no @types/node install.
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout?: number; windowsHide?: boolean },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}
declare const process: { readonly platform: string }
declare const Buffer: { from(text: string, encoding: 'utf16le'): { toString(encoding: 'base64'): string } }
