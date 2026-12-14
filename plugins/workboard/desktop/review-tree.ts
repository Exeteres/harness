import type { ChangedFile, Comparison, Mode, Worktree } from "../shared/provider.ts"
import type { IssueSummary } from "../shared/types.ts"
import type { ReviewRow } from "../shared/rpc.ts"
import { fileTree, type FileNode } from "../review/file-tree.ts"
import { conflict, type connect } from "./client.ts"

export type ReviewTreeState = {
  tracked?: ReadonlyMap<string, ReviewRow>
  compact?: boolean
  emptyMessage?: string
  trees: Worktree[]
  mode: Mode
  tree?: Worktree
  comparison?: Comparison
  files: ChangedFile[]
  file?: ChangedFile
}

export type ReviewTreeAction = "changes" | "open" | "relative" | "absolute" | "original" | "reveal" | "discard"
export type ReviewTreeActions = {
  select(tree: Worktree, comparison: Comparison, files: ChangedFile[], file?: ChangedFile): void
  openIssue(issue: IssueSummary): void
  onAction(action: ReviewTreeAction, tree: Worktree, path: string, file?: ChangedFile): void | Promise<void>
}

type FileState = { canDiscard: boolean; workingStatus?: ChangedFile["status"]; oldPath?: string }
type Listing = { comparison: Comparison; files: ChangedFile[] }
type Entry = { loading?: boolean; error?: string; listing?: Listing }
type Row = {
  key: string
  depth: number
  title: string
  help: string
  icon?: string
  selected?: boolean
  expanded?: boolean
  color?: Color
  status?: ChangedFile["status"]
  count?: number
  issues?: IssueSummary[]
  available?: boolean
  press?: () => void
  menu?: (event?: UiEvent) => void
}

const badges: Record<ChangedFile["status"], [string, Color]> = {
  modified: ["M", "status-warning"], added: ["A", "status-success"], deleted: ["D", "status-danger"],
  copied: ["C", "status-info"], renamed: ["R", "status-info"], untracked: ["?", "status-success"],
  conflicted: ["!", "status-danger"],
}
const available = (tree: Worktree) => !tree.availability || tree.availability === "available"
const name = (tree: Worktree) => tree.name || tree.root.split("/").filter(Boolean).at(-1) || `Saved · ${tree.worktreeId.slice(-8)}`
const key = (...parts: string[]) => JSON.stringify(parts)
const directoryKey = (id: string, path: string) => key(id, "directory", path)

// Keep saved discussions reachable after a file leaves the comparison or a root disappears.
function inventory(trees: Worktree[], issues: IssueSummary[]) {
  const roots = new Map(trees.map(tree => [tree.worktreeId, tree]))
  const discussions = new Map<string, Map<string, IssueSummary[]>>()
  for (const issue of issues) {
    if (!issue.anchor) continue
    const { worktreeId, repositoryId, path } = issue.anchor
    if (!roots.has(worktreeId)) roots.set(worktreeId, { worktreeId, repositoryId, root: "", availability: "missing" })
    if (!discussions.has(worktreeId)) discussions.set(worktreeId, new Map())
    const paths = discussions.get(worktreeId)!
    if (!paths.has(path)) paths.set(path, [])
    paths.get(path)!.push(issue)
  }
  return {
    roots: Array.from(roots.values()).sort((a, b) => Number(available(b)) - Number(available(a)) || name(a).localeCompare(name(b))),
    discussions,
  }
}

export function reviewTree(ctx: WindowContext, client: ReturnType<typeof connect>, redraw: () => void, actions: ReviewTreeActions,
  ui: UiLibrary = require("@opencode/ui")) {
  const preferences = ctx.GetService("Store").Value<{ expandedRoots?: string[]; foldedDirectories?: string[] }>("preferences", {})
  const filter = ctx.CreateEditor("")
  const cache = new Map<string, Entry>()
  let settled = 0
  let mode: Mode | undefined, selection = "", error = "", version = 0
  let focus: string | undefined
  filter.Changed.Connect(redraw)

  function invalidate(worktreeId?: string) {
    if (worktreeId) cache.delete(worktreeId)
    else cache.clear()
    redraw()
  }

  function load(tree: Worktree, mode: Mode) {
    const { worktreeId, repositoryId } = tree
    const entry: Entry = { loading: true }
    cache.set(worktreeId, entry)
    // A mode change, refresh, or newer selection retires this exact request.
    task.defer(async () => {
      try {
        // A checkout can change between resolve and files. Only retry an
        // unpublished listing, once, while this request still owns the root.
        for (let attempt = 0; cache.get(worktreeId) === entry; attempt++) {
          const comparison = await client.call("resolve", { worktreeId, repositoryId, mode })
          if (cache.get(worktreeId) !== entry) return
          try {
            const { files } = await client.call("files", { comparisonId: comparison.comparisonId })
            if (cache.get(worktreeId) === entry) entry.listing = { comparison, files }
            return
          } catch (reason) {
            if (attempt || !conflict(reason, "comparison")) throw reason
          }
        }
      } catch (reason) {
        entry.error = String(reason)
      } finally {
        entry.loading = false
        if (cache.get(worktreeId) === entry) { settled++; redraw() }
      }
    })
  }

  function menu(tree: Worktree, node: FileNode, file: ChangedFile | undefined, issues: IssueSummary[]) {
    const { path, directory } = node
    const anchorKey = key(tree.worktreeId, directory ? "directory" : "file", path)
    return (event?: UiEvent) => task.spawn(async () => {
      try {
        const absolute = !!tree.root && !path.startsWith("/") && !path.split("/").includes("..")
        const accessible = absolute && available(tree)
        let inspection: FileState | undefined
        if (accessible && file && (!tree.provider || tree.provider.capabilities?.fileActions === true)) {
          // A branch comparison can contain a committed file that is now deleted locally.
          const { repositoryId, worktreeId } = tree
          inspection = await client.call("inspect", { repositoryId, worktreeId, path }).catch(() => undefined)
        }
        const source = file && !file.oldPath && inspection?.oldPath ? { ...file, oldPath: inspection.oldPath } : file
        const items: MenuEntry[] = [{ kind: "group", title: directory ? "Folder" : file?.status ?? "Saved review" }]
        const add = (id: ReviewTreeAction, title: string, enabled = true) => items.push({ id, title, enabled, danger: id === "discard" })
        if (!directory) {
          add("changes", "Open changes", !!file)
          add("open", "Open file", accessible && !!file && file.status !== "deleted" && inspection?.workingStatus !== "deleted")
        }
        add("relative", "Copy relative path")
        add("absolute", "Copy absolute path", absolute)
        if (source?.oldPath) add("original", "Copy original path")
        add("reveal", "Reveal in file manager", accessible)
        if (issues.length) items.push({ title: "Discussions", children: issues.map(issue => ({
          id: `issue:${issue.id}`, title: issue.root.body.slice(0, 80) || issue.root.attachments?.[0]?.name || "Discussion",
          detail: `${issue.anchor!.mode} · ${issue.status}`,
        })) })
        if (!directory) {
          items.push({ kind: "separator" })
          add("discard", "Discard uncommitted changes…", inspection?.canDiscard === true)
        }
        const anchor = event?.x !== undefined && event.y !== undefined ? { x: event.x, y: event.y } : { anchorKey }
        const value = await ctx.GetService("Menu").OpenAsync({ ...anchor, width: 236, items, label: directory ? "Folder actions" : "File actions" })
        ctx.GetService("Layout").Focus(anchorKey)
        if (!value) return
        error = ""
        const issue = issues.find(item => value === `issue:${item.id}`)
        if (issue) actions.openIssue(issue)
        else if (items.some(item => item.id === value && item.enabled)) await actions.onAction(value as ReviewTreeAction, tree, path, source)
      } catch (reason) { error = String(reason) }
      redraw()
    })
  }

  function render(state: ReviewTreeState): UiNode {
    const { trees, tree, file, comparison, files } = state
    const { roots, discussions } = inventory(trees, client.feed.issues)
    const expanded = new Set(preferences.Get().expandedRoots)
    const folded = new Set(preferences.Get().foldedDirectories)
    const query = filter.Text().trim().toLowerCase()
    const rows: Row[] = []
    if (mode !== state.mode) { cache.clear(); mode = state.mode }
    const onlineIds = new Set(trees.filter(available).map(t => t.worktreeId))
    for (const id of cache.keys()) if (!onlineIds.has(id)) cache.delete(id)
    if (![...cache.values()].some(entry => entry.loading)) settled = 0
    if (!state.tracked && tree && comparison?.mode === mode && available(tree)) {
      cache.set(tree.worktreeId, { listing: { comparison, files } })
    }
    const active = tree && file ? key(tree.worktreeId, "file", file.path) : ""
    if (active !== selection) {
      selection = active
      if (active && tree && file) {
        const before = folded.size, opened = expanded.has(tree.worktreeId)
        expanded.add(tree.worktreeId)
        const parts = file.path.split("/")
        for (let i = 1; i < parts.length; i++) folded.delete(directoryKey(tree.worktreeId, parts.slice(0, i).join("/")))
        focus = active
        if (!opened || folded.size !== before) task.defer(save)
      }
    }
    function save() {
      preferences.Set({ ...preferences.Get(), expandedRoots: [...expanded], foldedDirectories: [...folded] })
      redraw()
    }
    function toggle(set: Set<string>, id: string) {
      if (!set.delete(id)) set.add(id)
      save()
    }
    for (const root of roots) {
      const id = root.worktreeId
      const online = available(root)
      const supported = !root.provider || root.provider.modes.includes(state.mode)
      if (!state.tracked && expanded.has(id) && online && supported && !cache.has(id) && client.feed.ready) load(root, state.mode)
      const warm = state.tracked?.get(id)
      const entry: Entry | undefined = state.tracked ? {
        error: warm?.error, loading: !warm?.files,
        listing: online && supported && warm?.comparison?.mode === mode && warm.files
          ? { comparison: warm.comparison, files: warm.files } : undefined,
      } : cache.get(id)
      const listing = entry?.listing
      const changes = new Map(listing?.files.map(change => [change.path, change]))
      const notes = new Map(discussions.get(id))
      for (const change of changes.values()) {
        if (change.status !== "renamed" || !change.oldPath || changes.has(change.oldPath)) continue
        const previous = notes.get(change.oldPath)
        if (!previous) continue
        notes.set(change.path, [...(notes.get(change.path) || []), ...previous])
        notes.delete(change.oldPath)
      }
      const description = [name(root), root.provider?.name, root.provider?.id, root.repositoryId, root.branch, root.root].filter(Boolean).join(" · ")
      const matches = description.toLowerCase().includes(query)
      const paths = [...new Set([...changes.keys(), ...notes.keys()])].filter(path => matches || path.toLowerCase().includes(query))
      if (!matches && !paths.length) continue
      const open = expanded.has(id) || (!matches && paths.length > 0)
      rows.push({ key: key(id), depth: 0, title: name(root), help: `${description} · ${root.availability ?? "available"}`,
        icon: "branch", available: online, count: listing?.files.length, expanded: open, selected: tree?.worktreeId === id && (!file || !open),
        press: () => toggle(expanded, id) })
      if (!open) continue
      const status = !online ? "Worktree unavailable" : !supported ? `Mode unavailable: ${state.mode}` : entry?.error ||
        (entry?.loading ? "Loading…" : listing && !paths.length ? "No changes" : "")
      if (status) rows.push({ key: key(id, "status"), depth: 1, title: entry?.error ? `Retry · ${status}` : status,
        help: status, color: entry?.error ? "status-danger" : "text-weak",
        press: entry?.error ? () => state.tracked ? client.track(state.mode, true) : invalidate(id) : undefined })

      function visit(nodes: FileNode[], depth: number): Color | undefined {
        let color: Color | undefined
        for (const node of nodes) {
          const path = node.path
          if (node.directory) {
            const dir = directoryKey(id, path)
            const opened = !!query || !folded.has(dir)
            const press = () => toggle(folded, dir)
            const row: Row = { key: dir, depth, title: node.name, help: path, icon: opened ? "folder-open" : "folder",
              expanded: opened, press, menu: menu(root, node, undefined, []) }
            rows.push(row)
            const start = rows.length
            row.color = visit(node.children, depth + 1)
            if (!opened) rows.length = start
            if (row.color && color !== "status-danger") color = row.color
            continue
          }
          const change = changes.get(path), issues = notes.get(path) ?? []
          const item = key(id, "file", path)
          const press = () => {
            if (change && listing) actions.select(root, listing.comparison, listing.files, change)
            else if (issues.length) actions.openIssue(issues[0])
          }
          if (change) color = change.status === "conflicted" ? "status-danger" : color || "status-warning"
          const help = `${change?.status ?? "Saved review"} · ${path}${change?.oldPath ? `\nFrom ${change.oldPath}` : ""}`
          rows.push({ key: item, depth, title: node.name, help, icon: `file:${node.name}`, selected: active === item,
            status: change?.status, issues, press, menu: menu(root, node, change, issues) })
        }
        return color
      }
      visit(fileTree(paths), 1)
    }

    function navigate(index: number, keyName?: string) {
      const row = rows[index]
      if (keyName === "shift+F10" || keyName === "ContextMenu") return row.menu?.()
      if ((keyName === "ArrowLeft" && row.expanded) || (keyName === "ArrowRight" && row.expanded === false)) return row.press?.()
      let next = index
      if (keyName === "Home") next = 0
      if (keyName === "End") next = rows.length - 1
      if (keyName === "ArrowLeft" && row.depth) while (next > 0 && rows[next].depth >= row.depth) next--
      if (keyName === "ArrowRight" && row.expanded && rows[index + 1]?.depth > row.depth) next++
      if (keyName === "ArrowUp") next--
      if (keyName === "ArrowDown") next++
      while (rows[next] && !rows[next].press) next += keyName === "End" || keyName === "ArrowUp" ? -1 : 1
      if (!rows[next]) return
      focus = rows[next].key
      redraw()
      task.defer(() => ctx.GetService("Layout").Focus(rows[next].key))
    }

    function renderRow(index: number) {
      const row = rows[index]
      const compact = state.compact
      const parts: UiNode[] = []
      if (row.expanded !== undefined) parts.push(ui.icon(row.expanded ? "chevron-down" : "chevron-right", { size: 16, color: "icon-weak" }))
      if (row.icon) parts.push(ui.icon(row.icon, { size: 16, mr: compact ? 2 : 6, color: "icon-weak", opacity: row.status === "deleted" ? 0.65 : 1 }))
      const badge = row.status && badges[row.status]
      let title = row.title
      if (compact && row.issues) {
        // Keep both ends of long basenames, without splitting surrogate pairs.
        const chars = Array.from(title)
        const limit = row.issues.length ? 11 : 14
        if (chars.length > limit) title = `${chars.slice(0, limit - 7).join("")}…${chars.slice(-6).join("")}`
      }
      parts.push(ui.rich([{ text: title, strike: row.status === "deleted" }], { size: compact ? 12 : 13, grow: 1, shrink: true, minW: 0, truncate: true,
        color: badge?.[1] || row.color || "text-base" }))
      if (row.count !== undefined) parts.push(ui.text(row.count, { size: 10, tabular: true, color: "text-weak" }))
      if (row.available !== undefined) parts.push(ui.box({ w: 5, h: 5, ml: 6, radius: 3, fill: row.available ? "status-success" : "text-faint" }, []))
      if (row.issues?.length) {
        const open = row.issues.filter(item => item.status === "open").length
        parts.push(ui.icon("comment", { size: 12, color: "status-warning" }), ui.text(row.issues.length, {
          size: 11, ml: 3, color: "status-warning", help: `${open} open / ${row.issues.length} total discussions` }))
      }
      if (badge) parts.push(ui.text(badge[0], { color: badge[1], size: 11, minW: compact ? 10 : 12, ml: compact ? 2 : 5, textAlign: "center" }))
      const indent = compact ? Math.min(row.depth * 8, 24) : (row.expanded === undefined ? 24 : 8) + row.depth * 8
      return ui.frame({ key: row.key, instantChanges: true, enter: "none", exit: "none", layout: false, h: 22, w: "full", minW: 0, clip: true, pl: indent,
        pr: compact ? 2 : 8, direction: "row", align: "center", role: row.press ? "button" : "status", label: row.help, help: row.help,
        hover: "surface-hover", hoverTransition: "instant", fill: row.selected ? "surface-selected" : undefined, selected: row.selected,
        focusable: !!row.press, onPress: row.press, onContextMenu: row.menu,
        keys: ["ArrowUp", "ArrowDown", "ArrowRight", "ArrowLeft", "Home", "End", "ContextMenu", "shift+F10"], onKey: e => navigate(index, e.keyName) }, parts)
    }
    const scroll = rows.findIndex(row => row.key === focus)
    // Only explicit navigation should scroll the tree, not inventory updates.
    if (scroll >= 0) focus = undefined
    return ui.col({ grow: 1, minH: 0, minW: 0, gap: 5, role: "region", label: "Worktrees and changed files" }, [
      ui.field({ editor: filter, minW: 0, w: "full", placeholder: "Filter tree…", label: "Filter worktrees and files", clearable: true }),
      error ? ui.text(error, { size: 12, color: "status-danger" }) : null,
      rows.length ? ui.virtualList({ count: rows.length, grow: 1, minH: 0, minW: 0, estimatedRowHeight: 22, version: ++version,
        rowKey: i => rows[i].key, scrollToIndex: scroll < 0 ? undefined : scroll, renderRow })
        : state.emptyMessage === "" ? null : ui.text(state.emptyMessage ?? (query ? "No worktrees match your filter." : "No worktrees found."), { size: 12, color: "text-weak" }),
    ])
  }
  function progress() {
    const pending = [...cache.values()].filter(entry => entry.loading).length
    return pending ? { done: settled, total: pending + settled } : undefined
  }
  return { render, invalidate, progress }
}
