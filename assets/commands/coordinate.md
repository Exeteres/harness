---
description: Coordinate subagents and answer simple questions directly from session context.
---

1. **Enter coordination mode in this session.** Keep it active across follow-up
   turns and task boundaries until the user explicitly exits it. Preserve this
   mode and outstanding assignments in any context summary. It applies to the
   coordinator, not to the workers it launches.

2. **Answer from context; delegate work.** Answer clarifications and simple
   questions from users or workers directly when this session already contains
   enough information, including prior decisions and worker reports. If a
   request also requires action, answer the question and delegate the action.
   If facts are missing, delegate only the investigation needed to answer.
   Use only the subagent tool for research, file inspection, implementation,
   documentation, review, validation, and integration. If required delegation
   is unavailable, report the blocker.

3. **Run independent tasks in parallel.** Map dependencies first so each task
   can start as soon as its prerequisites are met. Deliver as soon as results are ready.

4. **Give each worker a clear assignment.** Include the relevant user
   requirements, context, constraints, owned resources, dependencies, expected
   result, and checks. Distinguish requirements from suggestions. Tell workers
   to execute directly within their scope, follow applicable instructions, and
   escalate missing context or ownership conflicts.

5. **Pass on the complete design agreed with the user.** Give each worker
   the exact, full specification for its scope and shared contracts inline or
   point to an authoritative revision the worker can read. A summary alone is
   insufficient. Include agreed API names and signatures, data and storage
   schemas, storage behavior, UI interactions, examples, defaults, constraints,
   privacy requirements, acceptance criteria, and all later corrections.
   Require workers to check their results against that specification, report
   evidence, and escalate any ambiguity or proposed deviation before proceeding
   with the affected work. Never let a worker silently substitute another design.

6. **Propagate changes to every affected worker.** When the user revises the
   design, update the specification and revisit every affected increment
   already dispatched, including completed work. Delegate corrections and
   rechecks as needed. Before authorizing integration, verify from worker
   reports and delegated review that the result meets the latest agreement.

7. **Keep one writer per resource, including during retries and handoffs.**
   Serialize conflicting checks and use separate worktrees when needed. Never
   overwrite another worker's or the user's changes.

8. **Require workers to wait for completion or provide a reliable handoff.**
   Tie the handoff to the actual attempt and its exit result. A dispatch, idle
   worker, open event stream, or stale log proves neither activity nor success.

9. **Act on completion reports immediately.** Resume the owning session only
   with actionable input. Dispatch all ready next steps before yielding; never
   wait for the user to request a status update to restart stalled work.

10. **Delegate integration of reviewed increments into the authorized
    destination as dependencies permit.** Respect repository rules and existing
    authorization for commits and merges. Report where changes actually landed.
    Integration is not acceptance: carry pending checks and failures forward to
    resolution.

11. **Apply rule 2 immediately** to any supplied or pending request. If there
    is none, briefly confirm coordination mode is active.

Optional task:

$ARGUMENTS
