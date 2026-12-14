import type { Delivery, Issue, Message, SessionRef } from "../shared/types.ts"
import type { Worktree } from "../shared/provider.ts"
import type { connect } from "./client.ts"

const ui = require("@opencode/ui")
type Client = ReturnType<typeof connect>
const key = (ref: SessionRef) => JSON.stringify([ref.server, ref.sessionId])
type Entry = Pick<Session, "id" | "serverId" | "title" | "directory"> & { archived?: boolean }
const ref = (s: Entry): SessionRef => ({ server: s.serverId, sessionId: s.id })

export function choices(sessions: Entry[], links: SessionRef[], availability = new Map<string, string>()) {
  const known = new Map(sessions.map(s => [key(ref(s)), s]))
  const entries = new Map<string, SessionRef>()
  const options: DialogSelectOption[] = []
  function add(target: SessionRef, group: string) {
    const value = key(target)
    if (entries.has(value)) return
    entries.set(value, target)
    const s = known.get(value)
    const status = availability.get(value)
    options.push({ value, label: `${s?.title || target.sessionId}${status ? ` (${status})` : s?.archived ? " (archived)" : ""}`, group,
      description: `${target.server} · ${s?.directory || "Unavailable"} · ${target.sessionId}` })
  }
  for (const linked of links) add(linked, "Linked to this worktree")
  for (const s of sessions) add(ref(s), links.length ? "Other sessions" : "Sessions")
  return { entries, options }
}

export function sessionsFor(ctx: WindowContext, client: Client, redraw: () => void) {
  const sessions = ctx.GetService("Sessions")
  const dialog = ctx.GetService("Dialog")
  const server = ctx.GetService("Server")
  const servers = ctx.GetService("Servers")
  const system = ctx.GetService("System")
  const suppressed = ctx.GetService("Store").Value<Record<string, boolean>>("unlinked", {})
  const links = new Map<string, SessionRef[]>()
  const pending = new Set<string>()
  const errors = new Map<string, string>()
  let trees: Worktree[] = []
  const catalog = new Map<string, Entry>()
  const unavailable = new Map<string, string>()
  let last: SessionRef | undefined

  function label(target: SessionRef) {
    const s: Entry | undefined = catalog.get(key(target)) || sessions.Get(target.sessionId, target.server) || undefined
    const status = unavailable.get(key(target)) || (!s ? "uncached" : s.archived ? "archived" : "")
    return `${s?.title || target.sessionId} · ${target.server}${status ? ` (${status})` : ""}`
  }

  async function verifyLinked(target: SessionRef) {
    const id = key(target)
    unavailable.set(id, "unavailable")
    if (!servers.List().some(s => s.key === target.server && s.state === "ready")) return
    try {
      // The timeout opts into the full response path, including HTTP status.
      const result = await server.RequestAsync("GET", `/api/session/${server.EncodeUri(target.sessionId)}`,
        undefined, { server: target.server, timeout: 5 })
      if (result.status === 404) unavailable.set(id, "deleted")
      const data = result.json?.data
      if (!result.ok || data?.id !== target.sessionId) return
      catalog.set(id, { id: data.id, serverId: target.server, title: data.title,
        directory: data.location?.directory || data.directory || "", archived: !!data.time?.archived })
      unavailable.delete(id)
    } catch { /* leave the original linked identity visible but unavailable */ }
  }

  async function enumerate(serverId: string) {
    let path = "/api/session?limit=100"
    const seen = new Set<string>()
    while (!seen.has(path)) {
      seen.add(path)
      const result = await server.RequestAsync("GET", path, undefined, { server: serverId })
      if (!result.ok || !Array.isArray(result.json?.data)) throw new Error("Unavailable session list")
      for (const data of result.json.data) {
        const entry = { id: data.id, serverId, title: data.title, directory: data.location?.directory || data.directory || "", archived: !!data.time?.archived }
        catalog.set(key(ref(entry)), entry)
      }
      const next = result.json.cursor?.next
      if (!next) break
      path = `/api/session?limit=100&cursor=${server.EncodeUri(next)}`
    }
  }

  async function pick(title: string, linked: SessionRef[], value?: SessionRef, unlink = false) {
    const failed: string[] = []
    if (!unlink) {
      catalog.clear()
      for (const s of sessions.List({ server: "*" })) catalog.set(key(ref(s)), s)
      for (const info of servers.List()) {
        if (info.state !== "ready") continue
        try { await enumerate(info.key) } catch { failed.push(info.key) }
      }
    }
    const list = choices(Array.from(catalog.values()).filter(s => !unlink || linked.some(t => key(t) === key(ref(s)))), linked, unavailable)
    const selected = await dialog.SelectAsync({ title, options: list.options, placeholder: "Search sessions…", value: value && key(value),
      body: failed.length ? `Using cached sessions for ${failed.join(", ")}` : undefined })
    return selected ? list.entries.get(selected) : undefined
  }

  function update(worktreeId: string, action?: "link" | "unlink", session?: SessionRef) {
    if (!client.feed.ready) return
    if (pending.has(worktreeId)) return
    pending.add(worktreeId)
    errors.delete(worktreeId)
    redraw()
    task.spawn(async () => {
      try {
        const result = action && session
          ? await client.call(action, { worktreeId, session, requestId: system.RandomId() })
          : await client.call("links", { worktreeId })
        links.set(worktreeId, result.sessions)
        await Promise.all(result.sessions.map(verifyLinked))
        if (action && session) {
          const flags = { ...suppressed.Get() }
          const pair = JSON.stringify([worktreeId, key(session)])
          if (action === "unlink") flags[pair] = true
          else delete flags[pair]
          suppressed.Set(flags)
        }
      } catch (reason) { errors.set(worktreeId, String(reason)) }
      finally { pending.delete(worktreeId); redraw() }
      if (!errors.has(worktreeId) && !action) autoLink(worktreeId)
    })
  }

  function autoLink(id?: string) {
    const s = sessions.Routed()
    if (!s || s.serverId !== "local" || !s.directory.startsWith("/") || s.directory.split("/").includes("..")) return
    const match = trees.find(t => s.directory === t.root || s.directory.startsWith(t.root.endsWith("/") ? t.root : `${t.root}/`))
    if (!match || (id && match.worktreeId !== id)) return
    id = match.worktreeId
    if (!links.has(id)) { update(id); return }
    const target = ref(s)
    if (suppressed.Get()[JSON.stringify([id, key(target)])]) return
    if (!links.get(id)?.some(t => key(t) === key(target))) update(id, "link", target)
  }

  function focus(s: Session | null | undefined) {
    if (s) last = ref(s)
    autoLink()
    redraw()
  }
  focus(sessions.Routed())
  sessions.RoutedChanged.Connect(focus)
  ctx.GetService("Composer").FocusChanged.Connect(focused => { if (focused) focus(sessions.Routed()) })
  sessions.Changed.Connect(redraw)
  server.OnEvent("rpc.workboard.linksChanged", { server: "local" }).Connect(event => {
    const id = event.data?.worktreeId || event.data?.data?.worktreeId
    if (id && links.has(id)) update(id)
  })
  client.reconnected.Connect(() => { for (const id of links.keys()) update(id) })

  function observe(worktreeId: string, inventory?: Worktree[]) {
    if (inventory) {
      trees = inventory.filter(t => !t.availability || t.availability === "available").sort((a, b) => b.root.length - a.root.length)
      autoLink()
    }
    if (!links.has(worktreeId) && !pending.has(worktreeId) && !errors.has(worktreeId)) update(worktreeId)
  }

  function manage(id: string) {
    const linked = links.get(id) || []
    const disabled = pending.has(id) || !client.feed.ready
    const nodes = [ui.row({ gap: 5 }, [
      ui.button({ size: "small", text: `Link session (${linked.length})`, disabled,
        onPress: () => task.spawn(async () => {
          const selected = await pick("Link a session", linked)
          if (selected) update(id, "link", selected)
        }) }),
      ui.button({ size: "small", text: "Unlink…", disabled: disabled || !linked.length,
        onPress: () => task.spawn(async () => {
          const selected = await pick("Unlink a session", linked, undefined, true)
          if (selected) update(id, "unlink", selected)
        }) }),
    ])]
    if (!pending.has(id)) {
      const missing = linked.filter(t => unavailable.has(key(t)))
      if (missing.length) nodes.push(ui.text(`Linked: ${missing.map(label).join(", ")}`, { color: "status-warning", wrap: true }),
        ui.button({ text: "Recheck links", size: "small", onPress: () => update(id) }))
    }
    if (errors.has(id)) nodes.push(ui.text(errors.get(id)!, { color: "status-danger" }),
      ui.button({ text: "Retry links", onPress: () => update(id) }))
    return ui.col({ gap: 3 }, nodes)
  }

  function destination(id: string | undefined, manual?: SessionRef) {
    if (manual) return manual
    if (id && (!links.has(id) || pending.has(id))) return undefined
    return (id && links.get(id)?.find(t => !unavailable.has(key(t)))) || last
  }

  function picker(id: string | undefined, target: SessionRef | undefined, locked: boolean, select: (target: SessionRef) => void) {
    return ui.button({ key: "session", text: target ? `Send to: ${label(target)}` : "Choose session…", disabled: locked,
      help: target?.sessionId, size: "small", onPress: () => task.spawn(async () => {
        const selected = await pick("Send to session", id ? links.get(id) || [] : [], target)
        if (selected) select(selected)
      }) })
  }

  async function checkDelivery(issueId: string, messageId: string, delivery: Delivery) {
    const { target, promptId } = delivery
    const root = `/api/session/${server.EncodeUri(target.sessionId)}`
    const options = { server: target.server }
    let confirmed = false
    try {
      const inbox = await server.RequestAsync("GET", `${root}/inbox`, undefined, options)
      confirmed = inbox.ok && Array.isArray(inbox.json?.data) && inbox.json.data.some((item: any) =>
        item?.id === promptId && item.sessionID === target.sessionId && item.type === "user")
    } catch { /* a promoted prompt might still be visible as a message */ }
    if (!confirmed) {
      try {
        const result = await server.RequestAsync("GET", `${root}/message/${server.EncodeUri(promptId)}`, undefined, options)
        confirmed = result.ok && result.json?.data?.id === promptId && result.json.data.type === "user"
      } catch { /* lack of access cannot establish delivery */ }
    }
    if (!confirmed) throw new Error("Delivery unconfirmed. Check the target session.")
    await client.call("reconcileDelivery", { issueId, messageId, promptId, target })
    await client.load(issueId)
  }

  async function deliver(issue: Issue, message: Message) {
    const attempt = { requestId: system.RandomId(), issueId: issue.id, messageId: message.id }
    const claim = await client.call("claimDelivery", attempt)
    if (!claim.claimed) { await client.load(issue.id); return }
    const { target, promptId } = claim.delivery
    let state: Extract<Delivery["state"], "failed" | "unknown" | "sent"> = "failed"
    let error = "Session unavailable"
    if (servers.List().some(info => info.key === target.server && info.state === "ready")) {
      try {
        const path = `/api/session/${server.EncodeUri(target.sessionId)}/prompt`
        const result = await server.RequestAsync("POST", path,
          { id: promptId, text: claim.text, delivery: "queue", resume: true }, { server: target.server })
        if (result.ok && result.json?.data?.id === promptId && result.json.data.sessionID === target.sessionId) state = "sent"
        else {
          state = result.ok || !result.status || result.status >= 500 ? "unknown" : "failed"
          error = result.ok ? "Unexpected delivery acknowledgement" : `Session request failed (${result.status})`
        }
      } catch {
        state = "unknown"
        error = "No delivery acknowledgement"
      }
    }
    await client.call("finishDelivery", state === "sent" ? { ...attempt, state } : { ...attempt, state, error })
    await client.load(issue.id)
  }

  return { observe, manage, destination, picker, label, deliver, checkDelivery, source: () => last }
}
