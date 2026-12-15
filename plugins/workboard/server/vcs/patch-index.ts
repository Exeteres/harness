import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { closeSync, openSync } from "node:fs"
import { initialPatch } from "../../review/context.ts"
import type { ChangedFile, Comparison, ProviderMethods } from "../../shared/provider.ts"
import { reviewPath } from "./paths.ts"
import { ProviderError } from "./process.ts"

type Diff = ProviderMethods["comparison.diff"][1]
type Entry = { id: number; refs: number; identity: string; digest: string }
type Body = { probe: string; initial: string | null; binary: number; truncated: number }
type Manifest = Pick<Comparison, "snapshotId" | "baseRevision" | "headRevision"> & {
  files: { file: ChangedFile; digest: string }[]
}
function identity(file: ChangedFile) {
  return JSON.stringify([file.path, file.oldPath, file.status, file.binary, file.fingerprint, file.additions, file.deletions])
}
function checksum(scope: string, value: string, body?: Body) {
  const hash = createHash("sha256").update(scope).update(value)
  if (body) hash.update(JSON.stringify([body.binary, body.truncated, body.probe.length, body.initial?.length]))
    .update(body.probe).update(body.initial ?? "")
  return hash.digest("hex")
}

// Published handles always read private TEMP rows. Another server can replace
// a durable checkpoint without mutating a live handle. No handle survives exit.
export function patchIndex(directory?: string) {
  let db: Database | undefined, sequence = 0
  const snapshots = new Map<string, Map<string, Entry>>()
  function database() {
    if (!db) {
      const path = directory ? join(directory, "review-patches-v1.sqlite") : ""
      if (path) closeSync(openSync(path, "a", 0o600))
      const connection = new Database(path)
      connection.run(`PRAGMA busy_timeout=5000; PRAGMA temp_store=FILE;
        PRAGMA temp.cache_size=-16384; PRAGMA main.cache_size=-2048;
        CREATE TEMP TABLE patches(id INTEGER PRIMARY KEY, probe TEXT, initial TEXT, binary INTEGER, truncated INTEGER)`)
      if (path) connection.run(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS manifests(scope TEXT PRIMARY KEY, data TEXT NOT NULL, digest TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS bodies(scope TEXT, path TEXT, digest TEXT NOT NULL, probe TEXT NOT NULL,
          initial TEXT, binary INTEGER, truncated INTEGER, PRIMARY KEY(scope,path))`)
      db = connection
    }
    return db
  }
  function begin(key: string, scope: string, previous?: string) {
    const entries = new Map<string, Entry>()
    snapshots.set(key, entries)
    const prior = previous ? snapshots.get(previous) : undefined
    let saved: Manifest | undefined
    if (directory && !prior) {
      const row = database().query<{data: string; digest: string}, [string]>("SELECT data,digest FROM manifests WHERE scope=?").get(scope)
      if (row && checksum(scope, row.data) === row.digest) saved = JSON.parse(row.data)
    }
    const records = new Map(saved?.files.map(item => [item.file.path, item]))
    const damaged = new Set<string>()
    function insert(file: ChangedFile, body: Body, digest: string) {
      const id = ++sequence
      database().query("INSERT INTO patches VALUES (?, ?, ?, ?, ?)").run(id, body.probe, body.initial, body.binary, body.truncated)
      entries.set(file.path, { id, refs: 1, identity: identity(file), digest })
    }
    function restore(file: ChangedFile) {
      const record = records.get(file.path)
      if (!record || identity(record.file) !== identity(file)) return false
      const body = database().query<Body, [string,string,string]>(
        "SELECT probe,initial,binary,truncated FROM bodies WHERE scope=? AND path=? AND digest=?",
      ).get(scope, file.path, record.digest)
      if (!body || checksum(scope, identity(file), body) !== record.digest) {
        damaged.add(file.path)
        return false
      }
      insert(file, body, record.digest)
      return true
    }
    return {
      hasCheckpoint: !!saved,
      restoreProvider(comparison: Comparison) {
        if (!saved || saved.snapshotId !== comparison.snapshotId || saved.headRevision !== comparison.headRevision ||
          saved.baseRevision !== comparison.baseRevision) return
        const files = saved.files.map(item => item.file)
        if (files.every(file => reviewPath(file.path) && (!file.oldPath || reviewPath(file.oldPath)) && restore(file))) return files
        const drop = database().query("DELETE FROM patches WHERE id=?")
        for (const entry of entries.values()) drop.run(entry.id)
        entries.clear()
      },
      reuse(file: ChangedFile, confirmed = false) {
        if (entries.has(file.path)) throw new ProviderError("INVALID_RESPONSE", "Duplicate file")
        if (!prior && file.fingerprint) return restore(file)
        const entry = prior?.get(file.path)
        if (!entry || (!confirmed && !file.fingerprint) || identity(file) !== entry.identity) return false
        entry.refs++
        entries.set(file.path, entry)
        return true
      },
      save(file: ChangedFile, diff: Diff, expand = true, defaultGitLabels = false) {
        if (entries.has(file.path) || !!file.binary !== !!diff.binary)
          throw new ProviderError("INVALID_RESPONSE", "Inconsistent patch")
        const initial = expand && !diff.binary && !diff.truncated && diff.patch.includes("\n ")
          ? initialPatch(diff.patch, defaultGitLabels) : diff.patch
        const body = { probe: diff.patch, initial: initial === diff.patch ? null : initial,
          binary: Number(!!diff.binary), truncated: Number(!!diff.truncated) }
        insert(file, body, checksum(scope, identity(file), body))
      },
      verify(files: ChangedFile[]) {
        if (files.length !== entries.size || files.some(file => !entries.has(file.path)))
          throw new ProviderError("INVALID_RESPONSE", "Incomplete patch index")
      },
      commit({ snapshotId, headRevision, baseRevision }: Comparison, files: ChangedFile[]) {
        if (!directory) return
        const connection = database()
        const data = JSON.stringify({ snapshotId, headRevision, baseRevision,
          files: files.map(file => ({ file, digest: entries.get(file.path)!.digest })) })
        const digest = checksum(scope, data)
        connection.transaction(() => {
          const existing = new Map(connection.query<{path: string; digest: string}, [string]>(
            "SELECT path,digest FROM bodies WHERE scope=?").all(scope).map(row => [row.path, row.digest]))
          const write = connection.query(`INSERT OR REPLACE INTO bodies
            SELECT ?,?,?,probe,initial,binary,truncated FROM patches WHERE id=?`)
          for (const [path, entry] of entries) {
            if (damaged.has(path) || existing.get(path) !== entry.digest) write.run(scope, path, entry.digest, entry.id)
            existing.delete(path)
          }
          for (const path of existing.keys()) connection.query("DELETE FROM bodies WHERE scope=? AND path=?").run(scope, path)
          connection.query("INSERT OR REPLACE INTO manifests VALUES (?,?,?)").run(scope, data, digest)
        }).immediate()
      },
    }
  }
  function read(key: string, path: string, context: number): Diff {
    const entry = snapshots.get(key)?.get(path)
    const row = entry && db?.query<{ patch: string; binary: number; truncated: number }, [number, number]>(
      `SELECT CASE WHEN ?=3 THEN coalesce(initial,probe) ELSE probe END AS patch,binary,truncated FROM patches WHERE id=?`,
    ).get(context, entry.id)
    if (!row) throw new ProviderError("COMPARISON_STALE", "Missing indexed patch")
    return { format: "unified", patch: row.patch, binary: !!row.binary, truncated: !!row.truncated }
  }
  function release(key: string) {
    const entries = snapshots.get(key)
    if (!entries) return
    snapshots.delete(key)
    if (!snapshots.size) { db?.close(); db = undefined; return }
    const drop = db?.query("DELETE FROM patches WHERE id=?")
    for (const entry of entries.values()) if (!--entry.refs) drop?.run(entry.id)
    entries.clear()
  }
  return { begin, read, release }
}
