export const recovery = {
  comparison_stale: "resolve_again",
  discard_stale: "prepare_again",
  discard_denied: "review_file",
  version_conflict: "reload_issue",
  delivery_conflict: "check_delivery",
  request_conflict: "check_request",
  not_found: "refresh",
  invalid_input: "correct_input",
  provider_error: "check_provider",
} as const

export type Failure = keyof typeof recovery

export class WorkboardError extends Error {
  constructor(readonly type: Failure, message: string) {
    super(message)
  }
}
