import type { ChangedFile, Comparison, Mode, ProviderInfo, Worktree } from "../shared/provider.ts"
import type { ActionTarget, DiscardPlan } from "../shared/actions.ts"
import type { Output, ReviewProgress, ReviewRow } from "../shared/rpc.ts"
import type { DraftFile } from "./attachments.ts"
import type { Anchor, IssueSummary, SessionRef, Status } from "../shared/types.ts"
import type { sessionsFor } from "./sessions.ts"
import { comparisonStale } from "../shared/comparison.ts"
import type { connect } from "./client.ts"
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
const immediate = { enter: "none", exit: "none", layout: false } as const

function progressText({ stage, done, total }: ReviewProgress) {
  if (stage === "discovering") return "Discovering worktrees"
  if (!(done >= 0 && done < total)) return ""
  return `${stage === "indexing" ? "Indexing worktrees" : "Loading changes"} · ${Math.floor(100 * done / total)}%`
}

function diffProgress(progress: ReviewProgress) {
  if (progress.stage === "finalizing") return "Finalizing diffs"
  if (progress.stage !== "indexing") return progressText(progress)
  const { done, total } = progress
  if (!total) return "Counting diffs"
  if (done >= total) return "Finalizing diffs"
  const number = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  return `Indexing diffs · ${number(done)}/${number(total)} ${total === 1 ? "file" : "files"} · ${Math.floor(100 * done / total)}%`
}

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
  // The first render precedes feed readiness and the deferred providers call.
  let enumerating = true
  const discovering = new Set<string>()
  let discoveryTotal = 0, activity = ""
  let inspection = -1, completedReads = 0
  const retries = new Map<string, () => void>()
  let files: ChangedFile[] = [], file: ChangedFile | undefined, comparison: Comparison | undefined
  let target: Target | undefined, requested: Anchor | undefined, draft: Anchor | undefined
  let navigation = 0
  let base = "", expanded = "", width = 0, settings: Expansions = {}
  let view = contextView("", ""), rows: DiffRow[] = []
  let truncated = false, comments = false, expanding = ""
  let mode: Mode = prefs.Get().mode || "all"
  const createBrowser = () => reviewTree(ctx, client, redraw, { select, openIssue: controls.open, onAction })
  let browser = createBrowser()
  const tracked = new Map<string, ReviewRow>()
  let resetSeen: Set<string> | undefined
  let staleView = ""
  let reading: string | undefined
  const recovering = new Set<string>()
  let legacyRetry: TaskHandle | undefined, legacyFailures = 0
  let intent: { key: string; side: "above" | "below"; count: number } | undefined
  const mismatch = () => Object.assign(new Error("Comparison changed during projection"), { code: "COMPARISON_STALE" })
  const delay = (attempt: number) => Math.min(8, 0.2 * 2 ** Math.min(6, attempt))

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
          ui.button({ text: busy ? "Discarding…" : "Discard changes", variant: "danger", disabled: busy, onPress: confirmDiscard }),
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
        if (client.feed.tracking) client.track(mode, true)
        else if (tree?.worktreeId === action.worktreeId) {
          refresh(requested, draft, action.worktreeId, file?.path, discardResult?.success ? action.path : undefined)
        } else {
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
      if (client.feed.tracking) {
        const row = tracked.get(root.worktreeId)
        const next = row?.files?.find(f => f.path === path)
        if (row?.comparison && row.files && next) select(row.tree, row.comparison, row.files, next)
        return
      }
      controls.close()
      refresh(undefined, undefined, root.worktreeId, path)
    }
  }

  function beginInspection() {
    completedReads = 0
    inspection = ++generation
    return inspection
  }

  // Context and recovery reads are conditional. Count only completed reads
  // and the one known next request, never speculative work.
  function nextRead() {
    completedReads++
    if (!activity && !discovering.size) redraw()
  }

  function recoverTracked(root: Worktree, snapshot: Comparison) {
    const worktreeId = root.worktreeId
    if (recovering.has(worktreeId) || tracked.get(worktreeId)?.comparison?.comparisonId !== snapshot.comparisonId) return
    recovering.add(worktreeId)
    client.track(mode, false, { worktreeId, comparisonId: snapshot.comparisonId })
  }

  function job(work: (current: () => boolean) => Promise<void>) {
    reading = undefined
    const token = beginInspection()
    const current = () => token === generation
    loading = true
    error = ""
    redraw()
    let failures = 0
    async function run(): Promise<void> {
      if (!current()) return
      try {
        if (failures && tree && file) {
          const { repositoryId, worktreeId } = tree
          const snapshot = await client.call("resolve", { mode, repositoryId, worktreeId })
          if (!current()) return
          const listing = await client.call("files", { comparisonId: snapshot.comparisonId })
          if (!current()) return
          files = listing.files
          comparison = snapshot
          const next = files.find(f => f.path === file!.path)
          if (!next) throw new Error("The file is no longer in this comparison.")
          await inspect(current, tree, snapshot, next)
        } else await work(current)
      } catch (reason) {
        if (!current()) return
        if (comparisonStale(reason)) {
          if (client.feed.tracking && tree && comparison) recoverTracked(tree, comparison)
          else {
            if (!failures++) return run()
            task.delay(delay(failures - 2), run)
            return
          }
        } else { intent = undefined; error = String(reason) }
      }
      if (current()) { inspection = -1; loading = false; expanding = ""; redraw() }
    }
    task.defer(run)
  }

  function project(patch: string, next: Expansions) {
    const projected = contextView(base, patch, next)
    if (projected.stale && !truncated) throw mismatch()
    view = projected
    expanded = patch
    settings = next
    rows = lines(view.diff)
  }

  async function inspect(current: () => boolean, root = tree, snapshot = comparison, change = file) {
    if (!change || !snapshot || !root) return
    const provider = root.provider!
    const query = { comparisonId: snapshot.comparisonId, path: change.path }
    const previous = target
    const commit = () => {
      tree = root
      comparison = snapshot
      file = change
      staleView = ""
    }
    if (change.binary) {
      if (previous && (draft || requested)) { staleView = "File became binary."; return }
      commit()
      intent = undefined
      target = undefined
      return
    }
    const initial = await client.call("diff", { ...query, context: 3 })
    if (!current()) return
    if (initial.binary) return inspect(current, root, snapshot, { ...change, binary: true })
    const context = provider.capabilities?.contextExpansion === true && !initial.truncated ? 4 : 3
    if (context !== 3) nextRead()
    const probe = context === 3 ? initial : await client.call("diff", { ...query, context })
    if (!current()) return
    const nextTarget = { ...snapshot, providerId: provider.id, repositoryId: root.repositoryId, worktreeId: root.worktreeId,
      path: change.path, oldPath: change.oldPath, status: change.status }
    const limited = !!(initial.truncated || probe.truncated)
    let nextWidth = previous && !limited && context === 4 ? Math.max(width, context) : context
    if (nextWidth > context) nextRead()
    const wide = nextWidth > context ? await client.call("diff", { ...query, context: nextWidth }) : probe
    if (!current()) return
    if (wide.binary || (wide.truncated && !limited)) throw new Error("More context is unavailable for this file.")
    let patch = limited ? initial.patch : wide.patch
    // A worktree snapshot may change solely because a sibling file changed.
    // Keep native selection, expanded rows and original draft identity intact.
    const same = previous && base === initial.patch && expanded === patch && limited === truncated &&
      previous.path === change.path && previous.oldPath === change.oldPath && previous.status === change.status
    if (same && !intent) {
      commit()
      target = nextTarget
      return
    }
    if (!same && previous && (draft || requested)) { staleView = "File changed."; return }
    let nextSettings: Expansions = previous ? settings : {}
    let next = same ? view : contextView(initial.patch, patch, nextSettings)
    if (next.stale && !limited) throw mismatch()
    // Stage the entire replacement, including an interrupted expansion or
    // issue reveal. A failed wider read must not publish the narrow patch.
    const pending = intent
    const reveal = !previous && requested && context === 4 && !limited && locateAnchor(requested, nextTarget, lines(next.diff)).stale
    const count = pending?.count ?? (reveal ? Math.min(contextLimit, prefs.Get().context || 3) : 3)
    if (count > 3 && !limited && context === 4 && (!pending || next.hunks.some(h => h[`${pending.side}Key`] === pending.key))) {
      if (nextWidth <= count) nextRead()
      const wider = nextWidth <= count ? await client.call("diff", { ...query, context: count + 1 }) : wide
      if (!current()) return
      if (!wider.truncated && !wider.binary) {
        nextSettings = { ...nextSettings }
        if (pending) nextSettings[pending.key] = { ...settings[pending.key], [pending.side]: count }
        else for (const hunk of next.hunks) nextSettings[hunk.aboveKey] = { above: count, below: count }
        patch = wider.patch
        nextWidth = Math.max(nextWidth, count + 1)
        next = contextView(initial.patch, patch, nextSettings)
        if (next.stale) throw mismatch()
        if (pending) prefs.Set({ ...prefs.Get(), context: Math.max(prefs.Get().context || 3, count) })
      } else if (pending) throw new Error("More context is unavailable for this file.")
    }
    if (!same && previous && (draft || requested)) { staleView = "File changed."; return }
    intent = undefined
    commit()
    base = initial.patch
    expanded = patch
    truncated = limited
    width = nextWidth
    settings = nextSettings
    view = next
    rows = lines(view.diff)
    target = nextTarget
  }

  function select(root: Worktree, snapshot: Comparison, changes: ChangedFile[], next?: ChangedFile) {
    if (!trees.includes(root) || mode !== snapshot.mode || !root.provider?.modes.includes(mode)) return
    if (client.feed.tracking && tracked.get(root.worktreeId)?.comparison?.comparisonId !== snapshot.comparisonId) return
    controls.close()
    tree = root
    comparison = snapshot
    files = changes
    file = next
    comments = false
    intent = undefined
    draft = requested = target = undefined
    expanding = ""
    controls.sessions.observe(root.worktreeId)
    staleView = ""
    if (client.feed.tracking) { readTracked(root, snapshot, next); redraw() }
    else job(inspect)
  }

  // The client owns the cursor, lease and reconnect generation. Only fetch the
  // selected patch; all listings (including folded roots) arrive on the signal.
  function readTracked(root: Worktree, snapshot: Comparison, change?: ChangedFile) {
    if (recovering.has(root.worktreeId)) { generation++; reading = undefined; loading = !target; return }
    const token = beginInspection()
    reading = snapshot.comparisonId
    expanding = error = ""
    loading = !target
    task.defer(async () => {
      const current = () => token === generation
      if (!current()) return
      try {
        await inspect(current, root, snapshot, change)
      } catch (reason) {
        if (!current()) return
        if (comparisonStale(reason)) return recoverTracked(root, snapshot)
        intent = undefined
        if (target) staleView = String(reason)
        else error = String(reason)
      } finally {
        if (current()) { inspection = -1; reading = undefined; loading = recovering.has(root.worktreeId) && !target; redraw() }
      }
    })
  }

  function reconcileSelection() {
    const id = tree?.worktreeId ?? requested?.worktreeId
    if (!id) return
    let row = tracked.get(id)
    if (!row && !tree && requested) {
      const legacy = requested
      row = [...tracked.values()].find(({ tree }) => tree.nativeWorktreeId === id &&
        tree.repositoryId === legacy.repositoryId && tree.provider?.id === legacy.providerId)
      if (row) requested = { ...legacy, worktreeId: row.tree.worktreeId }
    }
    const root = row?.tree
    const unavailable = !root?.provider || (root.availability && root.availability !== "available") ||
      root.repositoryId !== (tree?.repositoryId ?? requested?.repositoryId) ||
      root.provider.id !== (tree?.provider?.id ?? requested?.providerId)
    // Missing rows are retained across partial resets. An already selected
    // root absent from the map was explicitly removed, even mid-page.
    if (!row && !tree && enumerating) return
    const snapshot = row?.comparison
    const source = file ?? requested
    const next = source && (row?.files?.find(f => f.path === source.path) ?? row?.files?.find(f => matchesFile(source, f)))
    if (row && !unavailable && !row.error && (recovering.has(id) || !snapshot || !row.files) && root?.provider?.modes.includes(mode)) {
      if (reading || expanding) {
        generation++
        reading = undefined
        expanding = ""
        loading = !target
      }
      return
    }
    if (!row || !root || unavailable || !snapshot || !next || !row.files) {
      generation++
      reading = undefined
      expanding = ""
      loading = false
      const message = row?.error || (unavailable ? "Original worktree unavailable" : "The file is no longer in this comparison.")
      if (target) staleView = message
      else error = message
      return
    }
    if (reading === snapshot.comparisonId) return
    if (target && comparison?.comparisonId === snapshot.comparisonId && !staleView) return
    if (!tree) controls.sessions.observe(root.worktreeId)
    if (!target) {
      tree = root
      file = next
      comparison = snapshot
      files = row.files
    }
    readTracked(root, snapshot, next)
  }

  // Legacy servers flattened stale errors and lack a scoped invalidation
  // request. Coalesce them into one delayed refresh for the active view.
  function retryLegacy() {
    if (legacyRetry) return
    legacyRetry = task.delay(delay(legacyFailures++), () => {
      legacyRetry = undefined
      client.track(mode, true)
    })
  }

  function receive(nextMode: Mode, page: Output<"track">) {
    if (!started || !client.feed.tracking || mode !== nextMode) return
    const activeId = tree?.worktreeId ?? requested?.worktreeId
    const previous = activeId && tracked.get(activeId)
    // A reset may span several pages or an incomplete mount scan. Do not
    // evict an existing root until the replacement inventory is authoritative.
    if (page.reset) resetSeen = new Set()
    let changed = false
    for (let row of page.rows) {
      const id = row.tree.worktreeId
      if (row.comparison && row.comparison.mode !== mode) continue
      if (row.removed) { recovering.delete(id); changed = tracked.delete(id) || changed; continue }
      resetSeen?.add(id)
      const old = tracked.get(id)
      if (row.error && comparisonStale(row.error)) {
        row = { tree: row.tree }
        recovering.add(id)
        retryLegacy()
      }
      if (!row.comparison && !row.error && old?.comparison && old.tree.root === row.tree.root &&
          old.tree.provider?.id === row.tree.provider?.id && old.tree.repositoryId === row.tree.repositoryId &&
          (!row.tree.availability || row.tree.availability === "available")) {
        recovering.add(id)
        if (id === activeId) reconcileSelection()
        continue
      }
      if (row.comparison && old?.comparison?.comparisonId === row.comparison.comparisonId && recovering.has(id) && !row.error) continue
      if (row.comparison || row.error || row.tree.availability === "unavailable" || row.tree.availability === "missing") recovering.delete(id)
      if (old && old.comparison?.comparisonId === row.comparison?.comparisonId && old.error === row.error &&
          JSON.stringify(old.tree) === JSON.stringify(row.tree)) continue
      tracked.set(id, row)
      changed = true
    }
    const pending = !page.complete || page.more
    const before = activity
    activity = page.progress ? diffProgress(page.progress) : ""
    if (resetSeen && !pending) {
      for (const id of tracked.keys()) if (!resetSeen.has(id)) { tracked.delete(id); recovering.delete(id); changed = true }
      resetSeen = undefined
    }
    const failures = page.errors.filter(e => !comparisonStale(e))
    if (failures.length !== page.errors.length) retryLegacy()
    else if (!recovering.size && !pending) {
      if (legacyRetry) task.cancel(legacyRetry)
      legacyRetry = undefined
      legacyFailures = 0
    }
    const errors = failures.map(e => `${e.providerId}: ${e.message}`)
    const retry = page.reset && !!(staleView || error)
    if (!changed && !retry && pending === enumerating && JSON.stringify(errors) === JSON.stringify(discoveryErrors)) {
      if (before !== activity) redraw()
      return
    }
    enumerating = pending
    discoveryErrors = errors
    retries.clear()
    for (const e of failures) if (e.retryable) retries.set(e.providerId, () => client.track(mode, true))
    trees = Array.from(tracked.values(), row => row.tree)
    providers = trees.flatMap(t => t.provider && (!t.availability || t.availability === "available") ? [t.provider] : [])
    if (activeId && (retry || !previous || previous !== tracked.get(activeId))) reconcileSelection()
    redraw()
  }
  client.reviewChanged?.Connect(receive)
  client.reviewSync?.Connect((next, active) => {
    if (mode !== next) return
    activity = active ? "Discovering worktrees" : ""
    redraw()
  })

  function watch(next: Mode) {
    intent = undefined
    if (mode !== next) {
      recovering.clear()
      if (legacyRetry) task.cancel(legacyRetry)
      legacyRetry = undefined
      legacyFailures = 0
      // Keep the hierarchy while the new mode warms, never its old handles.
      for (const [id, row] of tracked) tracked.set(id, { tree: row.tree })
      resetSeen = undefined
      activity = ""
      enumerating = true
      mode = next
    }
    reading = undefined
    staleView = ""
    client.track(mode)
  }

  function refresh(anchor?: Anchor, resume?: Anchor, root = anchor?.worktreeId, path = anchor?.path, discardedPath?: string) {
    if (!anchor) controls.close()
    intent = undefined
    requested = anchor
    draft = resume
    if (anchor) mode = anchor.mode
    expanding = ""
    comments = !!anchor && !resume
    file = tree = target = comparison = undefined
    files = []
    trees = []
    providers = []
    discoveryErrors = []
    enumerating = true
    browser.invalidate()
    // Selecting a file retires inspector requests, never sibling inventories.
    const epoch = ++discovery
    const preferred = mode
    const inspector = ++generation
    discovering.clear()
    discoveryTotal = 0
    retries.clear()
    loading = !!root
    error = ""
    redraw()
    const inventory = new Map<string, Worktree>()
    const owners = new Map<string, string>()
    const failures = new Map<string, string[]>()
    function load(providerId: string) {
      if (epoch !== discovery || discovering.has(providerId)) return
      if (!discovering.size) discoveryTotal = 0
      discoveryTotal++
      discovering.add(providerId)
      retries.delete(providerId)
      redraw()
      let failuresInRow = 0
      async function list() {
        if (epoch !== discovery) return
        const result = await client.call("worktrees", { providerId }).catch(reason => ({
          worktrees: [], errors: [{ message: String(reason), stale: comparisonStale(reason) }],
        }))
        if (epoch !== discovery) return
        if (result.errors?.some(e => comparisonStale(e) || ("stale" in e && e.stale))) {
          task.delay(delay(failuresInRow++), list)
          return
        }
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
          } else job(current => restore(match, current))
        }
      }
      task.defer(list)
    }
    let attempts = 0
    async function enumerate() {
      if (epoch !== discovery) return
      try {
        const { providerIds } = await client.call("providers", {})
        if (epoch !== discovery) return
        enumerating = false
        for (const id of providerIds) load(id)
        if (providerIds.length) return
        if (root) error = "Original worktree unavailable"
      } catch (reason) {
        if (epoch !== discovery) return
        if (comparisonStale(reason)) { task.delay(delay(attempts++), enumerate); return }
        enumerating = false
        discoveryErrors = [String(reason)]
      }
      loading = false
      redraw()
    }
    task.defer(enumerate)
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
      if (!root && !tree && inspector === generation && providers.length) {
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
      nextRead()
      const changes = await client.call("files", { comparisonId: snapshot.comparisonId })
      if (!current()) return
      comparison = snapshot
      files = changes.files
      file = files.find(f => anchor ? matchesFile(anchor, f) : f.path === path)
      if (!file) {
        if (!discardedPath || path !== discardedPath) error = "The file is no longer in this comparison."
        return
      }
      nextRead()
      await inspect(current)
    }
  }

  function expansionStep(hunk: ContextHunk, side: "above" | "below") {
    const current = Math.max(settings[hunk[`${side}Key`]]?.[side] ?? 3, hunk[`${side}Count`])
    return Math.min(30, contextLimit - current)
  }

  function expand(hunk: ContextHunk, side: "above" | "below") {
    if (loading || reading || staleView || intent || !view.hunks.includes(hunk)) return
    const key = hunk[`${side}Key`]
    const step = expansionStep(hunk, side)
    if (step <= 0) return
    const count = nextExpansion(view, settings, key, side, step)
    expanding = `${key}:${side}`
    intent = { key, side, count }
    job(applyExpansion)
  }

  async function applyExpansion(current: () => boolean) {
    if (!intent || !target || !comparison || !file) return
    const { key, side, count } = intent
    if (!view.hunks.some(h => h[`${side}Key`] === key)) { intent = undefined; return }
    let patch = expanded
    if (width <= count) {
      const result = await client.call("diff", { comparisonId: comparison.comparisonId, path: file.path, context: count + 1 })
      if (!current()) return
      if (result.truncated || result.binary) throw new Error("More context is unavailable for this file.")
      patch = result.patch
    }
    project(patch, { ...settings, [key]: { ...settings[key], [side]: count } })
    width = Math.max(width, count + 1)
    prefs.Set({ ...prefs.Get(), context: Math.max(prefs.Get().context || 3, count) })
    intent = undefined
  }

  let selectionRevision = 0
  let activeStart = false
  function capture(segments: Position[], pointer: boolean, activeRow?: number) {
    const revision = ++selectionRevision
    if (!target || loading) return
    try {
      const anchor = selectionAnchor(target, rows, segments)
      if (!anchor) { if (segments.length) throw new Error("Select a continuous range of visible diff text."); return }
      const backwards = segments.length > 1 && activeRow === segments[0].row
      if (!draft || error || draftKey(draft) !== draftKey(anchor) || draft.excerpt !== anchor.excerpt) {
        controls.close()
        requested = undefined
        draft = JSON.parse(JSON.stringify(anchor)) as Anchor
        activeStart = backwards
        error = ""
        redraw()
      } else if (activeStart !== backwards) {
        activeStart = backwards
        redraw()
      }
      const active = draft
      if (pointer) task.defer(() => {
        if (revision === selectionRevision && draft === active && !loading && !controls.pending?.(draftKey(active)))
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

  function editor(anchor: Anchor, archived: boolean, compact: boolean) {
    const label = `${anchor.path} · ${anchorLabel(anchor)}`
    const key = draftKey(anchor)
    function dismiss() {
      if (draft !== anchor || controls.pending?.(key)) return
      draft = undefined
      if (client.feed.tracking && staleView) reconcileSelection()
      redraw()
    }
    // The native composer owns its surface and input sizing. Only scroll the
    // whole dock when the inspector cannot fit it alongside visible code.
    return ui.col({ ...immediate, key, w: "full", minW: 0, minH: 0, shrink: true, raise: true, scrollY: true,
      px: compact ? 8 : 12, pt: 4, pb: compact ? 6 : 10, gap: 4 }, [
      ui.row({ gap: 6, align: "center", shrink: false }, [
        ui.text(archived ? `Archived context · ${anchor.worktreeId} · ${anchor.mode} · ${label} · ${anchor.snapshotId}` : label,
          { grow: 1, minW: 0, size: 12, color: "text-strong", maxLines: 1, help: label }),
        ui.iconButton({ key: "focus-draft", icon: "comment", size: "small", label: "Focus draft", help: "Focus draft",
          disabled: controls.pending?.(key), onPress: () => { if (draft === anchor) controls.focus(key, anchor) } }),
        button("Hide draft", dismiss, controls.pending?.(key)),
      ]),
      ...(archived ? [note(archiveLabel(anchor)), ui.text(originalText(anchor), { mono: true, selectable: true })] : []),
      controls.composer(key, anchor, dismiss),
    ])
  }

  function diff(id: string, issues: IssueSummary[], height: number, active?: IssueSummary, selection?: Position[]) {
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
    let keepVisibleRange: UiDiffVisibleRange | undefined
    if (draft && selection?.length) {
      const group = draftKey(draft)
      highlights.push(...selection.map(point => ({ ...point, kind: "draft" as const, group })))
      const startRow = selection[0].row, endRow = selection.at(-1)!.row
      // The host measures actual row bounds after the dock and inline cards
      // lay out. Keep the token stable so normal redraws respect user scroll.
      keepVisibleRange = { key: group, startRow, endRow, activeRow: activeStart ? startRow : endRow }
    }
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
    const expandable = !staleView && !truncated && tree?.provider?.capabilities?.contextExpansion === true
    function more(h: ContextHunk, side: "above" | "below") {
      const step = expansionStep(h, side)
      if (step <= 0) return
      const active = expanding === `${h[`${side}Key`]}:${side}`
      const label = active ? `Loading ${side}…` : `${side === "above" ? "↑" : "↓"} Expand ${side} · ${step} lines`
      const disabled = loading || !!reading || !!intent
      const href = `expand:${side}`
      const activate = () => { if (!disabled) expand(h, side) }
      // Rich links keep the draft editor focused on pointer down. The frame
      // supplies keyboard and accessibility activation for the same action.
      return ui.frame({ role: "button", label, focusable: !disabled, disabled, onPress: activate,
        h: 24, w: "full", center: true, hover: disabled ? undefined : "surface-hover", radius: 4 }, [
        ui.rich([{ text: label, ...(disabled ? {} : { href }) }], { size: 12, color: disabled ? "text-weaker" : "text-weak",
          textAlign: "center", noWrap: true, onLink: event => { if (event.href === href) activate() } }),
      ])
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
    return ui.selectableDiff({ key: `diff:${tree!.worktreeId}:${mode}:${file!.path}`, grow: 1, minH: selection ? 44 : 0, path: file!.path,
      ...(keepVisibleRange && { keepVisibleRange }),
      ...(revealRow !== undefined && { revealRow, revealKey: `${id}:${navigation}` }),
      rows: displayed, highlights, onSelect: event => {
        if (snapshot !== rows || !event.segments || event.selectionSource === "programmatic") return
        capture(event.segments, event.selectionSource === "pointer", event.activeRow)
      } }, children)
  }

  function discussion(id: string, height: number) {
    return ui.col({ ...immediate, key: `discussion:${id}`, maxW: 760, h: Math.max(280, Math.min(480, height * 0.55)), pad: 6, fill: "surface-1" }, [controls.thread(id)])
  }

  function render(id: string, paneWidth: number, height: number) {
    // The thread's Diff action clears the selection in window.ts.
    if (!id && requested && client.feed.tracking) {
      requested = undefined
      if (staleView) task.defer(() => { if (!draft && !requested && staleView) reconcileSelection() })
    }
    const narrow = paneWidth <= 420
    const px = paneWidth <= 600 ? 12 : 16
    const issues = client.feed.issues.filter(({ anchor }) => anchor && tree && anchor.worktreeId === tree.worktreeId && anchor.repositoryId === tree.repositoryId &&
      anchor.providerId === tree.provider?.id && file && matchesFile(anchor, file))
    const currentMode = modes.find(m => m[0] === mode)
    const supported = (value: Mode) => providers.some(p => p.modes.includes(value))
    const pending = enumerating || discovering.size > 0
    const waiting = pending && !trees.length
    const unavailable = !trees.length && discoveryErrors.length > 0
    function changeMode(value: Mode) {
      if (mode === value || !supported(value)) return
      // The tree reloads expanded roots by mode; keep the provider inventory in place.
      generation++
      intent = undefined
      controls.close()
      file = tree = target = comparison = draft = requested = undefined
      files = []
      expanding = error = ""
      loading = comments = false
      if (client.feed.tracking) watch(value)
      else mode = value
      prefs.Set({ ...prefs.Get(), mode })
      // Retire outstanding listings even if several mode clicks share a frame.
      browser.invalidate()
    }
    const nodes = [ui.row({ px, py: 8, align: "center", gap: 4, wrap: true, label: "Diff base" }, [
      ...modes.filter(([value], i) => pending || i < 3 || supported(value)).map(([value, text, help]) => {
        const enabled = supported(value)
        return ui.frame({ ...immediate, instantChanges: true, direction: "row", key: `mode:${value}`, role: "button", label: text, help, focusable: enabled, disabled: !enabled,
          selected: mode === value, hoverTransition: "instant", hover: enabled ? "surface-hover" : undefined,
          px: 8, h: 26, radius: 5, center: true, shrink: false, onPress: () => changeMode(value) }, [
          ui.text(text, { size: 13, maxLines: 1, color: !enabled ? "text-weaker" : mode === value ? "text-strong" : "text-base" }),
        ])
      }),
      ui.row({ grow: 1, shrink: false, justify: "end", align: "center", gap: 4 }, [
        ...(!waiting && !unavailable ? [note(`${trees.length} worktrees`)] : []),
        ui.iconButton({ icon: "outline-rotate-clockwise", label: "Refresh", help: "Refresh worktrees and changes", size: "small",
          disabled: loading, onPress: () => {
            client.refresh()
            if (client.feed.tracking) client.track(mode, true)
            else refresh()
          } }),
      ]),
    ]), ui.divider({})]
    if (discardResult) nodes.push(ui.row({ ...immediate, px, py: 6, align: "center" }, [
      ui.text(discardResult.message, { size: 12, grow: 1, wrap: true, selectable: true, color: discardResult.success ? "status-success" : "status-warning" }),
      button("Dismiss", () => { discardResult = undefined; redraw() }),
    ]))
    if (error || discoveryErrors.length) nodes.push(ui.col({ ...immediate, mx: px, my: 6, pad: 8, radius: 6, fill: "status-warning-bg", maxH: 80, scrollY: true }, [
      ui.text([...new Set([...discoveryErrors, error].filter(Boolean))].join("\n"), { size: 12, color: "status-warning", wrap: true, selectable: true }),
      ...[...retries].map(([id, retry]) => button(`Retry ${id}`, retry)),
    ]))
    function inspectorContent() {
      const main: UiNode[] = []
      if (file) {
        const language = languageFor(file.path)
        main.push(ui.frame({ ...immediate, key: "inspector-header", direction: "row", instantChanges: true, hoverTransition: "instant",
          fill: "surface-1", gap: 8, px: 12, py: 10, align: "center" }, [
          ui.text(file.path, { grow: 1, minW: 0, maxLines: 1, help: file.path, size: 12 }),
          ...(issues.length ? [button(`${comments ? "Hide" : "Show"} comments ${issues.length}`, () => { comments = !comments; redraw() })] : []),
          ...(language !== "text" && paneWidth > 600 ? [note(language)] : []),
          ...(target ? [ui.text(`+${rows.filter(r => r.kind === "add").length}`, { size: 12, color: "status-success" }),
            ui.text(`−${rows.filter(r => r.kind === "delete").length}`, { size: 12, color: "status-danger" })] : []),
        ]))
      }
      if (loading && !target) return main
      const location = !id && draft && target ? locateAnchor(draft, target, rows) : undefined
      if (target) {
        if (staleView) main.push(note(`Stale · ${staleView} Showing the original snapshot.`))
        if (truncated) main.push(note("Truncated patch · Some lines and discussions may be missing."))
        const active = id ? issues.find(issue => issue.id === id) : undefined
        const anchor = id && (active?.anchor ?? requested)
        // The native diff scrolls the source row and its reply form together.
        // Keep a compact copy of the original selection in the fixed heading.
        if (anchor) {
          const label = `${active?.number ? `#${active.number} · ` : ""}${anchorLabel(anchor)}`
          main.push(ui.row({ ...immediate, key: `reply-context:${id}`, px: 12, py: 4, gap: 6, align: "center", fill: "bg-weak" }, [
            ui.text(label, { size: 11, color: "text-weak", maxLines: 1, help: archiveLabel(anchor) }),
            ui.text(anchor.excerpt.split("\n").map(line => line.trim()).join(" ↵ ") || anchor.excerpt, { mono: true, size: 12, grow: 1, minW: 0,
              maxLines: 1, help: originalText(anchor) }),
          ]))
        }
        main.push(diff(id, issues, height, active, location?.positions))
      } else if (file?.binary) {
        main.push(note("Binary file"))
        if (comments && !id) main.push(ui.col({ grow: 1, scrollY: true }, issues.flatMap(issue => [archive(issue.anchor!),
          button("Open original comparison", () => controls.open(issue)), controls.card(issue)])))
      } else if (!waiting && !unavailable && !error && !draft && !id) main.push(ui.col({ grow: 1, px: 20, gap: 10, align: "center", justify: "center" }, [
        ui.icon("review", { size: 24, color: "icon-weak" }), ui.text("Select a file to review", { size: 13, weight: "medium", color: "text-strong" }),
        ui.text(`Expand a worktree to see its changed files.\n${currentMode?.[3] || ""}`, { maxW: 320, size: 12, wrap: true, textAlign: "center", color: "text-weak" }),
      ]))
      if (!loading && !target && id) {
        if (requested) main.push(archive(requested))
        main.push(controls.thread(id))
      }
      if (!id && draft) {
        if (!target) main.push(ui.spacer({ grow: 1 }))
        main.push(editor(draft, !location || location.stale, paneWidth <= 600))
      }
      return main
    }
    const compact = !narrow && paneWidth <= 600
    const sidebar = ui.col({ ...immediate, key: "review-tree", ...(narrow ? { h: 120 } : { w: compact ? 150 : Math.round(paneWidth * 0.34) }),
      px: compact ? 3 : 8, py: 10, fill: "bg-weak", label: "Worktrees" }, [browser.render({ trees, mode, tree, file, files, comparison, compact,
        tracked: client.feed.tracking ? tracked : undefined,
        emptyMessage: pending ? "" : unavailable ? "Worktrees unavailable." : undefined })])
    const inspector = ui.frame({ ...immediate, key: "review-inspector", direction: "col", instantChanges: true, hoverTransition: "instant",
      grow: 1, minW: 0, minH: 0, label: "Diff inspector" }, inspectorContent())
    const panes = [sidebar, ui.divider({ vertical: !narrow }), inspector]
    function footerProgress() {
      if (!started || !client.feed.ready) return ""
      if (client.feed.tracking) return activity
      if (!client.feed.tracking && pending) return progressText({ stage: "indexing",
        done: discoveryTotal - discovering.size, total: discoveryTotal || 1 })
      if (inspection === generation) return progressText({ stage: "loading", done: completedReads, total: completedReads + 1 })
      const listings = !client.feed.tracking && browser.progress()
      return listings ? progressText({ stage: "loading", ...listings }) : ""
    }
    const progress = footerProgress()
    nodes.push(narrow ? ui.col({ key: "review-panes", grow: 1, minH: 0 }, panes) : ui.row({ key: "review-panes", grow: 1, minH: 0 }, panes),
      ui.divider({}), ui.frame({ ...immediate, key: "review-footer", direction: "row", instantChanges: true, hoverTransition: "instant",
        px: narrow ? 6 : 12, py: 6, gap: 6, align: "center", shrink: false }, [
        ui.text(currentMode?.[2] || mode, { size: 10, color: "text-weak", grow: 1, minW: 0, wrap: true }),
        ...(progress ? [ui.text(progress, { ...immediate, size: 10, color: "text-weak", tabular: true, shrink: false })] : []),
      ]))
    return ui.col({ grow: 1, minH: 0 }, nodes)
  }

  return {
    start(_path?: string) {
      if (!client.feed.ready || started) return
      started = true
      if (client.feed.tracking) { watch(requested?.mode ?? mode); return }
      task.defer(() => { if (!generation) refresh(requested, draft) })
    },
    reveal(anchor: Anchor) {
      navigate()
      intent = undefined
      draft = undefined
      requested = anchor
      if (target && !locateAnchor(anchor, target, rows).stale) {
        generation++
        reading = undefined
        loading = false
        expanding = ""
        comments = true
        if (client.feed.tracking) reconcileSelection()
        redraw()
      } else if (started && client.feed.tracking) {
        generation++
        file = tree = target = comparison = undefined
        files = []
        expanding = error = ""
        comments = loading = true
        watch(anchor.mode)
        reconcileSelection()
        redraw()
      } else if (started) refresh(anchor)
    },
    finish(anchor: Anchor) { if (anchor === draft) draft = undefined; requested = anchor; comments = true },
    render,
  }
}
