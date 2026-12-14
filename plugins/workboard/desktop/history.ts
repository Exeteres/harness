import type { connect } from "./client.ts"

// Only send local identifiers. The server verifies session ownership, checkout
// identity, timestamps and both sides of each move against its own history.
export function trackHistory(ctx: WindowContext, client: ReturnType<typeof connect>) {
  const server = ctx.GetService("Server")
  let running = false, scan = false
  const queued = new Map<string, number>()

  async function pages(path: string, receive: (items: any[]) => Promise<void>, firstPage = path) {
    let cursor = ""
    const seen = new Set<string>()
    while (true) {
      if (seen.has(cursor)) throw new Error("Repeated session history cursor")
      seen.add(cursor)
      // The continuation cursor owns the ordering; repeating order is rejected.
      const url = cursor ? `${path}&cursor=${server.EncodeUri(cursor)}` : firstPage
      const read = async () => server.RequestAsync("GET", url, undefined, { server: "local" })
      // Retry the failed local page once without replaying already observed pages.
      let response = await read().catch(() => undefined)
      if ((!response || response.status >= 500) && client.feed.ready) response = await read()
      if (!response?.ok || !Array.isArray(response.json?.data)) throw new Error("Incomplete session history")
      await receive(response.json.data)
      const next = response.json.cursor?.next
      if (next == null || next === "") return
      if (typeof next !== "string") throw new Error("Invalid session history cursor")
      cursor = next
    }
  }

  async function observe(sessionId: string, created: number) {
    const path = `/api/session/${server.EncodeUri(sessionId)}/message?type=location-switched`
    let moved = false
    await pages(`${path}&limit=100`, async items => {
      const messageIds: string[] = []
      for (const m of items) {
        if (m?.type !== "location-switched" || !Number.isSafeInteger(m.time?.created) || typeof m.id !== "string" || !m.id)
          throw new Error("Incomplete session move")
        if (m.time.created >= created) messageIds.push(m.id)
      }
      if (messageIds.length) {
        moved = true
        await client.call("observeHistory", { sessionId, messageIds })
      }
    }, `${path}&order=asc&limit=100`)
    if (!moved) await client.call("observeHistory", { sessionId, messageIds: [] })
  }

  function schedule() {
    if (running || !client.feed.ready) return
    running = true
    task.defer(async () => {
      try {
        while (client.feed.ready && (scan || queued.size)) {
          if (scan) {
            scan = false
            try {
              await pages("/api/session?limit=100", async items => {
                for (const item of items) if (item.id && Number.isSafeInteger(item.time?.created)) queued.set(item.id, item.time.created)
              })
            } catch { /* the next reconnect restarts catch-up */ }
          }
          const batch = [...queued].slice(0, 3)
          for (const [id] of batch) queued.delete(id)
          await Promise.all(batch.map(async ([id, created]) => {
            try { await observe(id, created) } catch { /* a deleted session must not block other sessions */ }
          }))
        }
      } finally { running = false }
    })
  }
  client.online.Connect(() => { scan = true; schedule() })
  for (const type of ["session.created", "session.forked", "session.moved"]) {
    server.OnEvent(type, { server: "*" }).Connect(event => {
      const id = event.data?.sessionID ?? event.data?.data?.sessionID
      if (event.serverId !== "local" || !id) return
      if (!queued.has(id)) queued.set(id, 0)
      schedule()
    })
  }
}
