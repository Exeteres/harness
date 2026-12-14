import type { Actor, Anchor, Issue, IssueSummary, Message } from "../shared/types.ts"
import { sessionsFor } from "./sessions.ts"
import { reviewPanel, type Draft, type Preferences } from "./review.ts"
import { anchorLabel } from "../review/index.ts"
import { conflict, connect } from "./client.ts"

const ui = require("@opencode/ui")

type Panel = "board" | "review"

function actor(value: Actor) {
  return value.kind === "user" ? "You" : value.agent
}

function location(anchor: Anchor) {
  return `${anchor.path} · ${anchorLabel(anchor)} · ${anchor.mode}`
}

function button(text: string, onPress: () => void, disabled = false) {
  return ui.button({ text, size: "small", onPress, disabled })
}

function note(text: string) {
  return ui.text(text, { size: 12, color: "text-weak", selectable: true })
}

export function setup(ctx: WindowContext) {
  const layout = ctx.GetService("Layout")
  const system = ctx.GetService("System")
  const store = ctx.GetService("Store")
  const i18n = ctx.GetService("I18n")
  const prefs = store.Value<Preferences>("preferences", { status: "open", context: 3 })
  const drafts = store.Value<Record<string, Draft>>("drafts", {})
  const changed = ctx.CreateSignal()
  const redraw = () => changed.Fire()
  const client = connect(ctx, redraw)
  const sessions = sessionsFor(ctx, client, redraw)
  const search = ctx.CreateEditor("")
  const editors = new Map<string, Editor>()
  const pending = new Set<string>()
  const statusRequests = new Map<string, string>()
  const errors = new Map<string, string>()
  const selected: Record<Panel, string> = { board: "", review: "" }
  const focusMessage = new Map<string, string>()
  let showNew = false
  let started = false
  search.Changed.Connect(client.find)
  if (search.Text()) client.find(search.Text())
  prefs.Changed.Connect(redraw)

  function run(key: string, action: () => Promise<void>, issueId?: string) {
    if (pending.has(key)) return
    pending.add(key)
    errors.delete(key)
    redraw()
    task.spawn(async () => {
      try {
        await action()
      } catch (error) {
        errors.set(key, String(error))
        client.refresh()
        if (issueId && (conflict(error, "version") || conflict(error, "delivery"))) {
          try { await client.load(issueId) } catch (reason) { errors.set(`load:${issueId}`, String(reason)) }
        }
      } finally {
        pending.delete(key)
        redraw()
      }
    })
  }

  function open(panel: Panel, issue: IssueSummary) {
    selected[panel] = issue.id
    if (issue.worktreeId) sessions.observe(issue.worktreeId)
    layout.OpenPanel(panel)
    run(`load:${issue.id}`, () => client.load(issue.id))
    if (panel === "review" && issue.anchor) review.reveal(issue.anchor)
    redraw()
  }

  function save(key: string, draft: Draft) {
    const values = { ...drafts.Get() }
    if (draft.body || draft.target) values[key] = draft
    else delete values[key]
    drafts.Set(values)
  }

  function editorFor(key: string, anchor?: Anchor) {
    const existing = editors.get(key)
    if (existing) return existing
    const initial = drafts.Get()[key]?.body || ""
    const editor = ctx.CreateEditor(initial)
    if (editor.Text() !== initial) editor.SetText(initial)
    editor.Changed.Connect(body => {
      const saved = drafts.Get()[key]
      if (body !== saved?.body) save(key, { body, anchor, target: saved?.target })
    })
    editors.set(key, editor)
    return editor
  }

  function composer(panel: Panel, key: string, issue?: Issue, anchor?: Anchor) {
    const editor = editorFor(key, anchor)
    const nodes: UiNode[] = []
    const worktreeId = panel === "review" ? issue?.worktreeId || anchor?.worktreeId : undefined
    const saved = drafts.Get()[key]
    const target = saved?.requestId ? saved.target : sessions.destination(worktreeId, saved?.target)
    const locked = pending.has(key) || !client.feed.ready
    nodes.push(sessions.picker(worktreeId, target, locked, selected => {
      save(key, { body: editor.Text(), anchor, target: selected })
      redraw()
    }))
    if (!target) nodes.push(note("Post to Workboard only, or choose a session for delivery."))
    if (errors.has(key)) nodes.push(note(errors.get(key)!))
    nodes.push(ui.threadComposer({
      key: `composer:${key}`, editor, placeholder: issue ? "Reply…" : "Describe an issue…",
      disabled: pending.has(key),
      onSubmit: event => {
        const body = event.text || ""
        if (!body.trim() || locked) return
        run(key, async () => {
          const draft = drafts.Get()[key]
          const retry = draft?.body === body && draft.requestId
          const requestId = retry || system.RandomId()
          const source = retry ? draft.source : sessions.source()
          const input = { body, requestId, ...(target ? { target } : {}), ...(source ? { source } : {}) }
          save(key, { ...input, anchor })
          const result = issue
            ? await client.call("reply", { issueId: issue.id, ...input })
            : await client.call("create", anchor
              ? { ...input, anchor, worktreeId: anchor.worktreeId }
              : input)
          client.remember(result)
          if (editor.Text() === body) {
            editor.SetText("")
            save(key, { body: "" })
          }
          if (!issue) {
            if (panel === "board") showNew = false
            else review.finish(anchor!)
            selected[panel] = result.id
          }
          focusMessage.delete(result.id)
          client.refresh()
          const posted = issue ? result.replies.at(-1) : result.root
          if (target && posted?.delivery?.state === "pending") dispatch(result, posted)
        })
      },
    }))
    return ui.col({ gap: 4, w: "full" }, nodes)
  }

  function dispatch(issue: Issue, message: Message) {
    run(`delivery:${message.id}`, () => sessions.deliver(issue, message), issue.id)
  }

  function status(issue: IssueSummary) {
    const key = `status:${issue.id}`
    const resolved = issue.status === "resolved"
    return button(resolved ? "Reopen" : "Resolve", () => run(key, async () => {
      const request = `${key}:${issue.version}`
      const requestId = statusRequests.get(request) || system.RandomId()
      statusRequests.set(request, requestId)
      client.remember(await client.call("setStatus", {
        issueId: issue.id, expectedVersion: issue.version, status: resolved ? "open" : "resolved",
        requestId,
      }))
      statusRequests.delete(request)
      client.refresh()
    }, issue.id), pending.has(key) || !client.feed.ready)
  }

  function card(panel: Panel, issue: IssueSummary) {
    const nodes = [
      note(`${issue.status} · ${actor(issue.root.author)} · ${i18n.Date(issue.updatedAt, "dateTime")}`),
      ui.text(issue.root.body, { maxLines: 4, wrap: true }),
    ]
    if (issue.anchor) nodes.push(note(location(issue.anchor)))
    else if (issue.worktreeId) nodes.push(note(issue.worktreeId))
    nodes.push(ui.row({ gap: 5 }, [
      button(`${issue.replyCount} ${issue.replyCount === 1 ? "reply" : "replies"} · Reply`, () => open(panel, issue)), status(issue),
      ...(panel === "review" || issue.anchor ? [button(panel === "review" ? "Board" : "Review", () => open(panel === "review" ? "board" : "review", issue))] : []),
    ]))
    const failure = errors.get(`status:${issue.id}`)
    if (failure) nodes.push(note(failure))
    return ui.col({ key: issue.id, fill: "surface-1", pad: 10, gap: 6 }, nodes)
  }

  function thread(panel: Panel, id: string) {
    const issue = client.threads.get(id)
    const actions = [button(panel === "board" ? "Feed" : "Diff", () => { selected[panel] = ""; redraw() })]
    const failure = errors.get(`load:${id}`) || errors.get(`status:${id}`)
    if (failure) actions.push(button("Reload", () => { errors.delete(`status:${id}`); run(`load:${id}`, () => client.load(id)) }))
    if (!issue) return ui.col({ gap: 6 }, [...actions, note(failure || "Loading discussion…")])
    actions.push(status(issue))
    if (panel === "review") actions.push(button("Board", () => open("board", issue)))
    else if (issue.anchor) actions.push(button("Review", () => open("review", issue)))
    const messages = [issue.root, ...issue.replies]
    const first = Math.max(0, messages.findIndex(m => m.id === focusMessage.get(id)))
    const header = [ui.row({ gap: 5 }, actions), note(`${id} · ${issue.status} by ${actor(issue.statusBy)} · ${i18n.Date(issue.statusAt, "dateTime")}`)]
    if (failure) header.push(note(failure))
    const anchor = issue.anchor
    if (issue.worktreeId) header.push(sessions.manage(issue.worktreeId))
    if (anchor) {
      header.push(note(`${location(anchor)} · ${anchor.worktreeId}`))
      header.push(ui.col({ maxH: 100, scrollY: true, pad: 5, fill: "bg-weak" }, [
        note(`Original context · ${anchor.snapshotId}`),
        ui.text([anchor.before, anchor.excerpt, anchor.after].filter(Boolean).join("\n"), { mono: true, selectable: true }),
      ]))
    }
    header.push(ui.select({
      value: messages[first].id,
      options: messages.map((m, n) => ({ value: m.id, label: `${n ? `Reply ${n}` : "Full thread"} · ${actor(m.author)} · ${i18n.Date(m.createdAt, "dateTime")}` })),
      onChange: e => { focusMessage.set(id, e.value || ""); redraw() },
    }))
    if (first) header.push(ui.col({ maxH: 100, scrollY: true, pad: 5, fill: "bg-weak" }, [
      note(`Selected reply ${first}`), ui.text(messages[first].body, { selectable: true, wrap: true }),
    ]))
    const author = messages[first].author
    if (author.sessionId) header.push(note(`Session ${author.server || "local"} · ${author.sessionId}${author.kind === "agent" && author.messageId ? ` · ${author.messageId}` : ""}`))
    for (const [index, m] of messages.entries()) {
      const delivery = m.delivery
      if (!delivery || (delivery.state === "sent" && index !== first)) continue
      const key = `delivery:${m.id}`
      const failure = errors.get(key) || delivery.error
      header.push(note(`${index ? `Reply ${index}` : "Issue"} · ${delivery.state} · ${sessions.label(delivery.target)}${failure ? ` · ${failure}` : ""}`))
      if (delivery.state === "pending" || delivery.state === "failed") {
        header.push(button("Retry delivery", () => dispatch(issue, m), pending.has(key)))
      } else if (delivery.state === "unknown" || delivery.state === "sending") {
        header.push(ui.row({ gap: 5 }, [
          delivery.state === "unknown"
            ? button("Check delivery", () => run(key, () => sessions.checkDelivery(id, m.id, delivery), id), pending.has(key))
            : button("Refresh status", () => run(key, () => client.load(id)), pending.has(key)),
          button("Open target session", () => ctx.GetService("Tabs").Open(delivery.target)),
        ]))
      }
    }
    return ui.col({ grow: 1, gap: 6 }, [
      ui.col({ maxH: 255, scrollY: true, gap: 4 }, header),
      ui.thread({ key: `thread:${id}`, grow: 1, messages: messages.map(m => ({
        id: m.id, role: m.author.kind === "agent" ? "assistant" : "user", text: m.body,
      })) }),
      composer(panel, id, issue),
    ])
  }

  const review = reviewPanel(ctx, client, prefs, redraw, {
    card: issue => card("review", issue),
    composer: (key, anchor) => composer("review", key, undefined, anchor),
    drafts, button, note, sessions,
  })

  function board() {
    const status = prefs.Get().status
    const matches = client.search.query ? client.search.results : client.feed.issues
    const issues = matches.filter(issue => status === "all" || status === issue.status)
    const rows = [ui.row({ gap: 6 }, [
      ui.select({ value: status, options: ["open", "resolved", "all"].map(value => ({ value, label: value })),
        onChange: e => prefs.Set({ ...prefs.Get(), status: e.value as Preferences["status"] }) }),
      button(showNew ? "Hide draft" : drafts.Get().new ? "Resume issue" : "New issue", () => { showNew = !showNew; redraw() }),
      button("Refresh", client.refresh, client.feed.loading),
    ]), ui.field({ editor: search, placeholder: "Search issues and replies…" })]
    if (showNew) rows.push(composer("board", "new"))
    if (client.search.loading || client.search.error) rows.push(note(client.search.error || "Searching…"))
    else rows.push(issues.length ? ui.virtualList({
      grow: 1, count: issues.length, estimatedRowHeight: 125, gap: 6,
      version: changed.Version(), rowKey: i => issues[i].id, renderRow: i => card("board", issues[i]),
    }) : note(client.feed.loading ? "Loading issues…" : "No matching issues"))
    return ui.col({ grow: 1, gap: 8 }, rows)
  }

  function register(panel: Panel, title: string) {
    ctx.AddCommand({ id: panel, title: `Workboard: ${title}`, run: () => layout.OpenPanel(panel) })
    ctx.AddPanel({
      id: panel, title, description: `Workboard ${title}`, wide: panel === "review",
      onFocus: props => {
        started = true
        client.refresh()
        if (selected[panel]) run(`load:${selected[panel]}`, () => client.load(selected[panel]))
        if (panel === "review") review.start(props.directory)
      },
      onClose: () => { client.visible.delete(panel) },
      render(_view, props) {
        changed.Version() // subscribe to async updates even when no list is visible
        if (selected[panel]) client.visible.set(panel, selected[panel])
        else client.visible.delete(panel)
        if (!started) {
          started = true
          task.defer(client.refresh)
        }
        if (panel === "review") review.start(props.directory)
        // Build editor nodes on every render so Rune retains their focus and text dependencies.
        const nodes: UiNode[] = []
        if (client.feed.error) nodes.push(ui.col({ maxH: 110, scrollY: true }, [note(client.feed.error), button("Reconnect", client.refresh)]))
        const id = selected[panel]
        if (panel === "review" && (!id || client.threads.get(id)?.anchor)) nodes.push(review.render(id))
        if (id) nodes.push(thread(panel, id))
        else if (panel === "board") nodes.push(board())
        return ui.col({ w: "full", h: "full", pad: 10, gap: 8 }, nodes)
      },
    })
  }
  register("board", "Board")
  register("review", "Review")
}
