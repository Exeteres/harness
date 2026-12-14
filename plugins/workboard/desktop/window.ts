import type { Actor, Anchor, CreateIssue, Issue, IssueSummary, Message, Reply } from "../shared/types.ts"
import { sessionsFor } from "./sessions.ts"
import { trackHistory } from "./history.ts"
import { attachments } from "./attachments.ts"
import { reviewPanel, type Draft, type Preferences } from "./review.ts"
import { anchorLabel } from "../review/index.ts"
import { conflict, connect } from "./client.ts"

const ui = require("@opencode/ui")

type Panel = "board" | "review"
type Submission = CreateIssue | Reply
type Saved = Draft & { operation?: Submission; edited?: boolean }

const feedBatch = 20

function validStatus(value: unknown): value is Preferences["status"] {
  return value === "open" || value === "resolved" || value === "all"
}

function actor(value: Actor) {
  const name = value.name || (value.kind === "user" ? "You" : value.agent)
  const identity = value.agentId || (value.kind === "agent" ? value.agent : undefined)
  return identity && identity !== name ? `${name} (${identity})` : name
}

function location(anchor: Anchor) {
  return `${anchor.path} · ${anchorLabel(anchor)} · ${anchor.mode}`
}

function button(text: string, onPress: () => void, disabled = false) {
  return ui.button({ text, variant: "ghost-muted", size: "small", onPress, disabled })
}

function note(text: string) {
  return ui.text(text, { size: 12, color: "text-weak", selectable: true, wrap: true })
}

export function setup(ctx: WindowContext) {
  const layout = ctx.GetService("Layout")
  const system = ctx.GetService("System")
  const store = ctx.GetService("Store")
  const i18n = ctx.GetService("I18n")
  const prefs = store.Value<Preferences>("preferences", { status: "open", context: 3 })
  // Review can initialize its tree preferences without a Board status.
  const filter = store.Value<string>("boardStatus", "")
  if (!validStatus(filter.Get())) {
    const legacy = prefs.Get().status
    filter.Set(validStatus(legacy) ? legacy : "open")
  }
  let visibleIssues = feedBatch
  const drafts = store.Value<Record<string, Saved>>("drafts", {})
  const changed = ctx.CreateSignal()
  const redraw = () => changed.Fire()
  const client = connect(ctx, redraw)
  const sessions = sessionsFor(ctx, client, redraw)
  const files = attachments(ctx, client, redraw)
  trackHistory(ctx, client)
  task.defer(client.refresh)
  const search = ctx.CreateEditor("")
  const editors = new Map<string, Editor>()
  const pending = new Set<string>()
  const statusRequests = new Map<string, string>()
  const errors = new Map<string, string>()
  const selected: Record<Panel, string> = { board: "", review: "" }
  const focusMessage = new Map<string, string>()
  let reference: { issueId: string; messageId: string } | undefined
  const expandedHistory = new Set<string>()
  search.Changed.Connect(query => { visibleIssues = feedBatch; client.find(query) })
  filter.Changed.Connect(() => { visibleIssues = feedBatch; redraw() })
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

  function openPanel(panel: Panel, sessionId?: string) {
    const options = sessionId ? { sessionId } : undefined
    layout.OpenPanel(panel, panel === "review" ? { ...options, transition: "none" } : options)
  }

  function open(panel: Panel, issue: IssueSummary) {
    if (panel === "board") reference = undefined
    selected[panel] = issue.id
    if (issue.worktreeId) sessions.observe(issue.worktreeId)
    openPanel(panel)
    run(`load:${issue.id}`, () => client.load(issue.id))
    if (panel === "review" && issue.anchor) review.reveal(issue.anchor)
    redraw()
  }

  function save(key: string, draft: Saved) {
    const values = { ...drafts.Get() }
    if (draft.body || draft.target || draft.boardOnly || draft.files?.length || draft.operation) values[key] = draft
    else delete values[key]
    drafts.Set(values)
  }

  // Upgrade outstanding requests from drafts written before separate retry state.
  for (const [key, draft] of Object.entries(drafts.Get())) {
    if (!draft.requestId || draft.operation || draft.files?.some(f => !f.uploaded)) continue
    const { requestId, body, source, target, anchor } = draft
    const operation = { requestId, body, ...(source && { source }), ...(target && { target }),
      ...(draft.files?.length && { attachmentIds: draft.files.map(f => f.uploaded!) }),
      ...(anchor ? { anchor, worktreeId: anchor.worktreeId } : key === "new" ? {} : { issueId: key }) }
    save(key, { ...draft, operation, requestId: undefined, source: undefined })
  }

  function edit(key: string, patch: Partial<Draft>) {
    const previous = drafts.Get()[key]
    save(key, { ...previous, ...patch, body: patch.body ?? previous?.body ?? "", edited: !!previous?.operation })
  }

  function editorFor(key: string, anchor?: Anchor) {
    const existing = editors.get(key)
    if (existing) return existing
    const initial = drafts.Get()[key]?.body || ""
    const editor = ctx.CreateEditor(initial)
    if (editor.Text() !== initial) editor.SetText(initial)
    editor.Changed.Connect(body => {
      const saved = drafts.Get()[key]
      if (body !== saved?.body) edit(key, { body, anchor })
    })
    editors.set(key, editor)
    return editor
  }

  function composer(panel: Panel, key: string, issue?: Issue, anchor?: Anchor, dismiss?: () => void) {
    const editor = editorFor(key, anchor)
    const nodes: UiNode[] = []
    const worktreeId = panel === "review" ? issue?.worktreeId || anchor?.worktreeId : undefined
    const saved = drafts.Get()[key]
    const retry = saved?.operation
    const inline = panel === "review" && !!anchor
    const target = retry && !saved?.edited ? retry.target : saved?.boardOnly ? undefined : sessions.destination(worktreeId, saved?.target)
    const blocked = sessions.blocked(worktreeId, target, !!(saved?.boardOnly || saved?.target))
    const attached = saved?.files || []
    const previews = files.restore(attached)
    const restoring = previews.length !== attached.length
    const locked = pending.has(key) || !client.feed.ready

    async function send(operation: Submission) {
      const current = drafts.Get()[key]
      if (current?.operation?.requestId !== operation.requestId) return
      let result: Issue
      try {
        result = "issueId" in operation ? await client.call("reply", operation) : await client.call("create", operation)
      } catch (reason) {
        // Only a definitive rejection can release the frozen request without an acknowledgement.
        if ((reason as { code?: string })?.code?.toLowerCase() === "invalid_input") {
          const draft = drafts.Get()[key]
          if (draft?.operation?.requestId === operation.requestId) save(key, { ...draft, operation: undefined, edited: false })
        }
        throw reason
      }
      client.remember(result)
      const latest = drafts.Get()[key]
      if (latest?.operation?.requestId === operation.requestId) {
        if (latest.edited || editor.Text() !== operation.body) save(key, { ...latest, operation: undefined, edited: false })
        else {
          editor.SetText("")
          save(key, { body: "" })
          if (!issue) {
            if (anchor) review.finish(anchor)
            selected[panel] = result.id
          }
        }
      }
      focusMessage.delete(result.id)
      client.refresh()
      const posted = "issueId" in operation ? result.replies.at(-1) : result.root
      if (operation.target && posted?.delivery?.state === "pending") dispatch(result, posted)
    }

    if (retry && !pending.has(key)) {
      const destination = retry.target ? sessions.label(retry.target) : "Workboard only"
      nodes.push(ui.text(`Previous post unconfirmed · ${destination}`, { size: 12, color: "status-warning", maxLines: 2,
        help: `${retry.body}\n${retry.attachmentIds?.length || 0} attachments` }),
        button("Retry original post", () => run(key, () => send(retry)), locked))
    } else if (blocked) {
      nodes.push(note(blocked))
      if (worktreeId && sessions.canRetry(worktreeId, target)) nodes.push(button("Retry session lookup", () => sessions.retry(worktreeId), locked))
    }
    if (restoring) {
      for (const f of attached) {
        const id = f.uploaded
        if (previews.some(p => p.id === f.id)) continue
        if (id && !files.failures.has(id)) { nodes.push(note(`Loading ${f.name}…`)); continue }
        nodes.push(note(`${f.name} · ${id ? files.failures.get(id) : "Missing draft file"}`), ui.row({ gap: 4 }, [
          ...(id ? [button("Reload", () => files.load({ id, sha256: f.sha256 }), locked)] : []),
          button("Remove file", () => {
            if (pending.has(key)) return
            const current = drafts.Get()[key]?.files || []
            const remaining = current.filter(item => item.id !== f.id || item.requestId !== f.requestId)
            if (remaining.length === current.length) return
            edit(key, { files: remaining })
            errors.delete(key)
            redraw()
          }, pending.has(key)),
        ]))
      }
    }
    if (errors.has(key)) nodes.push(ui.text(errors.get(key)!, { size: 12, color: "status-danger", wrap: true }))
    nodes.push(ui.threadComposer({
      ...sessions.picker(worktreeId, target, pending.has(key), selected => {
        edit(key, { body: editor.Text(), anchor, target: selected, boardOnly: !selected })
        redraw()
      }, !!saved?.boardOnly || (!!retry && !saved?.edited && !retry.target)),
      attachments: previews,
      onAttachmentsChange: event => {
        if (pending.has(key)) return
        const draft = drafts.Get()[key]
        if (event.attachments && !event.error) {
          if (attached.length !== (draft?.files?.length || 0) || attached.some((f, i) => f.requestId !== draft?.files?.[i].requestId)) {
            errors.set(key, "Attachments changed. Check the draft and try again.")
            redraw()
            return
          }
          const items = files.update(draft?.files, event.attachments, previews)
          // A delayed read must not turn a partial native list into a removal.
          const retained = (draft?.files || []).filter(f => !previews.some(p => p.id === f.id))
          for (const item of retained) items.splice(draft!.files!.indexOf(item), 0, item)
          if (items.length !== attached.length || items.some((f, i) => f.requestId !== attached[i].requestId))
            edit(key, { body: editor.Text(), anchor, files: items })
        }
        if (event.error) errors.set(key, event.error)
        else errors.delete(key)
        redraw()
      },
      key: `composer:${key}`, editor, placeholder: issue ? "Reply…" : "Describe an issue…",
      disabled: pending.has(key),
      ...(inline && dismiss && { onDismiss: () => { if (!pending.has(key)) dismiss() } }),
      onSubmit: event => {
        const body = event.text ?? editor.Text()
        if (locked || pending.has(key)) return
        const draft = drafts.Get()[key]
        if (draft?.operation) {
          if (!restoring && !draft.edited && body === draft.operation.body) run(key, () => send(draft.operation!))
          else { errors.set(key, "Retry the original post before sending the edited draft."); redraw() }
          return
        }
        if (retry || blocked || restoring || (!body.trim() && !attached.length)) return
        const liveTarget = draft?.boardOnly ? undefined : sessions.destination(worktreeId, draft?.target)
        if (liveTarget?.server !== target?.server || liveTarget?.sessionId !== target?.sessionId ||
          sessions.blocked(worktreeId, liveTarget, !!(draft?.boardOnly || draft?.target))) {
          errors.set(key, "Destination changed. Check the recipient before sending.")
          redraw()
          return
        }
        if (inline && body.length > 8000) { errors.set(key, "Inline comments are limited to 8,000 characters."); redraw(); return }
        if ((draft?.files?.length || 0) !== attached.length || attached.some((f, i) => f.requestId !== draft?.files?.[i].requestId) ||
          (event.attachments && (event.attachments.length !== previews.length || event.attachments.some((f, i) => f.id !== previews[i].id || f.dataUrl !== previews[i].dataUrl)))) {
          errors.set(key, "Attachments changed. Check the draft before sending.")
          redraw()
          return
        }
        const source = sessions.source()
        const post = { body, requestId: system.RandomId(), ...(target ? { target } : {}), ...(source ? { source } : {}) }
        run(key, async () => {
          const attachmentIds = await files.upload(attached, items => save(key, { ...draft, body, anchor, files: items }), previews)
          const operation = { ...post, ...(attachmentIds.length ? { attachmentIds } : {}),
            ...(issue ? { issueId: issue.id } : anchor ? { anchor, worktreeId: anchor.worktreeId } : {}) }
          save(key, { ...drafts.Get()[key], body, anchor, operation, edited: false })
          await send(operation)
        })
      },
    }))
    return ui.col({ gap: 4, w: "full", ...(inline ? { maxW: 760 } : {}) }, nodes)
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

  function provenance(author: Actor, time: number, origin?: Message["source"]) {
    const sessionId = origin?.sessionId || author.sessionId
    const source = sessionId ? sessions.label({ server: origin?.server || author.server || "local", sessionId }) : ""
    return [actor(author), source, i18n.Date(time, "dateTime")].filter(Boolean).join(" · ")
  }

  function message(m: Message, actions: UiNode[], position = "Issue"): UiThreadMessage[] {
    const attached = m.attachments || []
    const role = m.author.kind === "agent" ? "assistant" : "user"
    const byline = provenance(m.author, m.createdAt, m.source)
    const ready = new Map(files.display(attached).map(file => [file.id, file]))
    for (const f of attached) if (files.failures.has(f.id)) actions.push(button(`Load ${f.name}`, () => files.load(f)))
    if (!m.parts?.length) return [{ id: m.id, role, byline, text: m.body || (ready.size < attached.length ? attached.map(f => f.name).join(", ") : ""), attachments: [...ready.values()] }]

    // Rune places media before text in a row. Keep ordered parts in separate native rows.
    const rows: UiThreadMessage[] = []
    let ordinal = 0
    for (const [index, part] of m.parts.entries()) {
      const row: UiThreadMessage = { id: index ? `${m.id}:part:${index}` : m.id, role, text: "", ...(!index && { byline }) }
      if (part.type === "text") row.text = part.text
      else if (part.type === "file") {
        const file = ready.get(part.attachmentId)
        if (file) row.attachments = [file]
        else {
          const name = attached.find(f => f.id === part.attachmentId)?.name
          row.text = !name ? "Attachment unavailable" : `${name} · ${files.failures.has(part.attachmentId) ? "Unavailable" : "Loading…"}`
        }
      } else {
        const target = client.threads.get(part.issueId) || client.feed.issues.find(i => i.id === part.issueId)
        const label = `${position} ↗ ${++ordinal} · ${part.messageId ? "Message" : "Issue"}${target?.number ? ` #${target.number}` : ""}`
        row.text = label
        actions.push(button(label, () => {
          reference = part.messageId ? { issueId: part.issueId, messageId: part.messageId } : undefined
          focusMessage.delete(part.issueId)
          selected.board = part.issueId
          layout.OpenPanel("board")
          run(`load:${part.issueId}`, () => client.load(part.issueId))
          redraw()
        }))
      }
      rows.push(row)
    }
    return rows
  }

  function card(panel: Panel, issue: IssueSummary) {
    const number = issue.number
    const nodes = [
      ui.row({ align: "center", gap: 6 }, [
        ...(number ? [ui.text(`#${number}`, { size: 12, weight: "medium", color: "text-strong" })] : []),
        ui.text(issue.replyCount ? `Updated ${i18n.Date(issue.updatedAt, "dateTime")}` : "", { size: 11, color: "text-weaker", grow: 1, maxLines: 1 }),
        ...(drafts.Get()[issue.id] ? [ui.text("Draft", { size: 11, color: "status-warning" })] : []),
        ui.text(issue.status === "resolved" ? "Resolved" : "Open", { size: 11, color: issue.status === "resolved" ? "text-weak" : "status-success" }),
      ]),
    ]
    const root = message(issue.root, nodes)
    // The native thread grows into its parent; bound the parent even in a scrolling feed.
    const previewHeight = issue.root.attachments?.length ? 190 :
      Math.min(180, 62 + 20 * Math.max(issue.root.body.split("\n").length, Math.ceil(issue.root.body.length / 45), root.length))
    const height = Math.max(92, previewHeight)
    nodes.push(ui.col({ h: height, minH: height }, [
      ui.thread({ key: `preview:${panel}:${issue.id}`, grow: 1, messages: root }),
    ]))
    if (issue.anchor) nodes.push(note(location(issue.anchor)))
    nodes.push(ui.row({ gap: 2, align: "center" }, [
      button(issue.replyCount ? `${issue.replyCount} ${issue.replyCount === 1 ? "reply" : "replies"}` : "Reply", () => open(panel, issue)), status(issue),
      ...(panel === "review" || issue.anchor ? [button(panel === "review" ? "Board" : "Review", () => open(panel === "review" ? "board" : "review", issue))] : []),
    ]))
    const failure = errors.get(`status:${issue.id}`)
    if (failure) nodes.push(note(failure))
    return ui.col({ key: issue.id, fill: "surface-1", radius: 8, px: 12, py: 9, gap: 6 }, nodes)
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
    const linked = panel === "board" && reference?.issueId === id ? reference.messageId : undefined
    const index = messages.findIndex(m => m.id === (linked || focusMessage.get(id)))
    const first = Math.max(0, index)
    const header: UiNode[] = []
    const history = issue.statusHistory || []
    header.push(ui.text(`${issue.status === "resolved" ? "Resolved" : "Open"} · ${provenance(issue.statusBy, issue.statusAt)}`,
      { size: 11, color: "text-weak", maxLines: 1, help: issue.id }))
    if (history.length) {
      actions.push(button("History", () => { if (!expandedHistory.delete(id)) expandedHistory.add(id); redraw() }))
      if (expandedHistory.has(id)) for (const change of history) header.push(note(`${change.status} · ${provenance(change.author, change.createdAt)}`))
    }
    header.unshift(ui.row({ gap: 3 }, actions))
    if (failure) header.push(note(failure))
    const anchor = issue.anchor
    if (anchor && panel === "board") {
      header.push(ui.text(location(anchor), { size: 12, maxLines: 1, color: "text-weak", help: `${anchor.worktreeId} · ${anchor.snapshotId}` }))
      header.push(ui.text(anchor.excerpt, { mono: true, size: 12, selectable: true, maxLines: 2,
        help: [anchor.before, anchor.excerpt, anchor.after].filter(Boolean).join("\n") }))
    }
    if (linked) header.push(ui.row({ gap: 4 }, [
      note(index < 0 ? "Referenced message unavailable" : index ? `Reply ${index}` : "Issue message"),
      button("Full thread", () => { reference = undefined; redraw() }),
    ]))
    else if (messages.length > 1) header.push(ui.select({
      value: messages[first].id,
      options: messages.map((m, n) => ({ value: m.id, label: `${n ? `Reply ${n}` : "Full thread"} · ${actor(m.author)} · ${i18n.Date(m.createdAt, "dateTime")}` })),
      onChange: e => { focusMessage.set(id, e.value || ""); redraw() },
    }))
    if (!linked && first) header.push(ui.col({ maxH: 100, scrollY: true, pad: 5, fill: "bg-weak" }, [
      note(`Selected reply ${first}`), ui.text(messages[first].body, { selectable: true, wrap: true }),
    ]))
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
    const conversation = messages.flatMap((m, n) => linked && index >= 0 && n !== index ? [] : message(m, header, n ? `Reply ${n}` : "Issue"))
    return ui.col({ grow: 1, gap: 6 }, [
      ui.col({ maxH: 150, scrollY: true, gap: 4 }, header),
      ui.thread({ key: `thread:${id}:${linked || "all"}`, grow: 1, messages: conversation }),
      composer(panel, id, issue),
    ])
  }

  const review = reviewPanel(ctx, client, prefs, redraw, {
    open: issue => open("review", issue),
    thread: id => thread("review", id),
    close: () => { selected.review = "" },
    focus: (key, anchor) => editorFor(key, anchor).Focus(),
    card: issue => card("review", issue),
    composer: (key, anchor, dismiss) => composer("review", key, undefined, anchor, dismiss),
    pending: key => pending.has(key),
    drafts, button, note, sessions,
  })

  function board(id: string, width: number) {
    const rows = [composer("board", "new"), ui.divider({})]
    if (id) return ui.col({ grow: 1, gap: 8 }, [...rows, thread("board", id)])
    const current = filter.Get()
    const status = validStatus(current) ? current : "open"
    const matches = client.search.query ? client.search.results : client.feed.issues
    const issues = matches.filter(issue => status === "all" || status === issue.status)
    const field = ui.field({ editor: search, grow: width < 360 ? 0 : 1, placeholder: "Search issues and replies…", label: "Search issues and replies" })
    if (width < 360) rows.push(field)
    rows.push(ui.row({ gap: 6, align: "center" }, [
      ...(width < 360 ? [] : [field]),
      ui.select({ value: status, grow: width < 360 ? 1 : 0, label: "Issue status", options: ["open", "resolved", "all"].map(value => ({ value, label: value[0].toUpperCase() + value.slice(1) })),
        onChange: e => { if (validStatus(e.value)) filter.Set(e.value) } }),
      ui.iconButton({ icon: "outline-rotate-clockwise", label: "Refresh", help: "Refresh issues", size: "small", disabled: client.feed.loading, onPress: client.refresh }),
    ]))
    if (client.search.error) rows.push(ui.text(client.search.error, { color: "status-danger", wrap: true }))
    else if (client.search.loading) rows.push(note("Searching…"))
    else if (issues.length) {
      // Deferred virtual rows run outside Rune's plugin render, where ui.thread is unavailable.
      const cards = issues.slice(0, visibleIssues).map(issue => card("board", issue))
      if (issues.length > visibleIssues) cards.push(button("Show more issues", () => { visibleIssues += feedBatch; redraw() }))
      rows.push(ui.col({ key: `feed:${status}:${client.search.query}`, grow: 1, minH: 0, scrollY: true, gap: 8 }, cards))
    } else rows.push(ui.col({ grow: 1, align: "center", justify: "center", gap: 6 }, [
      ui.icon("board", { size: 22, color: "icon-weak" }),
      note(!client.feed.ready ? (client.feed.error ? "Issues unavailable" : "Loading issues…") : client.search.query ? "No matching issues" : status === "all" ? "No issues yet" : `No ${status} issues`),
    ]))
    return ui.col({ grow: 1, gap: 8 }, rows)
  }

  function register(panel: Panel, title: string) {
    const identity = { id: panel, title, icon: panel, description: `Workboard ${title}` }
    ctx.AddMenuItem?.({ menu: "session.panel", ...identity,
      run: sessionId => openPanel(panel, sessionId) })
    ctx.AddCommand({ id: panel, title: `Workboard: ${title}`, run: () => openPanel(panel) })
    ctx.AddPanel({
      // The session menu item already supplies the launcher in both tab pickers.
      ...identity, closed: { icon: panel }, launcher: false, wide: panel === "review",
      onFocus: props => {
        client.refresh()
        if (selected[panel]) run(`load:${selected[panel]}`, () => client.load(selected[panel]))
        if (panel === "review") review.start(props.directory)
      },
      onClose: () => { client.visible.delete(panel) },
      render(_view, props) {
        changed.Version() // subscribe to async updates even when no list is visible
        if (selected[panel]) client.visible.set(panel, selected[panel])
        else client.visible.delete(panel)
        if (panel === "review") review.start(props.directory)
        // Build editor nodes on every render so Rune retains their focus and text dependencies.
        const nodes: UiNode[] = []
        const id = selected[panel]
        nodes.push(panel === "review" ? review.render(id, props.width, props.height) : board(id, props.width))
        if (client.feed.error) nodes.push(ui.col({ maxH: 90, scrollY: true, fill: "status-warning-bg", pad: 8 }, [note(client.feed.error), button("Reconnect", client.refresh)]))
        return ui.col({ w: "full", h: "full", pad: panel === "review" ? 0 : 10, gap: 8 }, nodes)
      },
    })
  }
  register("board", "Board")
  register("review", "Review")
  const service = ctx.GetService("Sessions")
  let opened = false
  function autoOpen(session?: Session | null) {
    if (opened || !client.feed.ready || !session || session.serverId !== "local") return
    const directory = client.feed.autoOpenDirectory || ctx.GetService("App").PluginOptions?.()?.autoOpenDirectory
    if (directory ? session.directory !== directory : !client.feed.autoOpen) return
    opened = true
    openPanel("review", session.id)
  }
  service.RoutedChanged.Connect(autoOpen)
  client.online.Connect(() => autoOpen(service.Routed()))
}
