import { comparisonStale } from "../shared/comparison.ts"
import type { Input, Method, Output, rpcId } from "../shared/rpc.ts"
import type { Issue, IssueSummary } from "../shared/types.ts"
import type { Mode } from "../shared/provider.ts"

const id: typeof rpcId = "workboard"
const local = { server: "local" }
// The event connection may be ready before local plugin registration.
const registrationDelays = [0.25, 0.5, 1, 2]
function unavailable(error: unknown) {
  return (error as { code?: string })?.code === "rpc.unavailable"
}

export function rpcError(response: ServerResponse, method: Method) {
  const body = response.json?.error ?? response.json
  const code = body?.data?.code || body?.type || `HTTP ${response.status}`
  const detail = body?.message || response.error || `Workboard ${method} failed`
  return Object.assign(new Error(`${code}: ${detail}`), { code, recovery: body?.data?.recovery,
    providerId: body?.data?.providerId, retryable: body?.data?.retryable })
}

export function conflict(error: unknown, category: "comparison" | "version" | "delivery") {
  const { code, recovery } = error as { code?: string; recovery?: string } ?? {}
  const expected = { comparison: "comparison_stale", version: "version_conflict", delivery: "delivery_conflict" }
  const action = { comparison: "resolve_again", version: "reload_issue", delivery: "check_delivery" }
  return code?.toLowerCase() === expected[category] || recovery === action[category]
}

export function connect(ctx: WindowContext, redraw: () => void) {
  const server = ctx.GetService("Server")
  const directory = ctx.GetService("App").PluginDataDir()
  const feed = { issues: [] as IssueSummary[], loading: false, error: "", reviewError: "", ready: false, tracking: false, autoOpen: false, autoOpenDirectory: "" }
  const search = { query: "", results: [] as IssueSummary[], loading: false, error: "" }
  const threads = new Map<string, Issue>()
  const visible = new Map<string, string>()
  const reads = new Map<string, number>()
  let revalidate = false
  let started = false
  let dirty = false
  let seq = -1
  let retry: TaskHandle | undefined
  let backoff = 1
  let registrationFailures = 0, trackFailures = 0
  let searchVersion = 0
  const reconnected = ctx.CreateSignal()
  const online = ctx.CreateSignal()

  async function rpc<K extends Method>(method: K, input: Input<K>): Promise<Output<K>> {
    const response = await server.RpcAsync(id, method, input, local)
    if (!response.ok) throw rpcError(response, method)
    const result = response.json?.output ?? response.json?.data?.output
    if (result == null) throw new Error(`Missing output from Workboard ${method}`)
    return result
  }

  async function verify() {
    const info = await rpc("storageInfo", {})
    if (!directory || info.pluginDataDir !== directory) {
      feed.ready = false
      throw new Error(`Workboard storage mismatch. Desktop: ${directory}; local server: ${info.pluginDataDir}. Configure both to use the same directory.`)
    }
    feed.autoOpen = info.autoOpen === true
    feed.tracking = info.tracking === true
    scoped = info.scopedRecovery === true
    feed.autoOpenDirectory = info.autoOpenDirectory ?? ""
    feed.ready = true
  }

  async function call<K extends Method>(method: K, input: Input<K>): Promise<Output<K>> {
    if (!feed.ready) throw new Error(feed.error || "Waiting for the local Workboard server")
    if (["create", "reply", "setStatus", "claimDelivery", "finishDelivery", "reconcileDelivery", "prepareDiscard", "discard", "uploadAttachment", "observeHistory"].includes(method)) await verify()
    return rpc(method, input)
  }

  const reviewChanged = ctx.CreateSignal<[Mode, Output<"track">]>()
  const reviewSync = ctx.CreateSignal<[Mode, boolean]>()
  let clientId: string | undefined, mode: Mode | undefined, after: string | undefined
  let generation = 0, reading = false, queued = false, force = false
  let scoped = false
  const expired = new Map<string, string>()
  let heartbeat: TaskHandle | undefined
  function track(next: Mode, refresh = false, stale?: Input<"track">["stale"]) {
    if (!feed.tracking) return
    clientId ??= ctx.GetService("System").RandomId()
    if (stale && mode === next) {
      if (scoped) expired.set(stale.worktreeId, stale.comparisonId)
      else refresh = true
    }
    if (mode !== next || refresh) {
      expired.clear()
      if (mode !== next) feed.reviewError = ""
      trackFailures = 0
      generation++
      mode = next
      after = undefined
      reviewSync.Fire(next, true)
    }
    force ||= refresh
    if (reading) { queued = true; return }
    if (!feed.ready) return
    if (heartbeat) task.cancel(heartbeat)
    reading = true
    task.spawn(async () => {
      let delay = 20
      let epoch = generation
      try {
        do {
          queued = false
          epoch = generation
          const requested = mode!, refresh = force
          force = false
          const entry = expired.entries().next().value
          const stale = entry && { worktreeId: entry[0], comparisonId: entry[1] }
          const page = await call("track", { clientId: clientId!, mode: requested, after, refresh, ...(stale && { stale }) })
          if (epoch !== generation || !feed.ready) continue
          if (stale && expired.get(stale.worktreeId) === stale.comparisonId) expired.delete(stale.worktreeId)
          if (!page.more) {
            trackFailures = 0
            if (feed.reviewError) { feed.reviewError = ""; redraw() }
          }
          reviewChanged.Fire(requested, page)
          if (epoch === generation) after = page.next
          queued ||= page.more || expired.size > 0
        } while (queued && feed.ready)
      } catch (reason) {
        // Keep the last good view. Rebuild the cursor after reconnect or a missed page.
        after = undefined
        if (epoch !== generation || !feed.ready) return
        if (comparisonStale(reason)) { queued = false; delay = Math.min(8, 0.2 * 2 ** Math.min(trackFailures++, 6)) }
        else if (unavailable(reason) && trackFailures < registrationDelays.length) delay = registrationDelays[trackFailures++]
        else feed.reviewError = String(reason)
        reviewSync.Fire(mode!, false)
      } finally {
        reading = false
        heartbeat = task.delay(queued ? 0.1 : delay, () => { heartbeat = undefined; track(mode!) })
      }
    })
  }
  reconnected.Connect(() => {
    generation++
    expired.clear()
    after = undefined
    if (mode) { reviewSync.Fire(mode, true); track(mode) }
  })
  server.OnEvent(`rpc.${id}.reviewChanged`, local).Connect(() => { if (mode) track(mode) })

  function remember(issue: Issue) {
    const previous = threads.get(issue.id)
    if (previous && previous.version > issue.version) return
    if (previous) {
      // Delivery updates are independent of issue versions and can race a reply.
      const byId = new Map([previous.root, ...previous.replies].map(m => [m.id, m.delivery]))
      for (const message of [issue.root, ...issue.replies]) {
        const old = byId.get(message.id)
        const next = message.delivery
        if (old && (!next || old.state === "sent" || old.updatedAt > next.updatedAt ||
          (old.updatedAt === next.updatedAt && next.state === "pending"))) message.delivery = old
      }
    }
    threads.set(issue.id, issue)
    redraw()
  }

  async function load(issueId: string) {
    const generation = (reads.get(issueId) || 0) + 1
    reads.set(issueId, generation)
    const issue = await call("get", { issueId })
    if (generation === reads.get(issueId) || issue.version > (threads.get(issueId)?.version ?? -1)) remember(issue)
  }

  async function list(query?: string) {
    const issues = new Map<string, IssueSummary>()
    const filter = query ? { query } : {}
    let page = await call("list", filter)
    const watermark = page.seq
    while (true) {
      for (const issue of page.issues) issues.set(issue.id, issue)
      if (!page.next) break
      page = await call("list", { ...filter, cursor: page.next })
    }
    return { issues: Array.from(issues.values()), watermark }
  }

  function find(text: string) {
    const version = ++searchVersion
    const query = text.trim()
    search.query = query
    search.loading = !!query
    search.error = ""
    redraw()
    if (!query) return
    task.delay(0.18, async () => {
      if (version !== searchVersion) return
      try {
        const page = await list(query)
        if (version === searchVersion) search.results = page.issues
      } catch (reason) {
        if (version === searchVersion) search.error = String(reason)
      } finally {
        if (version === searchVersion) { search.loading = false; redraw() }
      }
    })
  }

  async function snapshot() {
    const { issues, watermark } = await list()
    for (const issue of issues) {
      const cached = threads.get(issue.id)
      if (cached && (cached.version < issue.version || cached.worktreeId !== issue.worktreeId)) await load(issue.id)
    }
    feed.issues = issues
    if (search.query) find(search.query)
    seq = watermark
  }

  async function sync() {
    started = true
    if (feed.loading) {
      dirty = true
      return
    }
    if (retry) task.cancel(retry)
    retry = undefined
    feed.loading = true
    redraw()
    try {
      do {
        dirty = false
        const restored = revalidate || (!feed.ready && (seq >= 0 || !!mode))
        revalidate = false
        await verify()
        const initial = seq < 0
        if (initial) await snapshot()
        if (initial || restored) online.Fire()
        if (restored) {
          reconnected.Fire()
          for (const issueId of new Set(visible.values())) await load(issueId)
        }
        const page = await call("changes", { after: seq })
        if (page.changes.length || page.next < seq) {
          await snapshot()
          dirty = true
        }
      } while (dirty)
      feed.error = ""
      registrationFailures = 0
      backoff = 1
    } catch (error) {
      if (comparisonStale(error)) {
        retry = task.delay(backoff, () => { retry = undefined; refresh() })
        backoff = Math.min(8, backoff * 2)
        return
      }
      feed.ready = false
      if (mode) reviewSync.Fire(mode, false)
      let delay = backoff
      if (unavailable(error) && registrationFailures < registrationDelays.length) delay = registrationDelays[registrationFailures++]
      else {
        feed.error = String(error)
        backoff = Math.min(30, backoff * 2)
      }
      retry = task.delay(delay, () => { retry = undefined; refresh() })
    } finally {
      feed.loading = false
      redraw()
    }
  }

  function refresh() {
    task.spawn(sync)
  }

  function reconnect() {
    refresh()
    if (mode && feed.ready && feed.reviewError) track(mode)
  }

  server.OnEvent(`rpc.${id}.changed`, local).Connect(() => { if (started) refresh() })
  server.OnEvent(`rpc.${id}.deliveryChanged`, local).Connect(event => {
    const issueId = event.data?.issueId ?? event.data?.data?.issueId
    if (issueId && feed.ready && threads.has(issueId)) task.spawn(async () => {
      try { await load(issueId) } catch { refresh() }
    })
  })
  function checkLocal() {
    if (!started) return
    revalidate = true
    refresh()
  }
  // Connected follows the active server. Only a local RPC determines readiness.
  server.Connected.Connect(checkLocal)
  ctx.GetService("Servers").Changed.Connect(checkLocal)
  return { feed, threads, visible, call, load, remember, refresh, reconnect, sync, search, find, reconnected, online, track, reviewChanged, reviewSync }
}
