import { modes, type BatchMethods, type ProviderRequest, type ProviderMethod } from "../../shared/provider.ts"
import type { Registry } from "./index.ts"
import { ProviderError, run, type Limits } from "./process.ts"

function check(valid: unknown): asserts valid {
  if (!valid) throw new ProviderError("INVALID_RESPONSE", "Invalid provider v1 response")
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function object(value: unknown): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value))
}

function result(method: ProviderMethod | keyof BatchMethods, value: unknown) {
  object(value)
  switch (method) {
    case "provider.describe": {
      const { name, versions, capabilities } = value
      object(capabilities)
      const supported = capabilities.comparisonModes
      check(text(name) && Array.isArray(versions) && versions.includes(1) && versions.every(Number.isSafeInteger))
      check(Array.isArray(supported) && supported.length && supported.every((mode) => modes.includes(mode)))
      for (const key of ["contextExpansion", "untrackedFiles", "renames", "immutableSnapshots", "fileActions"]) {
        check((key === "fileActions" && capabilities[key] === undefined) || typeof capabilities[key] === "boolean")
      }
      const id = text(value.id) ? value.id : name
      check(capabilities.comparisonLoad === undefined || typeof capabilities.comparisonLoad === "boolean")
      check(capabilities.comparisonUpdate === undefined || typeof capabilities.comparisonUpdate === "boolean")
      return { ...value, id, modes: supported }
    }
    case "comparison.update":
    case "comparison.load":
      result("comparison.resolve", value.comparison)
      result("comparison.files", value)
      check(Array.isArray(value.files) && value.files.length <= 64 && Array.isArray(value.diffs) && value.files.length === value.diffs.length)
      if (method === "comparison.load") {
        check(value.nextCursor === null || text(value.nextCursor))
        check(value.totalFiles === undefined || (Number.isSafeInteger(value.totalFiles) && Number(value.totalFiles) >= 0))
      } else {
        check(text(value.previousSnapshotId) && Array.isArray(value.removedPaths) && value.removedPaths.every(text))
      }
      for (const diff of value.diffs) {
        object(diff)
        check(text(diff.path) && (!diff.binary || diff.patch === ""))
        result("comparison.diff", diff)
      }
      break
    case "worktree.list":
      check(Array.isArray(value.worktrees))
      return {
        worktrees: value.worktrees.map((tree) => {
          object(tree)
          const worktreeId = tree.id ?? tree.worktreeId
          check(text(worktreeId) && text(tree.repositoryId) && text(tree.root) && tree.root.startsWith("/"))
          check(text(tree.name))
          check(tree.availability === "available" ||
            tree.availability === "unavailable" || tree.availability === "missing")
          check(tree.branch === null || text(tree.branch))
          const { branch, ...fields } = tree
          return { ...fields, worktreeId, ...(branch && { branch }) }
        }),
      }
    case "comparison.resolve":
      check(text(value.comparisonId) && text(value.snapshotId) && modes.some((mode) => mode === value.mode))
      for (const revision of [value.baseRevision, value.headRevision]) check(revision === null || text(revision))
      break
    case "comparison.files":
      check(Array.isArray(value.files))
      for (const file of value.files) {
        object(file)
        check(text(file.path) && (file.oldPath === undefined || text(file.oldPath)))
        check(typeof file.binary === "boolean")
        check(
          text(file.status) &&
            ["added", "modified", "deleted", "renamed", "copied", "untracked", "conflicted"].includes(file.status),
        )
      }
      break
    case "comparison.diff":
      check(
          value.format === "unified" &&
          typeof value.patch === "string" &&
          typeof value.binary === "boolean" && typeof value.truncated === "boolean",
      )
  }
  return value
}

export type BatchProvider = <K extends keyof BatchMethods>(method: K, input: BatchMethods[K][0], signal: AbortSignal) => Promise<BatchMethods[K][1]>

export function externalProvider(command: string[], limits: Limits): Registry & BatchProvider {
  // Keep the user's runtime and configuration directories without forwarding
  // the server's credentials to child processes.
  const env: Record<string, string> = {}
  for (const name of ["HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "SSL_CERT_FILE", "SSL_CERT_DIR", "SSH_AUTH_SOCK"]) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return (async (method: ProviderMethod | keyof BatchMethods, params: unknown, signal?: AbortSignal) => {
    const request = { version: 1, id: crypto.randomUUID(), method,
      params: method === "worktree.list" || method === "provider.describe" ? {} : params } as ProviderRequest
    const { stdout } = await run(command, { ...limits, signal, env, inheritEnv: false, stdin: JSON.stringify(request) })
    let response: unknown
    try {
      response = JSON.parse(stdout)
    } catch {
      check(false)
    }
    object(response)
    check(response.version === 1 && response.id === request.id && ("error" in response) !== ("result" in response))
    if ("error" in response) {
      object(response.error)
      check(text(response.error.code) && text(response.error.message) && typeof response.error.retryable === "boolean")
      throw new ProviderError(response.error.code, response.error.message, response.error.retryable)
    }
    if (request.method === "comparison.resolve") {
      object(response.result)
      check(response.result.mode === request.params.mode)
    }
    return result(method, response.result)
  }) as Registry & BatchProvider
}
