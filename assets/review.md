**Run a blind review.** Use the user's requested target and criteria. If no
target is specified, infer the latest relevant changes from the conversation
and identify them by workspace, paths, or revision range. Ask a focused
question if the target or original intent is genuinely unclear.

Launch a fresh, independent `complex` subagent for each review, including
repeat reviews, small diffs, and design reviews. Never resume a previous
worker for a review. Give the reviewer only the target, what to check, and
the user's original intent with any user-approved corrections. Preserve the
user's wording where possible. Omit implementation summaries, rationale from
workers, hypotheses, prior findings, test results, and expected conclusions.

Unless the user specifies different criteria, ask the reviewer to check:

- Correctness, including bugs, regressions, edge cases, and missing tests.
- Compliance with all applicable instructions at every level, including
  global, repository, directory, and task-specific requirements.
- Overengineering, including unnecessary abstractions and speculative features.
- Changes outside the scope the user requested.

Ask the reviewer to inspect the target and applicable instructions directly,
without consulting earlier reviews or worker reports. Keep the review read-only.
Report actionable findings in severity order with locations and evidence, or
state that none were found. Identify anything that could not be verified.
