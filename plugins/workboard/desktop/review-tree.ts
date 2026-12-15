import type { ChangedFile, Comparison, Mode, Worktree } from "../shared/provider.ts"
import type { IssueSummary } from "../shared/types.ts"
import type { ReviewRow } from "../shared/rpc.ts"
import { fileTree } from "../review/file-tree.ts"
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
type Section = {
  start: number
  root: Worktree
  key: string
  open: boolean
  count?: number
  status?: string
  retry?: boolean
  content?: ReturnType<typeof content>
}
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
const describe = (root: Worktree) => [name(root), root.provider?.name, root.provider?.id, root.repositoryId, root.branch, root.root].filter(Boolean).join(" · ")

function content(id: string, listing: Listing | undefined, discussions: Map<string, IssueSummary[]> | undefined,
  query: string, folded: Set<string>, filtering: boolean, allocate: (path: string, depth: number) => number) {
  const changes = new Map<string, ChangedFile>()
  const notes = new Map(discussions)
  for (const change of listing?.files ?? []) changes.set(change.path, change)
  if (notes.size) for (const change of changes.values()) {
    if (change.status !== "renamed" || !change.oldPath || changes.has(change.oldPath)) continue
    const previous = notes.get(change.oldPath)
    if (!previous) continue
    notes.set(change.path, [...(notes.get(change.path) || []), ...previous])
    notes.delete(change.oldPath)
  }
  const paths: string[] = []
  for (const path of changes.keys()) if (!query || path.toLowerCase().includes(query)) paths.push(path)
  for (const path of notes.keys()) if (!changes.has(path) && (!query || path.toLowerCase().includes(query))) paths.push(path)
  let hidden: Set<string> | undefined
  if (!filtering && folded.size) for (const item of folded) {
    try {
      const [owner, kind, path] = JSON.parse(item)
      if (owner === id && kind === "directory") (hidden ??= new Set()).add(path)
    } catch { /* ignore obsolete preference keys */ }
  }
  const tree = fileTree(paths, changes, hidden, allocate)
  return { listing, changes, notes, ...tree }
}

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
  let settled = 0, revision = 0
  let previous: unknown[] = [], sections: Section[] = [], count = 0
  let source: Worktree[] | undefined, issues: IssueSummary[] | undefined, sorted: ReturnType<typeof inventory> | undefined
  let mode: Mode | undefined, selection = "", error = "", version = 0
  let focus: number | undefined
  let visible: { first: number; last: number } | undefined
  let pending: { index: number; key: string; remount?: boolean } | undefined
  let restore: typeof pending
  let serial = 1, bases = new Map<string, Map<string, number>>()
  filter.Changed.Connect(redraw)

  function invalidate(worktreeId?: string) {
    revision++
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
        if (cache.get(worktreeId) === entry) { settled++; revision++; redraw() }
      }
    })
  }

  function menu(tree: Worktree, path: string, directory: boolean, anchorKey: string, file: ChangedFile | undefined, issues: IssueSummary[]) {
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
    if (!sorted || source !== trees || issues !== client.feed.issues) {
      source = trees
      issues = client.feed.issues
      sorted = inventory(trees, issues)
      if (cache.size) {
        const onlineIds = new Set(trees.filter(available).map(t => t.worktreeId))
        for (const id of cache.keys()) if (!onlineIds.has(id)) cache.delete(id)
      }
    }
    const { roots, discussions } = sorted
    const prefs = preferences.Get()
    const expanded = new Set(prefs.expandedRoots)
    const folded = new Set(prefs.foldedDirectories)
    const query = filter.Text().trim().toLowerCase()
    if (mode !== state.mode) { cache.clear(); mode = state.mode }
    if (![...cache.values()].some(entry => entry.loading)) settled = 0
    if (!state.tracked && tree && comparison?.mode === mode && available(tree)) {
      cache.set(tree.worktreeId, { listing: { comparison, files } })
    }
    const active = tree && file ? key(tree.worktreeId, "file", file.path) : ""
    const reveal = !!active && active !== selection
    if (active !== selection) {
      selection = active
      if (active && tree && file) {
        const before = folded.size, opened = expanded.has(tree.worktreeId)
        expanded.add(tree.worktreeId)
        const parts = file.path.split("/")
        for (let i = 1; i < parts.length; i++) folded.delete(directoryKey(tree.worktreeId, parts.slice(0, i).join("/")))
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
    // The tracked feed replaces trees on each changed page. Footer ticks,
    // scrolling and inspector redraws do not change the virtual list.
    const inputs = [sorted, state.tracked, mode, revision, client.feed.ready, query, JSON.stringify([...expanded]),
      JSON.stringify([...folded]), !state.tracked && comparison, !state.tracked && files]
    if (inputs.some((value, i) => value !== previous[i])) {
      pending = restore
      restore = undefined
      sections = []
      count = 0
      const old = bases
      bases = new Map()
      for (const root of roots) append(root, old.get(root.worktreeId))
      previous = inputs
      version++
    }
    const current = sections, length = count
    function append(root: Worktree, prior: Map<string, number> | undefined) {
      const id = root.worktreeId
      const online = available(root)
      const supported = !root.provider || root.provider.modes.includes(state.mode)
      if (!state.tracked && expanded.has(id) && online && supported && !cache.has(id) && client.feed.ready) load(root, state.mode)
      const warm = state.tracked?.get(id)
      const entry = state.tracked ? undefined : cache.get(id)
      const listing = online && supported && warm?.comparison?.mode === state.mode && warm.files
        ? { comparison: warm.comparison, files: warm.files } : entry?.listing
      const matches = !query || describe(root).toLowerCase().includes(query)
      const section: Section = { root, key: key(id), start: count, count: listing?.files.length, open: expanded.has(id) || !matches }
      if (!section.open) { sections.push(section); count++; return }
      const notes = discussions.get(id)
      if (!matches && !listing?.files.length && !notes?.size) return
      // Reserve a range per leaf, not a string per directory. The same leaf
      // and depth keep their key even if a folded sibling shifts the row.
      const ids = new Map<string, number>()
      const index = content(id, listing, notes, matches ? "" : query, folded, !!query, (path, depth) => {
        const base = prior?.get(path) ?? serial
        if (base === serial) serial += depth + 1
        ids.set(path, base)
        return base
      })
      if (ids.size) bases.set(id, ids)
      if (!matches && !index.count) return
      section.content = index
      const failure = warm?.error || entry?.error
      section.status = !online ? "Worktree unavailable" : !supported ? `Mode unavailable: ${state.mode}` : failure ||
        ((state.tracked ? !warm?.files : entry?.loading) ? "Loading…" : listing && !index.count ? "No changes" : "")
      section.retry = !!failure
      sections.push(section)
      count += 1 + Number(!!section.status) + index.count
    }

    let cursor = 0
    function sectionAt(index: number) {
      if (index < current[cursor].start || current[cursor + 1]?.start <= index) {
        let low = 0, high = current.length
        while (low + 1 < high) {
          const mid = (low + high) >>> 1
          if (current[mid].start <= index) low = mid
          else high = mid
        }
        cursor = low
      }
      return current[cursor]
    }
    function offset(section: Section, index: number) {
      return index - section.start - (section.status ? 2 : 1)
    }
    // Rune uses the virtual key for focus. Keep it identical to the frame,
    // menu anchor without constructing a row or serializing ancestor paths.
    let firstDir = 0, afterDir = 0, base = 0
    function rowKey(index: number) {
      if (index >= firstDir && index < afterDir) return "dir:" + (base + index)
      const section = sectionAt(index)
      if (index === section.start) return section.key
      const i = offset(section, index)
      if (i < 0) return key(section.root.worktreeId, "status")
      const range = section.content!.range(i), start = index - i
      firstDir = start + range.start
      afterDir = start + range.end
      base = range.base - start
      return index < afterDir ? "dir:" + (base + index) : key(section.root.worktreeId, "file", range.path)
    }
    function depthAt(index: number) {
      const section = sectionAt(index)
      if (index === section.start) return 0
      const i = offset(section, index)
      return i < 0 ? 1 : section.content!.depthAt(i)
    }
    function materialize(index: number): Row {
      const section = sectionAt(index), { root, open, status, retry } = section
      const id = root.worktreeId
      if (index === section.start) return { key: section.key, depth: 0, title: name(root), help: `${describe(root)} · ${root.availability ?? "available"}`,
        icon: "branch", available: available(root), count: section.count, expanded: open, selected: tree?.worktreeId === id && (!file || !open),
        press: () => toggle(expanded, id) }
      const i = offset(section, index)
      if (i < 0) return { key: key(id, "status"), depth: 1, title: retry ? `Retry · ${status}` : status!, help: status!,
        color: retry ? "status-danger" : "text-weak", press: retry ? () => state.tracked ? client.track(state.mode, true) : invalidate(id) : undefined }
      const { pathAt, depthAt, colorAt, changes, notes, listing } = section.content!
      const path = pathAt(i), depth = depthAt(i)
      if (path.endsWith("/")) {
        const dir = path.slice(0, -1), saved = directoryKey(id, dir), opened = !!query || !folded.has(saved), item = rowKey(index)
        return { key: item, depth, title: dir.slice(dir.lastIndexOf("/") + 1), help: dir, icon: opened ? "folder-open" : "folder",
          expanded: opened, color: colorAt(i), press: () => toggle(folded, saved), menu: menu(root, dir, true, item, undefined, []) }
      }
      const item = key(id, "file", path), title = path.slice(path.lastIndexOf("/") + 1), change = changes.get(path), issues = notes.get(path) ?? []
      const press = () => {
        if (change && listing) actions.select(root, listing.comparison, listing.files, change)
        else if (issues.length) actions.openIssue(issues[0])
      }
      const help = `${change?.status ?? "Saved review"} · ${path}${change?.oldPath ? `\nFrom ${change.oldPath}` : ""}`
      return { key: item, depth, title, help, icon: `file:${title}`, selected: active === item,
        status: change?.status, issues, press, menu: menu(root, path, false, item, change, issues) }
    }

    function navigate(index: number, keyName?: string) {
      const row = materialize(index)
      if (keyName === "shift+F10" || keyName === "ContextMenu") return row.menu?.()
      if ((keyName === "ArrowLeft" && row.expanded) || (keyName === "ArrowRight" && row.expanded === false)) {
        focus = index
        restore = { index, key: row.key, remount: true }
        return row.press?.()
      }
      let next = index
      if (keyName === "Home") next = 0
      if (keyName === "End") next = length - 1
      if (keyName === "ArrowLeft" && row.depth) while (next > 0 && depthAt(next) >= row.depth) next--
      if (keyName === "ArrowRight" && row.expanded && index + 1 < length && depthAt(index + 1) > row.depth) next++
      if (keyName === "ArrowUp") next--
      if (keyName === "ArrowDown") next++
      while (next >= 0 && next < length && !materialize(next).press) next += keyName === "End" || keyName === "ArrowUp" ? -1 : 1
      if (next < 0 || next >= length) return
      pending = { index: next, key: rowKey(next) }
      focus = next
      redraw()
      if (!visible || (next >= visible.first && next < visible.last)) focusPending()
    }

    // A scroll request is consumed during layout. Focusing offscreen keys
    // before Rune has mounted the destination leaves focus on the old row.
    function focusPending() {
      const request = pending
      if (!request) return
      task.defer(() => {
        if (pending !== request || current !== sections) return
        pending = undefined
        ctx.GetService("Layout").Focus(request.key)
      })
    }
    function onVisibleRows({ first, last }: UiEvent) {
      if (current !== sections || first === undefined || last === undefined) return
      visible = { first, last }
      if (pending && !pending.remount && pending.index >= first && pending.index < last) focusPending()
    }

    function renderRow(index: number) {
      const row = materialize(index)
      // Folding can remount the focused row without changing the visible range.
      if (current === sections && pending?.remount && pending.index === index && pending.key === row.key) focusPending()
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
    let scroll = focus ?? -1
    if (reveal && tree && file) {
      const section = current.find(item => item.root.worktreeId === tree.worktreeId)
      const i = section?.content?.fileIndex(file.path) ?? -1
      if (section && i >= 0) scroll = section.start + (section.status ? 2 : 1) + i
    }
    // Only explicit navigation should scroll the tree, not inventory updates.
    if (scroll >= 0) focus = undefined
    return ui.col({ grow: 1, minH: 0, minW: 0, gap: 5, role: "region", label: "Worktrees and changed files" }, [
      ui.field({ editor: filter, minW: 0, w: "full", placeholder: "Filter tree…", label: "Filter worktrees and files", clearable: true }),
      error ? ui.text(error, { size: 12, color: "status-danger" }) : null,
      length ? ui.virtualList({ count: length, grow: 1, minH: 0, minW: 0, estimatedRowHeight: 22,
        version: JSON.stringify([version, !!state.compact, tree?.worktreeId, active]),
        rowKey, onVisibleRows, scrollToIndex: scroll < 0 || scroll >= length ? undefined : scroll, renderRow })
        : state.emptyMessage === "" ? null : ui.text(state.emptyMessage ?? (query ? "No worktrees match your filter." : "No worktrees found."), { size: 12, color: "text-weak" }),
    ])
  }
  function progress() {
    const pending = [...cache.values()].filter(entry => entry.loading).length
    return pending ? { done: settled, total: pending + settled } : undefined
  }
  return { render, invalidate, progress }
}
