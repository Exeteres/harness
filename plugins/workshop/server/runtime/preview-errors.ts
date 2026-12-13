import type { Readable } from "node:stream"

const stderrLimit = 8192

export function previewStderr(stream: Readable) {
  const buffer = Buffer.alloc(stderrLimit)
  let size = 0
  stream.on("data", (chunk: Buffer) => {
    // Drain even after filling the buffer; never block a long-lived preview.
    size += chunk.copy(buffer, size, 0, Math.min(chunk.length, stderrLimit - size))
  })
  return (code: number) => previewFailure(code, buffer.subarray(0, size).toString())
}

export function previewFailure(code: number, stderr: string) {
  // Emit only fixed labels. Child and remote Android diagnostics are untrusted.
  const hints: [RegExp, string][] = [
    [/SDL[_ ](?:Init|CreateWindow)|no available video device|failed to connect to (?:wayland|X11)|XDG_RUNTIME_DIR/i, "local display initialization failed"],
    [/could not (?:find|locate).*scrcpy-server|scrcpy-server.*no such file/i, "local scrcpy server asset is missing"],
    [/could not (?:find|execute).*adb|cannot run.*adb/i, "could not launch ADB"],
    [/no devices? (?:found|connected)|device.*(?:not found|offline)|could not find.*device/i, "ADB could not find the leased device"],
    [/adb (?:reverse|forward)|could not (?:bind|listen)|address already in use/i, "ADB forwarding failed"],
    [/Ignore positional event generated for size/i, "scrcpy discarded input because the video geometry changed"],
    [/INJECT_EVENTS|(?:SecurityException|permission denial).*inject(?:Input)?Event/i, "Android denied scrcpy input injection"],
    [/Control protocol error|Controller error/i, "scrcpy control channel failed"],
    [/audio.*(?:failed|error)|(?:failed|error).*audio/i, "audio initialization failed"],
    [/could not.*(?:decoder|encoder)|MediaCodec/i, "Android video or audio codec initialization failed"],
    [/server connection failed|could not connect to server/i, "could not connect to the Android scrcpy server"],
  ]
  const hint = hints.find(([pattern]) => pattern.test(stderr))?.[1]
  return `scrcpy exited with status ${code}: ${hint ?? (stderr ? "unrecognized diagnostic (withheld)" : "no stderr diagnostic")}`
}
