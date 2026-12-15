import { setTimeout as wait } from "node:timers/promises"
import { comparisonStale } from "../shared/comparison.ts"
import { Plugin } from "@opencode/plugin"
import { readFile } from "node:fs/promises"
import { rpcId, type Client, type Input, type Method, type Output } from "../shared/rpc.ts"
import type { Actor } from "../shared/types.ts"
import { autoOpen, autoOpenDirectory, pluginDataDir, registryOptions } from "./config.ts"
import { Workboard, agentInputs, inputs } from "./rpc.ts"
import { createStore } from "./store.ts"
import { observations } from "./observations.ts"
import { ProviderError } from "./vcs/index.ts"
import { attachReview } from "./review-service.ts"
import { recovery, WorkboardError, type Failure } from "./errors.ts"

const descriptions = {
  list: "List issues globally, including reviews. Filter by worktreeId, status or full-text query; follow next as cursor.",
  get: "Read an issue and all replies by issueId.",
  create: "Open an issue with a root message. For review include worktreeId and optionally a snapshot anchor. Use a unique requestId, repeated only on retry.",
  reply: "Append a flat reply without changing status. Use a unique requestId, repeated only on retry.",
  resolve: "Resolve an issue at its expectedVersion. Use a unique requestId, repeated only on retry.",
  reopen: "Reopen a resolved issue at its expectedVersion. Use a unique requestId, repeated only on retry.",
  changes: "Resolve a worktree comparison and list its changed files. Use comparison.comparisonId for diff.",
  worktrees: "Discover worktrees globally, optionally scoped by providerId or seeded with a repository directory.",
  diff: "Read a file patch with the requested context lines from a resolved comparison.",
}

export default Plugin.define({
  id: rpcId,
  async setup(ctx) {
    const guidance = await readFile(new URL("./guidance.md", import.meta.url), "utf8")
    const lifetime = new AbortController()
    const directory = pluginDataDir()
    const store = createStore(directory)
    const roots = async () => {
      const directories = new Set<string>([ctx.location.directory, ctx.location.project.canonical])
      let cursor: string | undefined
      do {
        const page = await ctx.session.list(cursor ? { cursor } : { limit: 100 }, { signal: lifetime.signal })
        for (const session of page.data) directories.add(session.location.directory)
        cursor = page.cursor.next ?? undefined
      } while (cursor)
      return [...directories]
    }
    const { registry, provider, cache, prefix, detach } = attachReview(directory, registryOptions, roots)
    const registrations: { dispose(): Promise<void> }[] = []
    let timer: ReturnType<typeof setInterval> | undefined
    async function cleanup() {
      lifetime.abort()
      clearInterval(timer)
      try {
        await detach()
        await Promise.all(registrations.reverse().map(registration => registration.dispose()))
      } finally {
        store.close()
      }
    }

    try {
      const observeHistory = observations(ctx, store.visits, registry, lifetime.signal, registryOptions.git)
      let reviewRevision = "0"
      let after = store.watermark()
      let noticeSeq = store.latestNotice()
      function client(actor: Actor, signal: AbortSignal): Client {
        return {
          storageInfo: async () => ({ ...store.storageInfo(), tracking: true, scopedRecovery: true, ...(autoOpen && { autoOpen }), ...(autoOpenDirectory && { autoOpenDirectory }) }),
          track: async input => cache.track({ ...input, clientId: prefix + input.clientId }),
          links: async input => store.links(input),
          observeHistory,
          uploadAttachment: async input => store.uploadAttachment(input),
          readAttachment: async input => store.readAttachment(input),
          claimDelivery: async input => store.claimDelivery(input),
          finishDelivery: async input => store.finishDelivery(input),
          reconcileDelivery: async input => store.reconcileDelivery(input),
          list: async input => store.list(input),
          get: async input => store.get(input),
          changes: async input => store.changes(input),
          create: async input => store.create(input, actor),
          reply: async input => store.reply(input, actor),
          setStatus: async input => store.setStatus(input, actor),
          describe: input => provider("provider.describe", input, signal),
          providers: async () => ({ providerIds: [...new Set([...registry.providerIds, ...store.savedProviders()])] }),
          worktrees: async input => {
            const result = await provider("worktree.list", input, signal)
            await observeHistory.recover(result.worktrees)
            return result
          },
          resolve: input => provider("comparison.resolve", input, signal),
          files: input => provider("comparison.files", input, signal),
          diff: input => provider("comparison.diff", input, signal),
          inspect: input => provider("file.inspect", input, signal),
          prepareDiscard: input => provider("file.prepareDiscard", input, signal),
          discard: input => provider("file.discard", input, signal).finally(() => cache.refresh(input.worktreeId, input.path)),
        }
      }

      async function invoke<K extends Method>(name: K, input: unknown, actor: Actor, signal: AbortSignal) {
        const combined = AbortSignal.any([signal, lifetime.signal])
        combined.throwIfAborted()
        const call: (input: Input<K>) => Promise<Output<K>> = client(actor, combined)[name]
        const result = await call(input as Input<K>)
        if (["create", "reply", "setStatus", "worktrees", "observeHistory", "claimDelivery", "finishDelivery", "reconcileDelivery"].includes(name)) void notify()
        return result
      }

      type Context = { signal: AbortSignal; error(type: Failure, message: string, data: { recovery: string; providerId?: string; code?: string; retryable?: boolean }): unknown }
      const handler = (name: Method) => async (input: unknown, context: Context) => {
        try {
          return await invoke(name, input, { kind: "user" }, context.signal)
        } catch (error) {
          if (error instanceof WorkboardError) {
            throw context.error(error.type, error.message, { recovery: recovery[error.type] })
          }
          if (error instanceof ProviderError) {
            const type = error.code === "COMPARISON_STALE" ? "comparison_stale" :
              error.code === "DISCARD_STALE" ? "discard_stale" :
              ["ACCESS_DENIED", "NOT_DISCARDABLE", "CONFIRMATION_REQUIRED"].includes(error.code) ? "discard_denied" : "provider_error"
            throw context.error(type, error.message, { recovery: recovery[type], code: error.code, retryable: error.retryable,
              ...(error.providerId && { providerId: error.providerId }) })
          }
          throw error
        }
      }
      const handlers = Object.fromEntries(Object.keys(inputs).map(name => [name, handler(name as Method)])) as
        Record<Method, ReturnType<typeof handler>>
      const rpc = await ctx.rpc.register(Workboard, handlers)
      registrations.push(rpc)

      // Other server processes and locations share the same journal. Advance
      // only after delivery; a failed emit can be retried on the next tick.
      let notifying = false
      async function notify() {
        if (notifying || lifetime.signal.aborted) return
        notifying = true
        try {
          cache.reconcile()
          while (!lifetime.signal.aborted) {
            const page = store.changes({ after })
            for (const change of page.changes) {
              if (lifetime.signal.aborted) return
              await rpc.events.emit("changed", change)
              after = change.seq
            }
            if (!page.hasMore) break
          }
          if (lifetime.signal.aborted) return
          for (const notice of store.notices(noticeSeq)) {
            if (lifetime.signal.aborted) return
            if (notice.worktreeId !== null) await rpc.events.emit("linksChanged", { worktreeId: notice.worktreeId })
            else await rpc.events.emit("deliveryChanged", { issueId: notice.issueId!, messageId: notice.messageId! })
            noticeSeq = notice.seq
          }
          const revision = cache.revision()
          if (reviewRevision !== revision && !lifetime.signal.aborted) {
            await rpc.events.emit("reviewChanged", { revision })
            reviewRevision = revision
          }
        } catch (error) {
          if (!lifetime.signal.aborted) console.warn("Workboard change delivery failed", error)
        } finally {
          notifying = false
        }
      }
      timer = setInterval(notify, 1000)
      cache.listeners.add(notify)
      lifetime.signal.addEventListener("abort", () => cache.listeners.delete(notify), { once: true })
      timer.unref()
      registrations.push(await ctx.session.hook("context", event => {
        event.system.push({ type: "text", text: guidance })
      }))
      registrations.push(await ctx.tool.transform(editor => {
        editor.namespace({ name: rpcId, description: "Shared issues and worktree reviews" })
        for (const name of Object.keys(descriptions) as (keyof typeof descriptions)[]) {
          editor.add({
            name, description: descriptions[name], options: { namespace: rpcId, codemode: true },
            input: name === "create" || name === "reply" ? agentInputs[name] :
              name === "resolve" || name === "reopen" ? agentInputs.transition : name === "changes" ? inputs.resolve : inputs[name],
            execute: async (input, context) => {
              const profile = ["create", "reply", "resolve", "reopen"].includes(name) && ctx.agent &&
                "get" in ctx.agent && typeof ctx.agent.get === "function"
                ? await ctx.agent.get({ agentID: context.agent }, { signal: context.signal }).catch(() => undefined) : undefined
              const actor: Actor = {
                kind: "agent", sessionId: context.sessionID, agent: context.agent,
                agentId: context.agent, ...(typeof profile?.data?.name === "string" && { name: profile.data.name }),
                messageId: context.messageID, toolCallId: context.id,
              }
              if (name === "changes") {
                // Only an unpublished pair can be retried. A caller's explicit
                // diff handle must never be silently rebound to another snapshot.
                for (let attempt = 0; ; attempt++) {
                  try {
                    const comparison = await invoke("resolve", input, actor, context.signal)
                    const { files } = await invoke("files", { comparisonId: comparison.comparisonId }, actor, context.signal)
                    return { content: JSON.stringify({ comparison, files }) }
                  } catch (reason) {
                    if (!comparisonStale(reason) || attempt >= 3) throw reason
                    await wait(100 * 2 ** attempt, undefined, { signal: context.signal })
                  }
                }
              }
              if (name === "resolve" || name === "reopen") {
                const status = name === "resolve" ? "resolved" : "open"
                return { content: JSON.stringify(await invoke("setStatus", { ...input as Omit<Input<"setStatus">, "status">, status }, actor, context.signal)) }
              }
              return { content: JSON.stringify(await invoke(name, input, actor, context.signal)) }
            },
          })
        }
      }))
      return cleanup
    } catch (error) {
      await cleanup()
      throw error
    }
  },
})
