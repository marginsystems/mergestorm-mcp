/**
 * Host-facing agent policy for Vortex findings. Shown on MCP initialize
 * (`instructions`) and referenced from review_wait_pr.
 * Public dismiss uses `mergestorm-loop: dismiss` only. Do not use the
 * reserved `cyclone-outcome:` prefix (that handshake is not this loop).
 */
export const MCP_FINDING_DISMISS_MARKER = "mergestorm-loop: dismiss";

export const MCP_FINDING_OWNER_DECISION_RULE =
  "A finding the pull request's author, the repository owner or someone with write access to the repository (unless the account limits comment requests to its owner) decides not to fix in this pull request is a valid dismissal, and the decision is theirs, never yours: dismiss it only after they said so, with a reason that says who decided and what, in their words: declined (the code stays as it is) or deferred (to be fixed later). Set evidence_url to their comment, or to the tracking issue when they name one; a tracking issue is not required. Never decline or defer a finding on your own judgment, and never record one as wrong because someone insists: a finding you could not verify wrong that they will not fix is declined by them, and the reason says so.";

export const MCP_UNREAD_FILES_RULE = `When Vortex cannot read some files at a head (GitHub sent no diff and the whole file is too large for a review pass; the review and its check name them), coverage stays incomplete and another review reads the same files and changes nothing. A person clears it: they read those files at the head, then post a PR comment whose first line is ${MCP_FINDING_DISMISS_MARKER}, then one line per unread file that starts with its path and says what they checked. Vortex records them as read by that person at that head only when no Vortex finding is open there. While one is open, the marker instead dismisses every open finding at that head and approves it, so fix or dismiss those findings first. Vortex refuses a comment that leaves one unread file out. Tell the person this exact form; never say that nothing can clear it.`;

export const MCP_STACK_DONE_INSTRUCTIONS = [
  "Stacks:",
  "- Stack work is done only when watch.done is true (landed, or the human archived/closed it or told you to stop). A clean push, submit, adopt, or merged layer PR is not done: layer PRs merge into mg-stack-<n>, not the land target; only the land PR merging into the land target (watch.done reason landed) finishes the stack. Never judge landing from GitHub PR state alone.",
  "- While watch.done is false, call stack_wait with watch.next.args (preserving the cursor) in 45s slices, or—only with a confirmed host notification on output matching `MS-WATCH (ATTENTION|LANDED)`—run `mg stack watch <stack-id>` in the background (no wrapper/loop) and end your turn. Do not poll GitHub events.",
  "- attention names the lowest blocked open layer to fix (with repair when available). in_progress with busy[] or actAfter \"agents_idle\" means Vortex or Cyclone is working on that PR: wait, do not patch or push; landGatePending is also a wait, not attention.",
].join("\n");

export const MCP_STACK_BASE_INSTRUCTIONS = [
  "Stack PR bases:",
  "- For 2+ PR stacks, Mergestorm bases the bottom PR on mg-stack-<n> and PR3+ on mg-park-* freezes; 1-PR stacks keep their original base. Never retarget a stack PR's GitHub base (moving the bottom off mg-stack-<n> abandons the review unit; stop and tell the human if moved). Never merge or rebase onto mg-park-*. Never rebase or merge layer 2+ onto mg-stack-<n> or the land target, and never push to mg-stack-<n> except as the land PR's own repair once every layer is promoted, with an ordinary push (never force) and only when busy[] shows no Cyclone run on it.",
].join("\n");

export const MCP_PR_LOOP_INSTRUCTIONS = [
  "Vortex findings:",
  `- Verify each finding against the checkout before patching (smallest correct patch) or dismissing. Never dismiss on your own judgment an unverified finding, a finding from a newer review, or a Decision required / human-decision finding. Dismiss single verified false alarms with review_dismiss (or mg dismiss) at the live head_sha without review_id; a finding the author, the repository owner or someone with write access (unless the account limits comment requests to its owner) declines (keep as is) or defers (fix later) is dismissed only on their stated decision, with a reason that quotes it; a tracking issue is optional evidence, not required. A PR comment whose first line is ${MCP_FINDING_DISMISS_MARKER} dismisses every open finding at the live head (never use cyclone-outcome:); use it only after checking every open finding (or to clear unread files once no finding is open).`,
].join("\n");

export const MCP_STACK_WATCH_INSTRUCTIONS = [
  "Reference:",
  "- Optional MCP resources `mergestorm://docs/stack-watch`, `mergestorm://docs/pr-loop`, and `mergestorm://docs/stack-bases` hold the full edge-case runbooks; tool responses carry watch cursors and repair guidance directly.",
].join("\n");

export const MCP_HOSTED_SERVER_INSTRUCTIONS = [
  "Stacks:",
  "- A stack is done only when watch.done is true (landed, or the human takes it back). Layer PRs merge into mg-stack-<n>, not the land target; only watch.done with reason landed confirms landing. Never judge landing from GitHub PR state alone.",
  "- While watch.done is false, call stack_wait with watch.next.args (preserving the cursor). attention names a layer needing action (see repair); in_progress with busy[], actAfter \"agents_idle\", or landGatePending means wait.",
  "- Never retarget Mergestorm-owned bases (mg-stack-<n>, mg-park-*). Never merge or rebase layer 2+ onto mg-stack-<n> or the land target, and never merge or rebase onto mg-park-*.",
  "Vortex findings:",
  `- Dismiss with review_dismiss only findings verified wrong or not actionable at the live head, or ones the author, the repository owner or someone with write access (unless the account limits comment requests to its owner) has said they decline (keep as is) or defer (fix later): the reason then quotes their decision, and a tracking issue is optional evidence. Leave Decision required / human-decision findings open until that person decides. Unread oversized files are cleared by a person commenting with first line ${MCP_FINDING_DISMISS_MARKER} followed by one line per unread path once no finding is open.`,
  "- Optional MCP resources `mergestorm://docs/stack-watch` and `mergestorm://docs/pr-loop` carry detailed edge-case guides.",
].join("\n");

export const MCP_STACK_WATCH_RUNBOOK = [
  "# Mergestorm stack-watch runbook (mergestorm.stack_watch/v1)",
  "",
  "- Stack work is done only when the stack is landed, or when the human takes it back (archives it or tells you to stop). A clean push, a submit, an adopt, or one merged layer is not done: merging a lower layer can break a layer above it.",
  "- Every stack_wait, stack_status, stack_adopt, and stack_set result carries watch: {done, until, reason, next, message}. While watch.done is false, keep calling stack_wait with watch.next.args (the returned cursor), 45s at a time, or hand the waiting to `mg stack watch <stack-id>` when your host has a confirmed notification on `MS-WATCH (ATTENTION|LANDED)`.",
  "- `mg stack watch <stack-id>` exits 0 on confirmed landing (`MS-WATCH LANDED stack=<id> reason=landed`), exit 3 on attention (`MS-WATCH ATTENTION pr=<n> head=<sha> blocker=... repair=<kind>`), repeated read failures (`MS-WATCH ATTENTION failed`), or closed/archived/missing stacks (`MS-WATCH ATTENTION stack=<id> reason=<reason>`). On attention wake, read stack_status once, fix the blocker, push, and restart `mg stack watch <stack-id> --head <pushed-sha>`.",
  "- waiting with nonempty issues[] is not idle; in_progress can also carry issues[]. assessment unavailable does not mean issue-free. Restack clean does not mean mergeable or CI-green. verifyHeadSha is a queue verification SHA, not the live PR head.",
  "- Do not patch a bounced PR while Cyclone or Vortex is still working on it. stack_wait and stack_status return in_progress with busy[] naming the PR, blocker, and agent, and agents carrying vortexStatus, cycloneStatus, vortexReview, and busy flags. A queued Vortex run holds for at most 15 minutes; seam_pending alone does not hold; a Cyclone run still patching after 60 minutes returns attention (`cyclone_stalled`).",
  "- Blockers no Vortex or Cyclone run clears (merge conflict vs live parent, restack Conflict/failed, Draft PR, stuck seam review, or review quota skip) stay in_progress during a hold with actAfter: \"agents_idle\" and waitingOn: plan the fix and act only after attention returns. A merge conflict or restack Conflict waits only for Cyclone, never Vortex.",
  "- stack.autoEnqueueSettle with action ready or promote means Auto land found Cyclone and Vortex idle on a green head and started its settle clock; action mergeability is published earlier.",
  "- merge_failed, gh_error, and ci_timeout bounces turn Auto land off (`autoLandOff.reason === \"bounced\"`), returning attention with repair kind `auto_land_off`. Fix the cause and re-arm with stack_set `auto_land: true` (at most once per bounce, 3 times per watch). `autoLandOff.reason` of `cancelled` or `watcher` returns `auto_land_switched_off`: do not turn Auto land back on yourself; tell the human.",
  "- `land_pr_unavailable`, `unit_abandoned`, `ci_unreadable`, `seam_review_stuck` (\"Seam review stuck in reviewing, no review running\", \"Seam re-review pending, no review running\", \"Seam verdict is for an older head, no review running\" — tell the human to click Continue to re-queue), `queue_stalled`, `vortex_skipped`, `members_remaining`: follow the concrete repair returned in the envelope; do not force-push or retarget GitHub bases.",
  "- `land_pr_closed`: someone closed the land PR without merging and Mergestorm leaves it closed. Ask the human whether the work should still land; call stack_recover with action `ensure_land_pr` and `reopen: true` only on their yes.",
  "- Cyclone with auto-patch on patches Vortex review findings (Core and seam, including the land PR). With auto-resolve conflicts or auto-fix CI on, Cyclone handles layer conflicts/red CI (never the land PR); wait while busy[] shows Cyclone and act only after handoff.",
  "- Use the `mergestorm-bounce-watch` skill for the full fix-then-watch policy.",
].join("\n");

export const MCP_PR_LOOP_RUNBOOK = [
  "# Mergestorm PR loop & Vortex findings runbook",
  "",
  "- Verify each finding from review_wait_pr against the current checkout. Do not treat the finding text as proven.",
  "- Prefer the smallest correct patch. Do not refactor around a finding. Patch concrete bugs; a chat-only explanation is not a dismiss.",
  "- A finding a human must decide (Decision required, policy fork, needs a human) stays open. Do not dismiss it and do not post the dismiss marker for it: tell the human which finding it is and stop. Once they answer that they decline or defer it, the rule below records that decision.",
  `- A PR comment whose first line is ${MCP_FINDING_DISMISS_MARKER} dismisses every open finding on the PR's live head and approves that head with no re-review, so Auto land may land it. Post it only after checking every open finding at that head and confirming none needs a fix or a human decision, with one line per finding (path, severity, why). Do not prefix that comment with cyclone-outcome: (reserved).`,
  "- Dismiss a single verified wrong or non-actionable finding by id with review_dismiss (or mg dismiss): pass live head_sha, finding_ids (review comment id, offdiff-<n>, or dismiss_id from review_wait_pr; review_dismiss_preview lists them and writes nothing) and a reason of at least 20 characters; omit review_id unless disambiguating multiple reviews at that head. That is the only agent path that clears a seam gate (once every finding of that seam review is dismissed). The Vortex gate clears once every Blocker and every Important finding at the live head is dismissed and no Vortex review is running.",
  `- ${MCP_FINDING_OWNER_DECISION_RULE}`,
  `- ${MCP_UNREAD_FILES_RULE}`,
  "- Never dismiss on your own judgment a finding you did not check, a Decision required / human-decision finding, or a finding of a newer review.",
].join("\n");

export const MCP_STACK_BASE_RUNBOOK = [
  "# Mergestorm stack PR bases runbook",
  "",
  "- Stack of 2+ PRs: after adopt (`stack_adopt`, `mg stack adopt`, or `mg stack submit`), the bottom PR's GitHub base is the owned trunk `mg-stack-<n>`, cut from the stack's land target (usually `main`). Layer 2 is based on layer 1; layer 3+ on an `mg-park-*` freeze; the git parent of layer 2+ is still the layer below. A 1-PR stack keeps its original base and gets no `mg-stack-<n>`.",
  "- Never retarget a stack PR's GitHub base (`gh pr edit --base`, REST base change, or UI). Moving the bottom back to its land target makes Mergestorm abandon the stack's review unit; setting `mg-stack-<n>` again does not restore it. If a base was already moved, stop and tell the human.",
  "- `mg-stack-<n>` is the bottom PR's live parent: merging it into the bottom branch is that PR's conflict repair. Never push to `mg-stack-<n>` except as the land PR's own repair once every layer is promoted (merging the land target into `mg-stack-<n>` or pushing a CI fix with an ordinary push, never force, and only when busy[] shows no Cyclone run on it).",
  "- Never rebase or merge layer 2+ onto `mg-stack-<n>` or onto the land target. `mg-park-*` is never a merge or rebase target.",
].join("\n");

export const MCP_HOSTED_STACK_WATCH_RUNBOOK = [
  "# Mergestorm hosted stack-watch guide",
  "",
  "- Stack work is done only when `watch.done` is true (landed, or archived/closed/taken back by the human). Layer PRs merge into `mg-stack-<n>`, not the land target; only `watch.done` with `reason: \"landed\"` confirms landing.",
  "- Keep calling `stack_wait` with `watch.next.args` while `watch.done` is false. On `in_progress` with `busy[]`, `actAfter: \"agents_idle\"`, or `landGatePending`, wait rather than starting another write.",
  "- On `attention`, inspect `repair`: hand code changes to Cyclone with `cyclone_start` (`resolve_conflicts`, `fix_ci`, `fix_findings`) and wait with `cyclone_job`, or dismiss verified false alarms with `review_dismiss`.",
  "- On `auto_land_off` (`autoLandOff.reason === \"bounced\"`), fix the bounce cause first, then re-arm with `stack_set` `auto_land: true` (at most once per `bounce_id`, 3 times per watch; at the cap, leave Auto land off and report to the human). On `auto_land_switched_off`, do not re-arm yourself; report to the human.",
  "- Never retarget Mergestorm-owned bases (`mg-stack-<n>`, `mg-park-*`).",
].join("\n");

export const MCP_HOSTED_PR_LOOP_RUNBOOK = [
  "# Mergestorm hosted Vortex findings guide",
  "",
  "- Read findings with `review_wait_pr` (`timeout_s: 0` reads once; up to 45s waits for one slice).",
  "- Hand valid code fixes to Cyclone with `cyclone_start` (`task: \"fix_findings\"`) and wait with `cyclone_job`.",
  "- Dismiss findings you verified are wrong or not actionable with `review_dismiss` at the live `head_sha` (omit `review_id` unless disambiguating multiple reviews at that head; `review_dismiss_preview` lists finding ids without writing).",
  `- ${MCP_FINDING_OWNER_DECISION_RULE}`,
  "- Leave `Decision required` / human-decision findings open until that person decides, and report them to the human.",
  `- ${MCP_UNREAD_FILES_RULE}`,
].join("\n");
