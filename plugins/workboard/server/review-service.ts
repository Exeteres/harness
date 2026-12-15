import { createHash, randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { createRegistry, type RegistryOptions } from "./vcs/index.ts"
import { reviewCache } from "./review-cache.ts"
import { createStore } from "./store.ts"

type Roots = () => Promise<string[]>
// The pinned host evaluates a separate module graph for each location in
// the same JS realm. Scope sharing to the exact package, config and data root.
const pool = Symbol.for("workboard.review.services.v1")
const realm = globalThis as typeof globalThis & { [pool]?: Map<string, ReturnType<typeof start>> }
const services = realm[pool] ??= new Map<string, ReturnType<typeof start>>()

function start(directory: string, options: RegistryOptions, first: Roots) {
  const locations = new Set([first])
  const store = createStore(directory)
  const registry = createRegistry({ ...options, dataDirectory: directory, gitRoots: store.gitRoots, migrate: store.migrate,
    comparisonOwners: store.comparisonOwners, async roots() {
      const directories = new Set<string>()
      for (const read of locations) {
        try { for (const path of await read()) directories.add(path) }
        catch (error) { if (locations.has(read)) throw error }
      }
      return [...directories]
    } })
  const cache = reviewCache(registry, [...new Set([...registry.providerIds, ...store.savedProviders()])], directory)
  return { locations, registry, cache, store }
}

// OpenCode activates the entry point once per location. Keep a single set of
// watchers, leases and schedulers for identical installations in this server.
export function attachReview(directory: string, options: RegistryOptions, roots: Roots) {
  directory = realpathSync(directory)
  const key = createHash("sha256").update(JSON.stringify([new URL(".", import.meta.url).href, directory, options])).digest("hex")
  const service = services.get(key) ?? start(directory, options, roots)
  const { locations, registry, cache, store } = service
  if (!locations.has(roots)) {
    locations.add(roots)
    cache.rescan()
  }
  services.set(key, service)
  const prefix = randomUUID() + ":"
  return { registry, provider: registry.location(), cache, prefix, async detach() {
    if (!locations.delete(roots)) return
    if (locations.size) { cache.disconnect(prefix); return }
    services.delete(key)
    try { await cache.close() } finally { store.close() }
  } }
}
