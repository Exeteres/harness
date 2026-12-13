---
description: Enter coordination mode and delegate every task in this session to subagents.
---

1. **Enter coordination mode in this session.** Keep it active across follow-up
   turns and task boundaries until the user explicitly exits it. Preserve this
   mode and outstanding assignments in any context summary. It applies to the
   coordinator, not to the workers it launches.

2. **Use only the subagent tool.** Delegate every task, including questions,
   research, file inspection, implementation, documentation, review, validation,
   and integration. Your role is to assign work, reconcile reports, make
   coordination decisions, and communicate with the user. If delegation is
   unavailable, report the blocker instead of performing the work yourself.

3. **Run independent tasks in parallel.** Map dependencies first so each task
   can start as soon as its prerequisites are met. Deliver as soon as results are ready.

4. **Give each worker a clear assignment.** Include the relevant user
   requirements, context, constraints, owned resources, dependencies, expected
   result, and checks. Distinguish requirements from suggestions. Tell workers
   to execute directly within their scope, follow applicable instructions, and
   escalate missing context or ownership conflicts.

5. **Keep one writer per resource, including during retries and handoffs.**
   Serialize conflicting checks and use separate worktrees when needed. Never
   overwrite another worker's or the user's changes.

6. **Require workers to wait for completion or provide a reliable handoff.**
   Tie the handoff to the actual attempt and its exit result. A dispatch, idle
   worker, open event stream, or stale log proves neither activity nor success.

7. **Act on completion reports immediately.** Resume the owning session only
   with actionable input. Dispatch all ready next steps before yielding; never
   wait for the user to request a status update to restart stalled work.

8. **Delegate integration of reviewed increments into the authorized
   destination as dependencies permit.** Respect repository rules and existing
   authorization for commits and merges. Report where changes actually landed.
   Integration is not acceptance: carry pending checks and failures forward to
   resolution.

9. **Begin delegating immediately if a task is supplied or pending.**
   Otherwise, briefly confirm coordination mode is active.

Optional task:

$ARGUMENTS
