import type { Delivery, Issue, Message, SessionRef } from "../shared/types.ts"
import type { connect } from "./client.ts"

type Client = ReturnType<typeof connect>
const key = (ref: SessionRef) => JSON.stringify([ref.server, ref.sessionId])
type Entry = Pick<Session, "id" | "serverId" | "title" | "directory"> & { archived?: boolean }
const identifier = (value: unknown) => typeof value === "string" && !!value.trim()
const qualified = (s: Entry) => identifier(s?.id) && identifier(s.serverId)
const validTarget = (target: SessionRef) => identifier(target?.sessionId) && identifier(target.server)
const ref = (s: Entry): SessionRef => ({ server: s.serverId, sessionId: s.id })
const compact = (value: string) => value.length > 38 ? `${value.slice(0, 34)}…` : value

export function choices(sessions: Entry[], history: SessionRef[], availability = new Map<string, string>()) {
  const known = new Map(sessions.filter(qualified).map(s => [key(ref(s)), s]))
  const entries = new Map<string, SessionRef>()
  const options: UiThreadChoice[] = []
  function add(target: SessionRef, group: string) {
    if (!validTarget(target)) return
    const value = key(target)
    if (entries.has(value)) return
    entries.set(value, target)
    const s = known.get(value)
    const status = availability.get(value)
    options.push({ id: value, label: `${compact(s?.title || target.sessionId)}${target.server === "local" ? "" : ` · ${compact(target.server)}`}${status ? ` (${status})` : s?.archived ? " (archived)" : ""}`, group,
      disabled: !!status, search: `${s?.title || ""} ${target.server} ${s?.directory || ""} ${target.sessionId}` })
  }
  for (const target of history) add(target, "Worktree sessions")
  for (const s of known.values()) add(ref(s), history.length ? "Other sessions" : "Sessions")
  return { entries, options }
}

export function sessionsFor(ctx: WindowContext, client: Client, redraw: () => void) {
  const sessions = ctx.GetService("Sessions")
  const server = ctx.GetService("Server")
  const servers = ctx.GetService("Servers")
  const system = ctx.GetService("System")
  const history = new Map<string, SessionRef[]>()
  const dirty = new Set<string>()
  const pending = new Set<string>()
  const errors = new Map<string, string>()
  const catalog = new Map<string, Entry>()
  const unavailable = new Map<string, string>()
  let last: SessionRef | undefined
  // During restart Rune can expose partial cache entries. Never infer their server.
  const cached = () => sessions.List({ server: "*" }).filter(qualified)

  function label(target: SessionRef) {
    if (!validTarget(target)) return "Session unavailable"
    const entry = catalog.get(key(target)) || sessions.Get(target.sessionId, target.server)
    const s: Entry | undefined = entry && qualified(entry) && key(ref(entry)) === key(target) ? entry : undefined
    const status = unavailable.get(key(target)) || (!s ? "uncached" : s.archived ? "archived" : "")
    return `${compact(s?.title || target.sessionId)}${target.server === "local" ? "" : ` · ${compact(target.server)}`}${status ? ` (${status})` : ""}`
  }

  async function verifySession(target: SessionRef) {
    if (!validTarget(target)) return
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
    } catch { /* retain unavailable sessions in the history */ }
  }

  async function enumerate(serverId: string) {
    let path = "/api/session?limit=100"
    const seen = new Set<string>()
    while (!seen.has(path)) {
      seen.add(path)
      const result = await server.RequestAsync("GET", path, undefined, { server: serverId })
      if (!result.ok || !Array.isArray(result.json?.data)) throw new Error("Unavailable session list")
      for (const data of result.json.data) {
        if (!identifier(data?.id)) continue
        const entry = { id: data.id, serverId, title: data.title, directory: data.location?.directory || data.directory || "", archived: !!data.time?.archived }
        catalog.set(key(ref(entry)), entry)
      }
      const next = result.json.cursor?.next
      if (!next) break
      path = `/api/session?limit=100&cursor=${server.EncodeUri(next)}`
    }
  }

  let listing = false, listed = false
  function populate() {
    if (listing || listed) return
    listing = true
    task.defer(async () => {
      try {
        catalog.clear()
        for (const s of cached()) catalog.set(key(ref(s)), s)
        await Promise.all(servers.List().filter(s => identifier(s.key) && s.state === "ready").map(async s => {
          try { await enumerate(s.key) } catch { /* use the cached sessions from this server */ }
        }))
        listed = true
      } finally { listing = false; redraw() }
    })
  }

  function update(worktreeId: string) {
    if (!client.feed.ready) return
    if (pending.has(worktreeId)) { dirty.add(worktreeId); return }
    pending.add(worktreeId)
    errors.delete(worktreeId)
    redraw()
    task.spawn(async () => {
      try {
        const result = await client.call("links", { worktreeId })
        history.set(worktreeId, result.sessions)
        await Promise.all(result.sessions.map(verifySession))
      } catch (reason) { errors.set(worktreeId, String(reason)) }
      finally { pending.delete(worktreeId); redraw() }
      if (dirty.delete(worktreeId)) update(worktreeId)
    })
  }

  function focus(s: Session | null | undefined) {
    if (s) last = qualified(s) ? ref(s) : undefined
    redraw()
  }
  focus(sessions.Routed())
  sessions.RoutedChanged.Connect(focus)
  ctx.GetService("Composer").FocusChanged.Connect(focused => { if (focused) focus(sessions.Routed()) })
  sessions.Changed.Connect(() => {
    for (const s of cached()) catalog.set(key(ref(s)), s)
    redraw()
  })
  server.OnEvent("rpc.workboard.linksChanged", { server: "local" }).Connect(event => {
    const id = event.data?.worktreeId || event.data?.data?.worktreeId
    if (id && (history.has(id) || pending.has(id) || errors.has(id))) update(id)
  })
  client.reconnected.Connect(() => {
    listed = false
    for (const id of new Set([...history.keys(), ...errors.keys()])) update(id)
  })

  function observe(worktreeId: string) {
    if (!history.has(worktreeId) && !pending.has(worktreeId)) update(worktreeId)
  }

  function destination(id: string | undefined, manual?: SessionRef) {
    if (manual) return manual
    return id ? history.get(id)?.[0] : last
  }

  function blocked(id: string | undefined, target: SessionRef | undefined, explicit: boolean) {
    if (id && !explicit) {
      if (errors.has(id)) return "Session history unavailable. Retry or choose a destination."
      if (pending.has(id) || !history.has(id)) return "Loading worktree sessions…"
      if (!target) return "Choose a session or Workboard only."
    }
    if (target && (!validTarget(target) || unavailable.has(key(target)) || !servers.List().some(s => s.key === target.server && s.state === "ready")))
      return "Session unavailable. Choose another destination."
  }

  function canRetry(id: string, target?: SessionRef) {
    return !pending.has(id) && (errors.has(id) || !!target && unavailable.has(key(target)))
  }

  function picker(id: string | undefined, target: SessionRef | undefined, locked: boolean, select: (target?: SessionRef) => void, boardOnly = false, boardFirst = false) {
    populate()
    const known = new Map(catalog)
    for (const s of cached()) if (!known.has(key(ref(s)))) known.set(key(ref(s)), s)
    if (target && validTarget(target) && !known.has(key(target))) known.set(key(target), { id: target.sessionId, serverId: target.server, title: target.sessionId, directory: "" })
    const list = choices([...known.values()], id ? history.get(id) || [] : [], unavailable)
    const local = { id: "board", label: "Workboard only" }
    if (boardFirst) list.options.unshift(local)
    else list.options.push({ ...local, group: "Delivery" })
    return {
      selector: { label: "Send to session", value: target ? (validTarget(target) ? key(target) : undefined) : boardOnly || !id ? "board" : undefined,
        placeholder: "Choose destination", disabled: locked, options: list.options },
      onSelect: (event: UiEvent) => {
        if (locked || !event.value) return
        if (event.value === "board") select()
        else if (list.entries.has(event.value) && !unavailable.has(event.value)) select(list.entries.get(event.value))
      },
    }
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
    if (message.attachments?.length && (!claim.files || claim.files.length < message.attachments.length)) {
      error = "The delivery is missing attachments. Retry after refreshing the discussion."
    } else if (servers.List().some(info => info.key === target.server && info.state === "ready")) {
      try {
        const path = `/api/session/${server.EncodeUri(target.sessionId)}/prompt`
        const result = await server.RequestAsync("POST", path,
          { id: promptId, text: claim.text, files: claim.files, delivery: "queue", resume: true }, { server: target.server })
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

  return { observe, destination, blocked, canRetry, retry: update, picker, label, deliver, checkDelivery, source: () => last }
}
