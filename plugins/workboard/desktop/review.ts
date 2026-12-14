import type { ChangedFile, Comparison, Mode, ProviderInfo, Worktree } from "../shared/provider.ts"
import type { Anchor, IssueSummary, SessionRef, Status } from "../shared/types.ts"
import type { sessionsFor } from "./sessions.ts"
import { conflict, type connect } from "./client.ts"
import { selectionPoint } from "./selection.ts"
import {
  anchorLabel, captureAnchor, contextView, fileTree, highlightDiff, lines, locateAnchor,
  matchesFile, nextExpansion, rowText, type ContextHunk, type DiffRow, type Expansions,
  type FileNode, type Target,
} from "../review/index.ts"

const ui = require("@opencode/ui")
export type Preferences = { status: Status | "all"; mode?: Mode; tree?: string; context: number }
export type Draft = { body: string; anchor?: Anchor; requestId?: string; target?: SessionRef; source?: SessionRef }
const colors: Record<string, Color> = {
  "var(--syntax-comment)": "text-weak", "var(--syntax-string)": "status-success",
  "var(--syntax-keyword)": "text-interactive", "var(--syntax-constant)": "status-warning",
}

type Controls = {
  sessions: ReturnType<typeof sessionsFor>
  card: (issue: IssueSummary) => UiNode
  composer: (key: string, anchor: Anchor) => UiNode
  drafts: StoreValue<Record<string, Draft>>
  button: (text: string, action: () => void, disabled?: boolean) => UiNode
  note: (text: string) => UiNode
}

function fileOptions(files: ChangedFile[]) {
  const byPath = new Map(files.map(file => [file.path, file]))
  function collect(nodes: FileNode[]): UiSelectOption[] {
    return nodes.flatMap(node => {
      if (node.directory) return collect(node.children)
      const file = byPath.get(node.path)!
      const stats = file.binary ? "binary" : `+${file.additions ?? "?"} −${file.deletions ?? "?"}`
      return [{ value: file.path, label: `${file.path} · ${file.status} ${stats}` }]
    })
  }
  return collect(fileTree(byPath.keys()))
}

function draftKey(a: Anchor) {
  return `code:${JSON.stringify([a.providerId, a.repositoryId, a.worktreeId, a.mode, a.snapshotId, a.path, anchorLabel(a)])}`
}

export function reviewPanel(ctx: WindowContext, client: ReturnType<typeof connect>, prefs: StoreValue<Preferences>,
  redraw: () => void, controls: Controls) {
  const { button, note } = controls
  const selection = ctx.CreateEditor("")
  let directory = "", loading = false, error = "", generation = 0
  let provider: ProviderInfo | undefined, trees: Worktree[] = [], tree: Worktree | undefined
  let files: ChangedFile[] = [], file: ChangedFile | undefined, comparison: Comparison | undefined
  let target: Target | undefined, requested: Anchor | undefined, draft: Anchor | undefined
  let base = "", expanded = "", width = 0, settings: Expansions = {}
  let view = contextView("", ""), rows: DiffRow[] = [], syntax: ReturnType<typeof highlightDiff> = {}
  let selecting: ContextHunk | undefined, version = 0
  let truncated = false
  let includeUnavailable = false
  const available = (entry: Worktree) => !entry.availability || entry.availability === "available"

  function job(work: (current: () => boolean) => Promise<void>, recover = true) {
    const token = ++generation
    const current = () => token === generation
    loading = true
    error = ""
    redraw()
    task.defer(async () => {
      try {
        await work(current)
      } catch (reason) {
        if (current() && recover && conflict(reason, "comparison")) {
          refresh(requested, false)
        } else if (current()) error = String(reason)
      } finally {
        if (current()) { loading = false; redraw() }
      }
    })
  }

  function project() {
    view = contextView(base, expanded, settings)
    rows = lines(view.diff)
    syntax = highlightDiff(rows, file!.path)
    selecting = undefined
    version++
    if (view.stale && !truncated) error = "Changes no longer match. Refresh the comparison."
  }

  async function showFile(next: ChangedFile, current: () => boolean) {
    const snapshot = comparison!
    file = next
    rows = []
    target = undefined
    draft = undefined
    selecting = undefined
    if (next.binary) return
    const query = { comparisonId: snapshot.comparisonId, path: next.path }
    const initial = await client.call("diff", { ...query, context: 3 })
    if (!current()) return
    if (initial.binary) { file = { ...next, binary: true }; return }
    const context = provider?.capabilities?.contextExpansion === false || initial.truncated ? 3 : Math.max(4, prefs.Get().context + 1)
    const wider = context === 3 ? initial : await client.call("diff", { ...query, context })
    if (!current()) return
    base = initial.patch
    truncated = !!(initial.truncated || wider.truncated)
    expanded = truncated ? initial.patch : wider.patch
    width = context
    settings = {}
    target = { ...snapshot, providerId: provider!.id, repositoryId: tree!.repositoryId,
      worktreeId: tree!.worktreeId, path: next.path, oldPath: next.oldPath, status: next.status }
    project()
    if (requested && locateAnchor(requested, target, rows).stale) {
      for (const hunk of view.hunks) {
        settings[hunk.aboveKey] = { above: context - 1, below: context - 1 }
      }
      project()
    }
  }

  function refresh(anchor?: Anchor, recover = true, resume?: Anchor) {
    requested = anchor
    const previous = file?.path
    file = undefined
    target = undefined
    comparison = undefined
    files = []
    rows = []
    const savedDraft = resume || (recover ? undefined : draft)
    draft = savedDraft
    selecting = undefined
    job(async current => {
      const info = await client.call("describe", {})
      const result = await client.call("worktrees", { directory })
      if (!current()) return
      provider = info
      trees = result.worktrees
      const preference = prefs.Get()
      tree = trees.find(t => t.worktreeId === (anchor?.worktreeId || preference.tree) && (anchor || includeUnavailable || available(t)))
      if (!anchor) tree ??= trees.find(t => t.root === directory && available(t)) || trees.find(available)
      if (!tree) throw new Error(anchor ? "Original worktree unavailable" : "No worktrees found")
      controls.sessions.observe(tree.worktreeId, trees)
      if (!available(tree)) throw new Error(`Worktree ${tree.availability} · ${tree.root}`)
      provider = tree.provider || info
      const mode = anchor?.mode ?? (preference.mode && provider.modes.includes(preference.mode) ? preference.mode : provider.modes[0])
      if (!provider.modes.includes(mode) || (anchor && (anchor.providerId !== provider.id || anchor.repositoryId !== tree.repositoryId))) {
        throw new Error("Original comparison unavailable")
      }
      const resolved = await client.call("resolve", { mode, repositoryId: tree.repositoryId, worktreeId: tree.worktreeId })
      if (!current()) return
      comparison = resolved
      const changes = await client.call("files", { comparisonId: resolved.comparisonId })
      if (!current()) return
      files = changes.files
      const next = anchor ? files.find(f => matchesFile(anchor, f)) : files.find(f => f.path === previous) || files[0]
      if (next) {
        try { await showFile(next, current) }
        finally { if (current() && savedDraft) draft = savedDraft }
      }
      else if (anchor) error = "Outdated · The file is no longer in this comparison."
    }, recover)
  }

  function expand(hunk: ContextHunk, side: "above" | "below") {
    const key = hunk[`${side}Key`]
    const count = nextExpansion(view, settings, key, side)
    job(async current => {
      if (width <= count) {
        const result = await client.call("diff", { comparisonId: comparison!.comparisonId, path: file!.path, context: count + 1 })
        if (!current()) return
        if (result.truncated || result.binary) throw new Error("More context is unavailable for this file.")
        expanded = result.patch
        width = count + 1
      }
      settings[key] = { ...settings[key], [side]: count }
      prefs.Set({ ...prefs.Get(), context: Math.max(prefs.Get().context, count) })
      project()
    })
  }

  function select(hunk: ContextHunk) {
    selecting = hunk
    selection.SetText(rows.slice(hunk.header + 1, hunk.last + 1).map(r => r.text).join("\n"))
    version++
    redraw()
  }

  function discuss() {
    const range = selection.Selection()
    const hunk = selecting!
    const start = selectionPoint(rows, hunk.header + 1, hunk.last, range.start)
    const end = selectionPoint(rows, hunk.header + 1, hunk.last, range.stop)
    try {
      const anchor = start && end && captureAnchor(target!, rows, start, end)
      if (!anchor) throw new Error("Select source text within one hunk.")
      // Omit absent optional fields before crossing the native data bridge.
      draft = JSON.parse(JSON.stringify(anchor))
      selecting = undefined
      version++
      error = ""
    } catch (reason) { error = String(reason) }
    redraw()
  }

  function diff(id: string) {
    const inline = new Map<number, IssueSummary[]>()
    const outdated: IssueSummary[] = []
    const marked = new Map<number, { start: number; end: number }>()
    let scroll: number | undefined
    if (!id && draft) {
      const found = locateAnchor(draft, target!, rows)
      for (const point of found.positions) marked.set(point.row, point)
      scroll = found.positions[0]?.row
    }
    for (const issue of client.feed.issues) {
      const a = issue.anchor
      if (!a || a.worktreeId !== tree?.worktreeId || a.mode !== comparison?.mode || !matchesFile(a, file!)) continue
      const found = locateAnchor(a, target!, rows)
      if (found.stale) { outdated.push(issue); continue }
      const end = found.positions.at(-1)!.row
      if (issue.id === id) {
        for (const point of found.positions) marked.set(point.row, point)
        scroll = found.positions[0].row
      }
      inline.set(end, [...(inline.get(end) || []), issue])
    }
    const nodes: UiNode[] = []
    if (id && scroll === undefined && requested) {
      const found = locateAnchor(requested, target!, rows)
      if (found.stale) nodes.push(note("Outdated · Showing the original context in the discussion."))
      else scroll = found.positions[0].row
    }
    if (truncated) nodes.push(note("Truncated patch · Some lines and discussions may be missing."))
    if (view.stale && !truncated) return note("Refresh to view this diff.")
    if (!view.diff) return note("No textual changes")
    const above = new Map(view.hunks.map(h => [h.header, h]))
    const below = new Map(view.hunks.map(h => [h.last, h]))
    const expandable = !truncated && provider?.capabilities?.contextExpansion !== false
    // Replace the hunk in place, keeping a single visible source of selectable text.
    const editing = !id ? selecting : undefined
    const hidden = editing ? editing.last - editing.header : 0
    nodes.push(ui.virtualList({
      key: `patch:${file!.path}`, grow: 1, estimatedRowHeight: 21, scrollToIndex: editing?.header ?? scroll,
      count: rows.length + outdated.length - hidden, version: `${version}:${id}:${client.feed.issues.map(i => i.version).join(",")}:${loading}:${editing ? selection.Version() : ""}`,
      renderRow(visible) {
        const index = editing && visible > editing.header ? visible + hidden : visible
        const row = rows[index]
        if (!row) return ui.col({ gap: 4 }, [note("Outdated"), controls.card(outdated[index - rows.length])])
        const content: UiNode[] = []
        const head = above.get(index), tail = below.get(index)
        if (editing && index === editing.header) {
          return ui.col({ gap: 4, fill: "surface-1" }, [
            note(row.text),
            ui.field({ key: `select:${index}`, label: "Select diff text", editor: selection,
              multiline: true, mono: true, readOnly: true, h: Math.min(320, 36 + hidden * 21) }),
            ui.row({ gap: 5 }, [button("Discuss selection", discuss), button("Cancel", () => { selecting = undefined; version++; redraw() })]),
          ])
        }
        if (head && !id) {
          const actions = [button("Select text…", () => select(head), loading)]
          if (expandable && head.above) actions.push(button("↑ More context", () => expand(head, "above"), loading))
          content.push(ui.row({ gap: 4 }, actions))
        }
        if (row.side) {
          const fill = marked.has(index) ? "accent-subtle" : row.kind === "add" ? "status-success-bg" : row.kind === "delete" ? "status-danger-bg" : "bg-base"
          const mark = marked.get(index)
          const source = rowText(row)
          const tokens = mark ? [source.slice(0, mark.start),
            { text: source.slice(mark.start, mark.end), bold: true, underline: true }, source.slice(mark.end)]
            : syntax[index]?.map(t => ({ text: t.content, color: colors[t.color || ""] })) || [source]
          content.push(ui.row({ fill, gap: 4 }, [
            ui.text(`${row.oldLine || ""} ${row.newLine || ""}`, { w: 82, mono: true, size: 11, color: "text-weak" }),
            ui.rich([row.text[0], ...tokens], { mono: true, selectable: true, grow: 1, wrap: true }),
          ]))
        } else content.push(note(row.text))
        for (const issue of inline.get(index) || []) {
          if (issue.id !== id) content.push(controls.card(issue))
        }
        if (expandable && tail?.below) content.push(button("↓ More context", () => expand(tail, "below"), loading))
        return ui.col({ gap: 3 }, content)
      },
    }))
    return ui.col({ grow: 1, gap: 4 }, nodes)
  }

  function render(id: string) {
    const nodes: UiNode[] = []
    if (!id) {
      const active = trees.filter(available)
      const visible = tree && !available(tree) ? [...active, tree] : active
      nodes.push(ui.row({ gap: 6 }, [
        ui.select({ grow: 1, value: tree?.worktreeId, placeholder: "Worktree", options: visible.map(t => ({ value: t.worktreeId, label: `${t.branch || t.name || "Detached"} · ${t.root}${!available(t) ? ` · ${t.availability}` : ""}` })),
          onChange: e => { includeUnavailable = false; prefs.Set({ ...prefs.Get(), tree: e.value }); refresh() } }),
        ui.select({ value: comparison?.mode, placeholder: "Mode", options: (provider?.modes || []).map(value => ({ value, label: value })),
          onChange: e => { prefs.Set({ ...prefs.Get(), tree: tree?.worktreeId, mode: e.value as Mode }); refresh() } }),
        button("Refresh", () => { client.refresh(); refresh() }, loading),
      ]))
      if (active.length < trees.length) nodes.push(button(`Find worktree · ${trees.length - active.length} unavailable`, () => task.spawn(async () => {
        const selected = await ctx.GetService("Dialog").SelectAsync({
          title: "Select worktree", placeholder: "Search name, branch or path…", value: tree?.worktreeId,
          options: [...active, ...trees.filter(t => !available(t))].map(t => ({
            value: t.worktreeId, label: t.branch || t.name || t.root, description: t.root,
            group: available(t) ? "Available" : "Unavailable",
          })),
        })
        if (!selected) return
        includeUnavailable = !active.some(t => t.worktreeId === selected)
        prefs.Set({ ...prefs.Get(), tree: selected })
        refresh()
      })))
      if (tree) nodes.push(controls.sessions.manage(tree.worktreeId))
      const saved = Object.values(controls.drafts.Get()).filter(d => d.anchor)
      if (saved.length) nodes.push(ui.select({ placeholder: "Resume inline draft…", options: saved.map(d => ({ value: draftKey(d.anchor!), label: `${d.anchor!.path} · ${anchorLabel(d.anchor!)}` })),
        onChange: e => {
          const anchor = saved.find(d => draftKey(d.anchor!) === e.value)?.anchor
          if (!anchor) return
          controls.sessions.observe(anchor.worktreeId)
          refresh(anchor, true, anchor)
        } }))
      if (files.length) nodes.push(ui.select({ value: file?.path, options: fileOptions(files), onChange: e => {
        const next = files.find(f => f.path === e.value)
        if (next) { requested = undefined; job(current => showFile(next, current)) }
      } }))
    }
    if (loading) nodes.push(note("Loading comparison…"))
    if (error) {
      nodes.push(note(error))
      if (id) nodes.push(button("Refresh comparison", () => refresh(requested), loading))
    }
    if (file?.binary) nodes.push(note("Binary file"))
    else if (target) nodes.push(diff(id))
    else if (!loading && !error) nodes.push(note("No changes"))
    if (!id && draft && !loading && !selecting) {
      const archived = !target || view.stale || locateAnchor(draft, target, rows).stale
      nodes.push(ui.col({ gap: 4 }, [
        note(`${archived ? "Archived context · " : ""}${draft.worktreeId} · ${draft.mode} · ${draft.path} · ${anchorLabel(draft)} · ${draft.snapshotId}`),
        ui.col({ maxH: 100, scrollY: true }, [ui.text(archived
          ? [draft.before, draft.excerpt, draft.after].filter(Boolean).join("\n") : draft.excerpt, { mono: true, selectable: true })]),
        controls.composer(draftKey(draft), draft),
        button("Hide draft", () => { draft = undefined; version++; redraw() }),
      ]))
    }
    return ui.col({ grow: 1, gap: 5, ...(id ? { maxH: 210 } : {}) }, nodes)
  }

  return {
    start(path: string) {
      if (!client.feed.ready || !path || directory === path) return
      directory = path
      task.defer(() => refresh(requested))
    },
    reveal(anchor: Anchor) { requested = anchor; if (directory) refresh(anchor) },
    finish(anchor: Anchor) { if (anchor === draft) draft = undefined; refresh(anchor) },
    render,
  }
}
