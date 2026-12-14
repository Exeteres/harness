import type { ChangedFile, Comparison, Mode, ProviderInfo, Worktree } from "../shared/provider.ts"
import type { ActionTarget, DiscardPlan } from "../shared/actions.ts"
import type { DraftFile } from "./attachments.ts"
import type { Anchor, IssueSummary, SessionRef, Status } from "../shared/types.ts"
import type { sessionsFor } from "./sessions.ts"
import { conflict, type connect } from "./client.ts"
import { reviewTree, type ReviewTreeAction } from "./review-tree.ts"
import {
  anchorLabel, contextView, languageFor, lines, matchesFile, nextExpansion, rowText, sourceKey,
  type ContextHunk, type DiffRow, type Expansions, type Position, type Target,
} from "../review/index.ts"
import { locateAnchor, selectionAnchor, visible } from "./selection.ts"

const ui = require("@opencode/ui")
export type Preferences = { status: Status | "all"; mode?: Mode; context: number }
export type Draft = { body: string; anchor?: Anchor; requestId?: string; target?: SessionRef; source?: SessionRef; boardOnly?: boolean; files?: DraftFile[] }
type Controls = {
  sessions: ReturnType<typeof sessionsFor>
  card: (issue: IssueSummary) => UiNode
  thread: (id: string) => UiNode
  open: (issue: IssueSummary) => void
  close: () => void
  focus: (key: string, anchor: Anchor) => void
  composer: (key: string, anchor: Anchor, dismiss: () => void) => UiNode
  pending?: (key: string) => boolean
  drafts: StoreValue<Record<string, Draft>>
  button: (text: string, action: () => void, disabled?: boolean) => UiNode
  note: (text: string) => UiNode
}
const modes = [
  ["all", "All", "Merge base → working copy", "Review committed, staged, and unstaged changes together."],
  ["branch", "Branch", "Committed branch diff", "Review committed changes since the branch’s merge base."],
  ["working", "Uncommitted", "Staged + unstaged changes", "Review staged and unstaged changes to tracked files."],
  ["staged", "Staged", "HEAD → index", "Review changes staged for commit."],
  ["unstaged", "Unstaged", "Index → working copy", "Review changes not yet staged for commit."],
] as const

const contextLimit = 10000

function originalText(anchor: Anchor) {
  return [anchor.before, anchor.excerpt, anchor.after].filter(line => line !== undefined).join("\n")
}

function draftKey(a: Anchor) {
  return `code:${JSON.stringify([a.providerId, a.repositoryId, a.worktreeId, a.mode, a.snapshotId, a.path, anchorLabel(a)])}`
}

export function reviewPanel(ctx: WindowContext, client: ReturnType<typeof connect>, prefs: StoreValue<Preferences>,
  redraw: () => void, controls: Controls) {
  const { button, note } = controls
  let started = false, loading = false, error = "", generation = 0
  let discardResult: { message: string; success: boolean } | undefined
  let trees: Worktree[] = [], tree: Worktree | undefined
  let providers: ProviderInfo[] = [], discoveryErrors: string[] = []
  let discovery = 0
  const discovering = new Set<string>()
  const retries = new Map<string, () => void>()
  let files: ChangedFile[] = [], file: ChangedFile | undefined, comparison: Comparison | undefined
  let target: Target | undefined, requested: Anchor | undefined, draft: Anchor | undefined
  let navigation = 0
  let base = "", expanded = "", width = 0, settings: Expansions = {}
  let view = contextView("", ""), rows: DiffRow[] = []
  let truncated = false, comments = false, entries = false, expanding = ""
  let mode: Mode = prefs.Get().mode || "all"
  const createBrowser = () => reviewTree(ctx, client, redraw, { select, openIssue: controls.open, onAction })
  let browser = createBrowser()

  // Explicit navigation must reveal even a previously filtered or folded path.
  // The tree owns its transient query and focus; expansion preferences live in Store.
  function navigate() {
    navigation++
    browser = createBrowser()
  }

  const modal = ctx.GetService("Dialog")
  const dialogChanged = ctx.CreateSignal()
  let preview: { root: Worktree; target: ActionTarget; plan: DiscardPlan } | undefined
  let busy = false
  ctx.AddDialog({
    id: "discard", title: "Discard uncommitted changes?", size: "normal",
    canDismiss: () => !busy,
    onDismiss() { preview = undefined },
    render() {
      dialogChanged.Version()
      if (!preview) return null
      const { root, plan } = preview
      const block = (text: string) => ui.col({ fill: "bg-weak", pad: 8, radius: 4 }, [ui.text(text, { mono: true, size: 12, selectable: true, wrap: true })])
      return ui.col({ gap: 12, pad: 20 }, [
        ui.text("This permanently discards staged and unstaged changes to the selected file. Added files are removed. Committed changes are kept.", { wrap: true }),
        ui.text(plan.description, { wrap: true }), block(plan.paths.join("\n")), note("Worktree"), block(root.root),
        note("Commands"), block(plan.commands.join("\n")),
        ui.row({ gap: 8, justify: "end" }, [
          ui.button({ text: "Cancel", autofocus: true, disabled: busy, onPress: () => { if (!busy) { preview = undefined; modal.Close() } } }),
          ui.button({ text: "Discard changes", variant: "danger", disabled: busy, loading: busy, onPress: confirmDiscard }),
        ]),
      ])
    },
  })

  function confirmDiscard() {
    if (!preview || busy) return
    const { plan, target: action } = preview
    busy = true
    dialogChanged.Fire()
    task.spawn(async () => {
      try {
        if (ctx.GetService("System").Now() >= plan.expiresAt) throw new Error("Preview expired")
        await client.call("discard", { ...action, token: plan.token, confirmed: true })
        discardResult = { success: true, message: `Discarded uncommitted changes · ${plan.paths.join(", ")}` }
      } catch (reason) {
        discardResult = { success: false, message: `${action.path}: ${reason} · Check the refreshed changes before preparing another preview.` }
      } finally {
        // A provider can fail after applying part of a rename. Never reuse that listing.
        if (tree?.worktreeId === action.worktreeId && !entries) {
          refresh(requested, draft, true, action.worktreeId, file?.path, discardResult?.success ? action.path : undefined)
        } else {
          if (tree?.worktreeId === action.worktreeId) {
            generation++
            loading = false
            tree = file = comparison = target = undefined
            files = []
          }
          browser.invalidate(action.worktreeId)
        }
        busy = false
        preview = undefined
        if (modal.IsOpen("discard")) modal.Close()
        redraw()
      }
    })
  }

  async function onAction(action: ReviewTreeAction, root: Worktree, path: string, change?: ChangedFile) {
    const system = ctx.GetService("System")
    if (action === "relative") return system.CopyText(path)
    if (action === "original") return system.CopyText(change?.oldPath || path)
    if (!root.root || !path || path.startsWith("/") || path.split("/").includes("..")) throw new Error("Unavailable file path")
    const absolute = `${root.root.replace(/\/$/, "")}/${path}`
    if (action === "absolute") return system.CopyText(absolute)
    if (action === "reveal") return system.Reveal(absolute)
    if (action === "open" && !system.OpenPath(absolute)) throw new Error("Unable to open this file in the current workspace.")
    if (action === "discard" && change && !busy && !preview) {
      if (!root.provider?.capabilities?.fileActions) throw new Error("This worktree does not support file actions.")
      const target = { repositoryId: root.repositoryId, worktreeId: root.worktreeId, path }
      const plan = await client.call("prepareDiscard", target)
      if (busy || preview) return
      discardResult = undefined
      preview = { root, target, plan }
      modal.Open("discard")
    }
    if (action === "changes") {
      controls.close()
      refresh(undefined, undefined, true, root.worktreeId, path)
    }
  }

  function job(work: (current: () => boolean) => Promise<void>, recover = true) {
    const token = ++generation
    const current = () => token === generation
    loading = true
    error = ""
    redraw()
    task.defer(async () => {
      try { if (current()) await work(current) }
      catch (reason) {
        if (!current()) return
        const stale = conflict(reason, "comparison")
        if (target && stale) error = "The comparison changed. Refresh to load the latest changes."
        else if (recover && stale) refresh(requested, draft, false, tree?.worktreeId, file?.path)
        else error = String(reason)
      } finally {
        if (current()) { loading = false; expanding = ""; redraw() }
      }
    })
  }

  function project(patch: string, next: Expansions) {
    const projected = contextView(base, patch, next)
    if (projected.stale && !truncated) throw new Error("File changed while loading context. Refresh the diff and retry.")
    view = projected
    expanded = patch
    settings = next
    rows = lines(view.diff)
  }

  async function inspect(current: () => boolean) {
    if (!file || file.binary || !comparison || !tree) return
    const provider = tree.provider!
    const query = { comparisonId: comparison.comparisonId, path: file.path }
    const initial = await client.call("diff", { ...query, context: 3 })
    if (!current()) return
    if (initial.binary) { file = { ...file, binary: true }; return }
    const context = provider.capabilities?.contextExpansion === true && !initial.truncated ? 4 : 3
    const probe = context === 3 ? initial : await client.call("diff", { ...query, context })
    if (!current()) return
    base = initial.patch
    truncated = !!(initial.truncated || probe.truncated)
    width = context
    project(truncated ? base : probe.patch, {})
    target = { ...comparison, providerId: provider.id, repositoryId: tree.repositoryId, worktreeId: tree.worktreeId,
      path: file.path, oldPath: file.oldPath, status: file.status }
    if (requested && context === 4 && !truncated && locateAnchor(requested, target, rows).stale) {
      const count = Math.min(contextLimit, Math.max(3, prefs.Get().context || 3))
      if (count <= 3) return
      const wider = await client.call("diff", { ...query, context: count + 1 })
      if (!current() || wider.truncated || wider.binary) return
      const next: Expansions = {}
      for (const hunk of view.hunks) next[hunk.aboveKey] = { above: count, below: count }
      project(wider.patch, next)
      width = count + 1
    }
  }

  function select(root: Worktree, snapshot: Comparison, changes: ChangedFile[], next?: ChangedFile) {
    if (!trees.includes(root) || mode !== snapshot.mode || !root.provider?.modes.includes(mode)) return
    controls.close()
    tree = root
    comparison = snapshot
    files = changes
    file = next
    entries = comments = false
    draft = requested = target = undefined
    expanding = ""
    controls.sessions.observe(root.worktreeId)
    job(inspect)
  }

  function refresh(anchor?: Anchor, resume?: Anchor, recover = true, root = anchor?.worktreeId, path = anchor?.path, discardedPath?: string) {
    if (recover && !anchor) controls.close()
    requested = anchor
    draft = resume
    if (anchor) mode = anchor.mode
    expanding = ""
    entries = false
    comments = !!anchor && !resume
    file = tree = target = comparison = undefined
    files = []
    trees = []
    providers = []
    discoveryErrors = []
    browser.invalidate()
    // Selecting a file retires inspector requests, never sibling inventories.
    const epoch = ++discovery
    const preferred = mode
    const inspector = ++generation
    discovering.clear()
    retries.clear()
    loading = !!root
    error = ""
    redraw()
    const inventory = new Map<string, Worktree>()
    const owners = new Map<string, string>()
    const failures = new Map<string, string[]>()
    function load(providerId: string) {
      if (epoch !== discovery || discovering.has(providerId)) return
      discovering.add(providerId)
      retries.delete(providerId)
      redraw()
      task.defer(async () => {
        const result = await client.call("worktrees", { providerId }).catch(reason => ({
          worktrees: [], errors: [{ message: String(reason) }],
        }))
        if (epoch !== discovery) return
        discovering.delete(providerId)
        const errors = (result.errors ?? []).map(e => `${providerId}: ${e.message}`)
        for (const [key, owner] of owners) if (owner === providerId) {
          owners.delete(key)
          inventory.delete(key)
          browser.invalidate(key)
        }
        merge(providerId, result.worktrees, errors)
        failures.set(providerId, errors)
        if (errors.length) retries.set(providerId, () => load(providerId))
        discoveryErrors = [...failures.values()].flat()
        redraw()
        if (!root || inspector !== generation) return
        let match = inventory.get(root)
        if (!match && anchor && providerId === anchor.providerId) {
          match = trees.find(t => t.provider?.id === providerId && t.repositoryId === anchor!.repositoryId && t.nativeWorktreeId === root)
          if (match) {
            const mapped = { ...anchor, worktreeId: match.worktreeId }
            if (resume) {
              const from = draftKey(resume), to = draftKey(mapped)
              const drafts = { ...controls.drafts.Get() }
              if (!drafts[from] || drafts[to] || controls.pending?.(from)) {
                loading = false
                error = "The original draft cannot be moved without replacing another draft."
                redraw()
                return
              }
              // Keep the original operation and request fingerprint intact.
              drafts[to] = { ...drafts[from], anchor: mapped }
              delete drafts[from]
              controls.drafts.Set(drafts)
              draft = resume = mapped
            }
            requested = anchor = mapped
            root = match.worktreeId
          }
        }
        if (match || !discovering.size || providerId === anchor?.providerId) {
          if (!match?.provider || (match.availability && match.availability !== "available")) {
            loading = false
            error = "Original worktree unavailable"
            redraw()
          } else job(current => restore(match, current), recover)
        }
      })
    }
    task.defer(async () => {
      try {
        const { providerIds } = await client.call("providers", {})
        if (epoch !== discovery) return
        for (const id of providerIds) load(id)
        if (providerIds.length) return
        if (root) error = "Original worktree unavailable"
      } catch (reason) {
        if (epoch !== discovery) return
        error = String(reason)
      }
      loading = false
      redraw()
    })
    function merge(providerId: string, entries: Worktree[], errors: string[]) {
      const descriptors = new Map<string, ProviderInfo>()
      for (const entry of entries) {
        const descriptor = entry.provider
        owners.set(entry.worktreeId, providerId)
        if (inventory.has(entry.worktreeId)) {
          inventory.set(entry.worktreeId, { ...entry, provider: undefined, availability: "unavailable" })
          errors.push(`Ambiguous worktree identity: ${entry.name || entry.root}`)
          continue
        }
        const supported = descriptor?.capabilities?.comparisonModes ?? descriptor?.modes
        if (descriptor?.id !== providerId || !Array.isArray(supported) || !supported.length || (descriptor.versions && !descriptor.versions.includes(1))) {
          inventory.set(entry.worktreeId, { ...entry, provider: undefined, availability: entry.availability === "missing" ? "missing" : "unavailable" })
          if (!entry.availability || entry.availability === "available") errors.push(`${providerId}: ${entry.name || entry.root}: missing or unsupported provider descriptor`)
          continue
        }
        const provider = { ...descriptor, modes: supported }
        inventory.set(entry.worktreeId, { ...entry, provider })
      }
      trees = [...inventory.values()]
      for (const t of trees) if (t.provider && (!t.availability || t.availability === "available")) descriptors.set(t.provider.id, t.provider)
      providers = [...descriptors.values()]
      if (!root && !tree && providers.length) {
        mode = providers.some(p => p.modes.includes(preferred)) ? preferred
          : modes.find(([m]) => providers.some(p => p.modes.includes(m)))?.[0] || "all"
      }
    }
    async function restore(match: Worktree, current: () => boolean) {
      if (!current()) return
      tree = match
      const root = match.worktreeId
      const active = tree.provider!
      if (!active.modes.includes(mode) || (anchor && (anchor.providerId !== active.id || anchor.repositoryId !== tree.repositoryId))) {
        throw new Error("Original comparison unavailable")
      }
      controls.sessions.observe(root)
      const snapshot = await client.call("resolve", { mode, repositoryId: tree.repositoryId, worktreeId: root })
      if (!current()) return
      const changes = await client.call("files", { comparisonId: snapshot.comparisonId })
      if (!current()) return
      comparison = snapshot
      files = changes.files
      file = files.find(f => anchor ? matchesFile(anchor, f) : f.path === path)
      if (!file) {
        if (!discardedPath || path !== discardedPath) error = "The file is no longer in this comparison."
        return
      }
      await inspect(current)
    }
  }

  function expansionStep(hunk: ContextHunk, side: "above" | "below") {
    const current = Math.max(settings[hunk[`${side}Key`]]?.[side] ?? 3, hunk[`${side}Count`])
    return Math.min(30, contextLimit - current)
  }

  function expand(hunk: ContextHunk, side: "above" | "below") {
    if (loading || !view.hunks.includes(hunk)) return
    const key = hunk[`${side}Key`]
    const step = expansionStep(hunk, side)
    if (step <= 0) return
    const count = nextExpansion(view, settings, key, side, step)
    expanding = `${key}:${side}`
    job(async current => {
      let patch = expanded
      if (width <= count) {
        const result = await client.call("diff", { comparisonId: comparison!.comparisonId, path: file!.path, context: count + 1 })
        if (!current()) return
        if (result.truncated || result.binary) throw new Error("More context is unavailable for this file.")
        patch = result.patch
      }
      project(patch, { ...settings, [key]: { ...settings[key], [side]: count } })
      width = Math.max(width, count + 1)
      prefs.Set({ ...prefs.Get(), context: Math.max(prefs.Get().context || 3, count) })
    }, false)
  }

  let selectionRevision = 0
  function capture(segments: Position[], pointer: boolean) {
    const revision = ++selectionRevision
    if (!target || loading) return
    try {
      const anchor = selectionAnchor(target, rows, segments)
      if (!anchor) { if (segments.length) throw new Error("Select a continuous range of visible diff text."); return }
      if (!draft || error || draftKey(draft) !== draftKey(anchor) || draft.excerpt !== anchor.excerpt) {
        controls.close()
        draft = JSON.parse(JSON.stringify(anchor)) as Anchor
        error = ""
        redraw()
      }
      const active = draft
      if (pointer) task.defer(() => {
        if (revision === selectionRevision && draft === active && !loading && !entries && !controls.pending?.(draftKey(active)))
          controls.focus(draftKey(active), active)
      })
      return
    } catch (reason) { error = String(reason) }
    redraw()
  }

  function archiveLabel(anchor: Anchor) {
    const root = trees.find(t => t.worktreeId === anchor.worktreeId && t.repositoryId === anchor.repositoryId)
    const location = root?.name || root?.root || `${anchor.repositoryId} · ${anchor.worktreeId.slice(-8)}`
    const modeName = modes.find(m => m[0] === anchor.mode)?.[1] || anchor.mode
    return `${anchor.path} · ${anchorLabel(anchor)} · ${modeName} · ${location} (${anchor.providerId})`
  }

  function archive(anchor: Anchor) {
    return ui.col({ gap: 4, pad: 8, maxH: 180, scrollY: true }, [note(`Detached · ${archiveLabel(anchor)}`),
      ui.text(originalText(anchor), { mono: true, selectable: true, size: 12 })])
  }

  function editor(anchor: Anchor, archived: boolean) {
    const label = `${anchor.path} · ${anchorLabel(anchor)}`
    const key = draftKey(anchor)
    function dismiss() {
      if (draft !== anchor || controls.pending?.(key)) return
      draft = undefined
      redraw()
    }
    return ui.col({ key: draftKey(anchor), fill: "surface-1", pad: 10, gap: 6, maxW: 760, minW: 0, maxH: 260, scrollY: true }, [
      ui.row({ gap: 6, align: "center" }, [
        ui.text(archived ? `Archived context · ${anchor.worktreeId} · ${anchor.mode} · ${label} · ${anchor.snapshotId}` : label,
          { grow: 1, size: 12, color: "text-strong", maxLines: 1, help: label }),
        ui.iconButton({ key: "focus-draft", icon: "comment", size: "small", label: "Focus draft", help: "Focus draft",
          disabled: controls.pending?.(key), onPress: () => { if (draft === anchor) controls.focus(key, anchor) } }),
        button("Hide draft", dismiss, controls.pending?.(key)),
      ]),
      ...(archived ? [note(archiveLabel(anchor)), ui.text(originalText(anchor), { mono: true, selectable: true })] : []),
      controls.composer(key, anchor, dismiss),
    ])
  }

  function diff(id: string, issues: IssueSummary[], height: number, active?: IssueSummary) {
    const inline = new Map<number, UiNode[]>()
    const detached: UiNode[] = []
    const highlights: (Position & { kind: "draft" | "selected" | "open" | "resolved"; group: string })[] = []
    let revealRow: number | undefined, detachedSelection = false
    function insert(anchor: Anchor, kind: typeof highlights[number]["kind"], content: UiNode, issue?: IssueSummary) {
      const found = locateAnchor(anchor, target!, rows)
      if (found.stale) {
        if (kind === "selected") detachedSelection = true
        detached.push(archive(anchor))
        if (issue && anchor.mode !== mode) detached.push(button("Open original comparison", () => controls.open(issue)))
        detached.push(content)
        return
      }
      const group = issue?.id || id || draftKey(anchor)
      highlights.push(...found.positions.map(point => ({ ...point, kind, group })))
      const end = found.positions.at(-1)!.row
      if (kind === "selected") revealRow = end
      inline.set(end, [...(inline.get(end) || []), content])
    }
    if (draft && !id && !locateAnchor(draft, target!, rows).stale) insert(draft, "draft", editor(draft, false))
    // Reveal targets a row, not a child. Place the selected discussion first
    // even if other inline or detached cards share that row.
    const selected = active?.anchor ?? requested
    if (id && selected) insert(selected, "selected", discussion(id, height), active)
    if (comments) for (const issue of issues) {
      if (issue.id !== id) insert(issue.anchor!, issue.status, controls.card(issue), issue)
    }
    const above = new Map(view.hunks.map(h => [h.header, h]))
    const below = new Map(view.hunks.map(h => [h.last, h]))
    const children: UiNode[] = []
    const expandable = !truncated && tree?.provider?.capabilities?.contextExpansion === true
    function more(h: ContextHunk, side: "above" | "below") {
      const step = expansionStep(h, side)
      if (step <= 0) return
      return ui.button({ text: `${side === "above" ? "↑" : "↓"} Expand ${side} · ${step} lines`, variant: "ghost-muted", size: "small",
        loading: expanding === `${h[`${side}Key`]}:${side}`, disabled: loading, onPress: () => expand(h, side) })
    }
    const displayed = rows.flatMap((line, row) => {
      if (!visible(line)) return []
      const head = above.get(row), tail = below.get(row)
      const up = expandable && head?.above && more(head, "above")
      const down = expandable && tail?.below && more(tail, "below")
      const before = up ? children.push(up) - 1 : undefined
      const following = inline.get(row) || []
      if (down) following.push(down)
      const after = following.length ? children.push(ui.col({ gap: 4 }, following)) - 1 : undefined
      return [{ key: line.side ? sourceKey(line) : `meta:${row}`, row, kind: line.kind, text: rowText(line),
        oldLine: line.oldLine, newLine: line.newLine, before, after }]
    })
    if (!displayed.length) return ui.col({ grow: 1, scrollY: true }, [note("No textual changes"), ...detached])
    if (detached.length) {
      const end = displayed.at(-1)!
      if (detachedSelection) revealRow = end.row
      if (end.after === undefined) end.after = children.push(ui.col({ gap: 6 }, detached)) - 1
      else children[end.after] = ui.col({ gap: 6 }, detachedSelection ? [...detached, children[end.after]] : [children[end.after], ...detached])
    }
    const snapshot = rows
    return ui.selectableDiff({ key: `diff:${tree!.worktreeId}:${mode}:${file!.path}`, grow: 1, path: file!.path,
      ...(revealRow !== undefined && { revealRow, revealKey: `${id}:${navigation}` }),
      rows: displayed, highlights, onSelect: event => {
        if (snapshot !== rows || !event.segments || event.selectionSource === "programmatic") return
        capture(event.segments, event.selectionSource === "pointer")
      } }, children)
  }

  function discussion(id: string, height: number) {
    return ui.col({ key: `discussion:${id}`, maxW: 760, h: Math.max(280, Math.min(480, height * 0.55)), pad: 6, fill: "surface-1" }, [controls.thread(id)])
  }

  function render(id: string, paneWidth: number, height: number) {
    const narrow = paneWidth <= 420
    const px = paneWidth <= 600 ? 12 : 16
    const all = client.feed.issues
    const issues = all.filter(({ anchor }) => anchor && tree && anchor.worktreeId === tree.worktreeId && anchor.repositoryId === tree.repositoryId &&
      anchor.providerId === tree.provider?.id && file && matchesFile(anchor, file))
    const currentMode = modes.find(m => m[0] === mode)
    const supported = (value: Mode) => providers.some(p => p.modes.includes(value))
    const extra = modes.slice(3).filter(([value]) => supported(value))
    function changeMode(value: Mode) {
      mode = value
      prefs.Set({ ...prefs.Get(), mode })
      refresh()
    }
    const provider = tree?.provider || (providers.length === 1 ? providers[0] : undefined)
    const badges = provider ? [provider] : providers
    const nodes = [ui.col({ px, py: 12, gap: 10 }, [
      ui.row({ gap: 8, align: "center" }, [
        ui.icon("review", { size: 16, color: "icon-weak" }), ui.text("Changes", { size: 13, weight: "medium", color: "text-strong" }),
        ...(!narrow && badges.length ? [ui.col({ px: 4, radius: 3, fill: "surface-2", shrink: true, minW: 0 }, [
          ui.text(badges.map(p => !p.name || p.name === p.id ? p.id : `${p.name} (${p.id})`).join(" · "), { size: 10, color: "text-weak", maxLines: 1,
            help: badges.map(p => `${p.id} · ${p.modes.join(", ")}\n${Object.entries(p.capabilities || {}).filter(([, value]) => value === true).map(([name]) => name).join(", ")}`).join("\n") }),
        ])] : []),
        ui.spacer({ grow: 1 }),
        ui.button({ text: `Entries ${all.length}`, variant: entries ? "neutral" : "ghost-muted", size: "small", onPress: () => {
          entries = !entries; controls.close(); redraw()
        } }),
        ui.iconButton({ icon: "outline-rotate-clockwise", label: "Refresh", help: "Refresh worktrees and changes", size: "small",
          disabled: loading, onPress: () => { client.refresh(); refresh() } }),
      ]),
      note("All worktrees and their changed files. Select a file to review."),
    ]), ui.divider({}), ui.row({ px, py: 8, align: "center", gap: 4, label: "Diff base" }, [
      ...modes.slice(0, 3).map(([value, text]) => ui.button({ text, size: "small", pressed: mode === value, variant: mode === value ? "neutral" : "ghost-muted",
        disabled: !supported(value), onPress: () => changeMode(value) })),
      ...(extra.length ? [ui.button({ key: "review-modes", text: extra.find(([value]) => value === mode)?.[1] || "…",
        size: "small", help: "More comparison modes", onPress: () => task.spawn(async () => {
          const value = await ctx.GetService("Menu").OpenAsync({ anchorKey: "review-modes", label: "More comparison modes",
            items: extra.map(([id, title, detail]) => ({ id, title, detail })) })
          const choice = extra.find(([id]) => id === value)
          if (choice && supported(choice[0])) changeMode(choice[0])
        }) })] : []),
      ui.spacer({ grow: 1 }), ...(narrow ? [] : [note(`${trees.length} worktrees`)]),
    ]), ui.divider({})]
    if (discardResult) nodes.push(ui.row({ px, py: 6, align: "center" }, [
      ui.text(discardResult.message, { size: 12, grow: 1, wrap: true, selectable: true, color: discardResult.success ? "status-success" : "status-warning" }),
      button("Dismiss", () => { discardResult = undefined; redraw() }),
    ]))
    if (discovering.size) nodes.push(note(`Loading worktrees: ${[...discovering].join(", ")}…`))
    if (error || discoveryErrors.length) nodes.push(ui.col({ mx: px, my: 6, pad: 8, radius: 6, fill: "status-warning-bg", maxH: 80, scrollY: true }, [
      ui.text([...new Set([...discoveryErrors, error].filter(Boolean))].join("\n"), { size: 12, color: "status-warning", wrap: true, selectable: true }),
      ...[...retries].map(([id, retry]) => button(`Retry ${id}`, retry)),
    ]))
    const saved = Object.values(controls.drafts.Get()).filter(d => d.anchor && (!draft || draftKey(d.anchor) !== draftKey(draft)))
    if (saved.length) nodes.push(ui.select({ mx: px, my: 4, placeholder: "Resume inline draft…", options: saved.map(d => ({ value: draftKey(d.anchor!), label: archiveLabel(d.anchor!) })),
      onChange: e => {
        const anchor = saved.find(d => draftKey(d.anchor!) === e.value)?.anchor
        if (anchor) { navigate(); controls.close(); controls.sessions.observe(anchor.worktreeId); refresh(anchor, anchor) }
      } }))
    const main: UiNode[] = []
    if (entries) {
      if (id) main.push(controls.thread(id))
      else main.push(ui.col({ grow: 1, pad: 10, gap: 6, scrollY: true }, all.length ? all.map(controls.card) : [note("No entries yet")]))
    } else {
      if (file) {
        const language = languageFor(file.path)
        main.push(ui.row({ fill: "surface-1", gap: 8, px: 12, py: 10, align: "center" }, [
          ui.text(file.path, { grow: 1, minW: 0, maxLines: 1, help: file.path, size: 12 }),
          ...(issues.length ? [button(`${comments ? "Hide" : "Show"} comments ${issues.length}`, () => { comments = !comments; redraw() })] : []),
          ...(language !== "text" && paneWidth > 600 ? [note(language)] : []),
          ...(target ? [ui.text(`+${rows.filter(r => r.kind === "add").length}`, { size: 12, color: "status-success" }),
            ui.text(`−${rows.filter(r => r.kind === "delete").length}`, { size: 12, color: "status-danger" })] : []),
        ]))
      }
      if (loading && !expanding) main.push(ui.col({ pad: 20, align: "center" }, [note("Loading changes…")]))
      else if (target) {
        if (truncated) main.push(note("Truncated patch · Some lines and discussions may be missing."))
        const active = id ? issues.find(issue => issue.id === id) : undefined
        const anchor = id && (active?.anchor ?? requested)
        // The native diff scrolls the source row and its reply form together.
        // Keep a compact copy of the original selection in the fixed heading.
        if (anchor) {
          const label = `${active?.number ? `#${active.number} · ` : ""}${anchorLabel(anchor)}`
          main.push(ui.row({ key: `reply-context:${id}`, px: 12, py: 4, gap: 6, align: "center", fill: "bg-weak" }, [
            ui.text(label, { size: 11, color: "text-weak", maxLines: 1, help: archiveLabel(anchor) }),
            ui.text(anchor.excerpt.split("\n").map(line => line.trim()).join(" ↵ ") || anchor.excerpt, { mono: true, size: 12, grow: 1, minW: 0,
              maxLines: 1, help: originalText(anchor) }),
          ]))
        }
        main.push(diff(id, issues, height, active))
      } else if (file?.binary) {
        main.push(note("Binary file"))
        if (comments && !id) main.push(ui.col({ grow: 1, scrollY: true }, issues.flatMap(issue => [archive(issue.anchor!),
          button("Open original comparison", () => controls.open(issue)), controls.card(issue)])))
      } else if (!error && !draft && !id) main.push(ui.col({ grow: 1, px: 20, gap: 10, align: "center", justify: "center" }, [
        ui.icon("review", { size: 24, color: "icon-weak" }), ui.text("Select a file to review", { size: 13, weight: "medium", color: "text-strong" }),
        ui.text(`Expand a worktree to see its changed files.\n${currentMode?.[3] || ""}`, { maxW: 320, size: 12, wrap: true, textAlign: "center", color: "text-weak" }),
      ]))
      if (!loading && !target && id) {
        if (requested) main.push(archive(requested))
        main.push(controls.thread(id))
      }
      if (!id && draft && !loading && (!target || locateAnchor(draft, target, rows).stale)) main.push(editor(draft, true))
    }
    const compact = !narrow && paneWidth <= 600
    const sidebar = ui.col({ key: "review-tree", ...(narrow ? { h: 120 } : { w: compact ? 150 : Math.round(paneWidth * 0.34) }),
      px: compact ? 3 : 8, py: 10, fill: "bg-weak", label: "Worktrees" }, [browser.render({ trees, mode, tree, file, files, comparison, compact })])
    const inspector = ui.col({ key: "review-inspector", grow: 1, minW: 0, minH: 0, label: "Diff inspector" }, main)
    const panes = [sidebar, ui.divider({ vertical: !narrow }), inspector]
    nodes.push(narrow ? ui.col({ grow: 1, minH: 0 }, panes) : ui.row({ grow: 1, minH: 0 }, panes),
      ui.divider({}), ui.row({ px: 12, py: 6, justify: "between" }, [
        ui.text(currentMode?.[2] || mode, { size: 10, color: "text-weak" }),
        ...(narrow ? [] : [ui.text("Select text to comment", { size: 10, color: "text-weak" })]),
      ]))
    return ui.col({ grow: 1, minH: 0 }, nodes)
  }

  return {
    start(_path?: string) {
      if (!client.feed.ready || started) return
      started = true
      task.defer(() => { if (!generation) refresh(requested, draft) })
    },
    reveal(anchor: Anchor) {
      navigate()
      entries = false
      draft = undefined
      requested = anchor
      if (target && !locateAnchor(anchor, target, rows).stale) {
        generation++
        loading = false
        expanding = ""
        comments = true
        redraw()
      } else if (started) refresh(anchor)
    },
    finish(anchor: Anchor) { if (anchor === draft) draft = undefined; requested = anchor; comments = true },
    render,
  }
}
