import { Plugin } from "@opencode/plugin"
import { readFile } from "node:fs/promises"
import { rpcId, type Client, type Input, type Method, type Output } from "../shared/rpc.ts"
import type { Actor } from "../shared/types.ts"
import { pluginDataDir, providerArgv } from "./config.ts"
import { Workboard, agentInputs, inputs } from "./rpc.ts"
import { createStore } from "./store.ts"
import { createRegistry, ProviderError } from "./vcs/index.ts"
import { recovery, WorkboardError, type Failure } from "./errors.ts"

const descriptions = {
  list: "List issues globally, including reviews. Filter by worktreeId, status or full-text query; follow next as cursor.",
  get: "Read an issue and all replies by issueId.",
  create: "Open an issue with a root message. For review include worktreeId and optionally a snapshot anchor. Use a unique requestId, repeated only on retry.",
  reply: "Append a flat reply without changing status. Use a unique requestId, repeated only on retry.",
  setStatus: "Explicitly resolve or reopen an issue at its expectedVersion. Use a unique requestId, repeated only on retry.",
  changes: "Read changes after a global seq, using next while hasMore.",
  describe: "Describe the active review provider and supported comparison modes.",
  worktrees: "Discover worktrees from a repository directory and known projects.",
  resolve: "Resolve a worktree and comparison mode to a snapshot for review.",
  files: "List changed files in a resolved comparison.",
  diff: "Read a file patch with the requested context lines from a resolved comparison.",
} satisfies Partial<Record<Method, string>>

export default Plugin.define({
  id: rpcId,
  async setup(ctx) {
    const guidance = await readFile(new URL("./guidance.md", import.meta.url), "utf8")
    const lifetime = new AbortController()
    const roots = async () => {
      const directories = new Set<string>([ctx.location.project.canonical])
      let cursor: string | undefined
      do {
        const page = await ctx.session.list(cursor ? { cursor } : { limit: 100 }, { signal: lifetime.signal })
        for (const session of page.data) directories.add(session.location.directory)
        cursor = page.cursor.next ?? undefined
      } while (cursor)
      return [...directories]
    }
    const provider = createRegistry({ command: providerArgv, roots })
    const store = createStore(pluginDataDir())
    const registrations: { dispose(): Promise<void> }[] = []
    let timer: ReturnType<typeof setInterval> | undefined
    async function cleanup() {
      lifetime.abort()
      clearInterval(timer)
      try {
        await Promise.all(registrations.reverse().map(registration => registration.dispose()))
      } finally {
        store.close()
      }
    }

    try {
      let after = store.watermark()
      let noticeSeq = store.latestNotice()
      function client(actor: Actor, signal: AbortSignal): Client {
        return {
          storageInfo: async () => store.storageInfo(),
          links: async input => store.links(input),
          link: async input => store.link(input),
          unlink: async input => store.unlink(input),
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
          worktrees: input => provider("worktree.list", input, signal),
          resolve: input => provider("comparison.resolve", input, signal),
          files: input => provider("comparison.files", input, signal),
          diff: input => provider("comparison.diff", input, signal),
        }
      }

      async function invoke<K extends Method>(name: K, input: unknown, actor: Actor, signal: AbortSignal) {
        const combined = AbortSignal.any([signal, lifetime.signal])
        combined.throwIfAborted()
        const call: (input: Input<K>) => Promise<Output<K>> = client(actor, combined)[name]
        const result = await call(input as Input<K>)
        if (["create", "reply", "setStatus", "link", "unlink", "claimDelivery", "finishDelivery", "reconcileDelivery"].includes(name)) void notify()
        return result
      }

      type Context = { signal: AbortSignal; error(type: Failure, message: string, data: { recovery: string }): unknown }
      const handler = (name: Method) => async (input: unknown, context: Context) => {
        try {
          return await invoke(name, input, { kind: "user" }, context.signal)
        } catch (error) {
          if (error instanceof WorkboardError) {
            throw context.error(error.type, error.message, { recovery: recovery[error.type] })
          }
          if (error instanceof ProviderError) {
            const type = error.code === "COMPARISON_STALE" ? "comparison_stale" : "provider_error"
            throw context.error(type, error.message, { recovery: recovery[type] })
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
        } catch (error) {
          if (!lifetime.signal.aborted) console.warn("Workboard change delivery failed", error)
        } finally {
          notifying = false
        }
      }
      timer = setInterval(notify, 1000)
      timer.unref()
      registrations.push(await ctx.session.hook("context", event => {
        event.system.push({ type: "text", text: guidance })
      }))
      registrations.push(await ctx.tool.transform(editor => {
        editor.namespace({ name: rpcId, description: "Shared issues and worktree reviews" })
        for (const name of Object.keys(descriptions) as (keyof typeof descriptions)[]) {
          editor.add({
            name, description: descriptions[name], options: { namespace: rpcId, codemode: true },
            input: name === "create" || name === "reply" ? agentInputs[name] : inputs[name],
            execute: async (input, context) => {
              const actor: Actor = {
                kind: "agent", sessionId: context.sessionID, agent: context.agent,
                messageId: context.messageID, toolCallId: context.id,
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
