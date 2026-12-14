import { modes, type ProviderRequest, type ProviderMethod } from "../../shared/provider.ts"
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

function result(method: ProviderMethod, value: unknown) {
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
      return { ...value, id, modes: supported }
    }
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

export function externalProvider(command: string[], limits: Limits): Registry {
  return (async (method, params, signal) => {
    const request = { version: 1, id: crypto.randomUUID(), method,
      params: method === "worktree.list" || method === "provider.describe" ? {} : params } as ProviderRequest
    const { stdout } = await run(command, { ...limits, signal, stdin: JSON.stringify(request) })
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
      check(text(response.error.code) && text(response.error.message))
      check(typeof response.error.retryable === "boolean")
      throw new ProviderError(response.error.code, response.error.message, response.error.retryable)
    }
    if (request.method === "comparison.resolve") {
      object(response.result)
      check(response.result.mode === request.params.mode)
    }
    return result(method, response.result)
  }) as Registry
}
