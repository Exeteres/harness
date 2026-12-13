import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { previewFailure, previewStderr } from "./preview-errors.ts"

test("preview diagnostics report a fixed cause without exposing child output", () => {
  expect(previewFailure(1, "SDL_Init failed: secret-value")).toBe("scrcpy exited with status 1: local display initialization failed")
  expect(previewFailure(1, "secret-value")).toBe("scrcpy exited with status 1: unrecognized diagnostic (withheld)")
  expect(previewFailure(127, "")).toBe("scrcpy exited with status 127: no stderr diagnostic")
})

test("preview exit diagnostics distinguish input mapping, permission and control failures", () => {
  expect(previewFailure(1, "[server] VERBOSE: Ignore positional event generated for size 12x24 (current size is 24x12)")).toBe("scrcpy exited with status 1: scrcpy discarded input because the video geometry changed")
  expect(previewFailure(1, "java.lang.SecurityException: requires INJECT_EVENTS; private context")).toBe("scrcpy exited with status 1: Android denied scrcpy input injection")
  expect(previewFailure(1, "[server] ERROR: Control protocol error: private context")).toBe("scrcpy exited with status 1: scrcpy control channel failed")
})

test("preview stderr is drained past the capture limit without retaining later data", () => {
  const stream = new PassThrough()
  const result = previewStderr(stream)
  stream.write(Buffer.alloc(8192, 120))
  stream.end(Buffer.from("SDL_Init failed"))
  expect(stream.readableLength).toBe(0)
  expect(result(1)).toBe("scrcpy exited with status 1: unrecognized diagnostic (withheld)")
})
