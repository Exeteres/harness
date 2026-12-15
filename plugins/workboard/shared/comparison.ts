// Older tracking pages flattened provider errors to strings. Recognize only
// the comparison diagnostic, never discard conflicts or general failures.
export function comparisonStale(reason: unknown) {
  const { code, recovery } = (reason ?? {}) as { code?: string; recovery?: string }
  if (code?.toUpperCase() === "COMPARISON_STALE" || recovery === "resolve_again") return true
  if (code || recovery) return false
  return /^(?:Error: )?(?:COMPARISON_STALE: .*|The comparison changed\. Refresh the review\.)$/i.test(String(reason))
}
