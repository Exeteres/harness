import { writeFile } from "node:fs/promises"
import { Controller } from "./api.ts"
import { renew } from "./build.ts"

const [, , lease, ready, minted] = process.argv
class Verifier extends Controller {
  override async call() { return {} }
}
await writeFile(ready, "")
await renew(new Verifier("test"), {
  async task() {
    await writeFile(minted, "")
    return { transportProof: "a".repeat(64) }
  },
}, lease, 7, new AbortController().signal)
