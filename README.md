# mergestorm-mcp

[![marginsystems/mergestorm-mcp MCP server](https://glama.ai/mcp/servers/marginsystems/mergestorm-mcp/badges/score.svg)](https://glama.ai/mcp/servers/marginsystems/mergestorm-mcp)
[![MCP Badge](https://lobehub.com/badge/mcp/marginsystems-mergestorm-mcp)](https://lobehub.com/mcp/marginsystems-mergestorm-mcp)

The current release is `mergestorm-mcp@0.2.75` and requires `mergestorm >= 0.3.109`.

For reliability and usage counts, the stdio server reports the tool name, client family, elapsed time, result category and a random invocation ID to the configured Mergestorm API under your account. These reports exclude tool arguments, outputs, file paths and error messages. Set `MERGESTORM_MCP_USAGE=0` in the server environment to disable these stdio reports.

Mergestorm provides 40 core tools over stdio and 27 on the hosted endpoint. The default stdio tools are `whoami`, `credits`, `review_list`, `review_submit`, `review_wait`, `review_wait_pr`, `review_dismiss`, `review_dismiss_preview`, `review_start_pr`, `review_stop_pr`, `cyclone_start`, `cyclone_job`, `issue_create`, `issue_review_wait`, `stack_adopt`, `stack_enqueue`, `stack_list`, `stack_publish`, `stack_publish_status`, `stack_recover`, `stack_restack`, `stack_set`, `stack_status`, `stack_wait`, `queue_cancel`, `queue_status`, `settings_get`, `settings_set`, `repo_settings_get`, `repo_settings_set`, `surge_setup`, `box_run`, `box_wait`, `box_list`, `box_stop`, `browser_queue`, `browser_open`, `browser_act`, `browser_snapshot` and `browser_close`.

If Mergestorm is useful to you, please star [marginsystems/mergestorm-mcp](https://github.com/marginsystems/mergestorm-mcp) on GitHub: it helps other developers find it.

Optional tool groups (disabled by default to keep tool-definition token cost low):

- `memory`: `list_memories`, `search_memory`, `remember`, `update_memory`, `forget_memory`, `get_memory_mode`, `set_memory_mode`
- `web`: `web_search`, `read_web_page`

To opt in on stdio, pass `--tools=all`, `--all-tools`, or `--tools=memory,web` (comma-separated) on the command line, or set `MERGESTORM_MCP_TOOLS=all` (or `memory,web`) in the environment. On the hosted endpoint, pass `?tools=all` (or `?tools=memory,web`) on the URL or send the `x-mergestorm-mcp-tools: all` (or `memory,web`) header. Breeze chat sessions enable these groups automatically.

Optional read-only MCP resources (`mergestorm://docs/stack-watch`, `mergestorm://docs/pr-loop`, and `mergestorm://docs/stack-bases` on stdio; `mergestorm://docs/stack-watch` and `mergestorm://docs/pr-loop` on hosted) serve detailed edge-case runbooks on demand. Clients without MCP resource support receive watch cursors and concrete repair guidance directly in tool responses.

Every tool declares MCP `annotations` for read-only access, destructive changes, idempotence, and external systems. Reads are read-only; submission, adoption, dismissal, and policy changes are writes. Tools that can change existing policy, topology, or review gates are marked potentially destructive even when some inputs only preview or read. Annotations describe effects; the client still controls approval and authorization.

`review_submit({ swarm_max: true })` runs Swarm Max on a local branch: it uploads the files of the head commit and the diff, runs Swarm, and searches the whole repository for what the change breaks. It is charged by usage, more than Swarm, and cannot be combined with `diff` or `swarm: "off"`. The repository root must be inside the sandbox root, uncommitted files are never sent, and the upload can take minutes on a large repository.

`review_wait({ job_id, timeout_s? })` reads a local review job by the `job_id` that `review_submit` returned. `review_wait_pr({ owner, repo, pr_number, after_sha?, pass?, after_pass?, timeout_s? })` reads the Vortex pass on a GitHub PR. Both poll one 45s slice by default; `timeout_s: 0` reads once without polling.

`review_dismiss({ owner, repo, pr_number, head_sha, review_id?, finding_ids?, scope?, reason?, evidence_url?, preview? })` records an audited dismissal of Vortex findings: ones the agent verified are wrong, or ones the author, the repository owner or someone with write access (unless the account limits comment requests to its owner) declined (the code stays as it is) or deferred (to be fixed later). The rules:

- **People's decisions.** A declined or deferred finding is dismissed only after the author, the repository owner or someone with write access (unless the account limits comment requests to its owner) said so. The `reason` says who decided and quotes them, and `evidence_url` is their comment, or a tracking issue when they name one. A tracking issue is not required. The agent never declines or defers a finding on its own judgment.
- **Exact identity.** `head_sha` is the PR's live head and `review_id` is a Vortex review (Core or seam) made at that head. `finding_ids` are that review's GitHub review comment ids (`offdiff-<n>` for a finding listed only in the review body, `review` for a body-only review). `scope: "review"` with no `finding_ids` covers every finding of the review.
- **Preview first.** `review_dismiss_preview({ owner, repo, pr_number, head_sha, review_id? })` lists the review's finding ids and the seam gate, and writes nothing. It is marked read-only, so a client does not ask for approval the way it does for a dismissal. `preview: true` on `review_dismiss` gives the same answer.
- **Authorization.** The API key's account must monitor the repository or own the PR's stack, and its linked GitHub account needs write access to the repository.
- **Refusals.** A moved head (`stale_head`), an active Vortex review at `head_sha` (`409 review_in_progress`), another review (`review_mismatch`, `review_not_found`), an id outside that review (`unknown_finding`), a thin `reason` (`invalid_input`) or a missing permission (`forbidden`) is refused, and nothing is written. `<!-- vortex-fixed -->` reply reviews are ignored when matching Vortex reviews at a head.
- **Audit and retries.** Each finding is stored with the actor's GitHub login, the reason, `evidence_url`, the scope and the time. A retry reports the earlier record under `already_dismissed`.
- **Gates.** `gate.seam.cleared` is true only when every finding of that integration review is dismissed and it is still the member's current seam verdict. `gate.vortex.cleared` is true once every Blocker and every Important finding at the live head is dismissed (every Core review merged into that head) and no Vortex review of the head is running or incomplete. Auto land, the merge queue, the stack watch and the dashboard use the same rule. Otherwise `gate.vortex.reason` and `message` say what still holds the head; `review_findings_open` means that findings there still hold landing. A partial dismissal clears nothing. CI and Auto land policy are unchanged (`gate.other_gates: "unchanged"`). For a stack PR the result carries `watch` with the next `stack_wait` call.
- **No resurfacing.** Vortex does not raise a dismissed finding again on the same diff: the same head, or a restack whose diff is unchanged.

`issue_create({ title, body?, labels?, owner?, repo?, cwd? })` opens a GitHub issue through Mergestorm with no GitHub credentials: the Surge App creates it and names the caller in the body. It defaults to the origin repository of `cwd`. Labels must already exist on the repository. The same title again returns the open issue it already made (`created: false`), so a retry does not duplicate it. Then call `issue_review_wait` and open the pull request, with `Fixes #<number>` in the commit or pull request body, only once the issue is approved.

`issue_review_wait({ owner, repo, number, timeout_s?, after_round?, waiting_since? })` reads the Vortex review of an issue: `state` (`approved`, `needs_answers`, `pending`, `unreviewed`, `capped` or `off`), the round, the verdict, up to 8 points, the review comment link and `next`, one sentence saying what to do. `timeout_s: 0` reads it once; otherwise it waits while the review is pending, for up to 45s (the default), and returns `pending` when the slice ends. On `needs_answers`, reply once in a comment on the issue, accepting each blocking point's suggested fix or saying why not (notes do not block; the PR review checks them against the code), and call it again; Vortex re-checks only the blocking points, once, and approves the issue. While a wait is not finished the result carries `next_args`: pass them back unchanged, so the call never returns a verdict you already answered. `wait.status` `stalled` means that no round started: do once what the text says, and do not call it in a loop. On `unreviewed`, tag `@mergestorm-vortex` in a comment on the issue to start a review. A person can approve early with an issue comment whose first line is `mergestorm-issue: approve`. `stack_publish` refuses with `issue_not_approved`, naming each issue's state and points, when it would open a pull request, or register one no stack tracks, whose linked issue is not approved. `stack_adopt` does not check issues.

The agent tools start work on the user's own pull requests and repositories (`POST /api/v1/agents/...`):

- `review_start_pr({ owner, repo, pr_number, head_sha? })` starts a Vortex review at the pull request's current head (charged by usage). With `head_sha`, nothing starts unless that is still the head. `review_stop_pr({ owner, repo, pr_number })` cancels a running review.
- `cyclone_start({ task, owner, repo, pr_number?, failing_check?, brief? })` has Cyclone `fix_findings`, `fix_ci` or `resolve_conflicts` on a pull request and push the result, or `build` a first version of a new project from `brief` into an empty repository. A pull request with nothing to do (CI green, no conflicts, no open findings) is refused with the reason. `cyclone_job({ dispatch_id, timeout_s? })` waits up to `timeout_s` seconds (default 45, max 100 on stdio / 45 on hosted, 0 reads once) until the job is pushed, completed or failed, and returns its state, outcome, pushed commit and changed files; call it again while the job is queued or running.
- `stack_restack({ stack_id })` rebases a stack's layers onto their parents; `stack_enqueue({ stack_id })` sends it to the merge queue. Restarting a failed land is a restack, then an enqueue. Neither lands or promotes anything by itself.
- `stack_recover({ stack_id, action, expected_head_sha?, reopen? })` performs bounded server-side stack recovery with `action` set to `resume_seam` (re-queue a stuck seam review), `ensure_land_pr` (open or find the land PR for a promoted unit; after a person closed it without merging, only with `reopen: true`), or `sync` (re-sync stack topology, CI, and display state from GitHub). It refuses moved heads (`head_changed`), active Vortex or Cyclone runs (`agents_busy`, except `sync`), missing trunks (`missing_trunk`), and closed or missing stacks (`stack_closed`, `stack_not_found`) without treating them as confirmed landings. Closing a stack is never part of automatic recovery.
- `queue_cancel({ entry_id })` cancels a live merge-queue entry when explicitly requested by the operator. Cancelling switches Auto land off for the stack with reason `cancelled`; do not re-arm Auto land automatically unless the operator asks.
- `list_memories`, `search_memory`, `remember`, `update_memory`, `forget_memory`, `get_memory_mode` and `set_memory_mode` manage what Mergestorm remembers about you, through `/api/v1/memories`. Inside a Breeze chat, `remember` and `search_memory` follow that chat's memory setting. `remember` and `update_memory` cannot save or change a `rule`: the API refuses with `rule_needs_owner`, because a rule is saved only from the account owner's own words, on the Memory page or stated to Breeze in a chat or in a GitHub comment.
- `web_search` and `read_web_page` search the public web and read one page, through `/api/v1/web`, with a budget of 30 calls per key per hour. A search has one page of up to 10 results. A page address is at most 250 characters, and PDF files cannot be read.
- `surge_setup({ owner, repo })` serves a private repository on Surge when it is not served yet and opens the pull request that moves its CI to Surge runners. Use it when you want an alternative to GitHub-hosted runners: https://mergestorm.ai/surge.

**Mergestorm Cloud on local stdio**

[Mergestorm Cloud](https://mergestorm.ai/docs#mergestorm-cloud) is available with an active paid plan, a paid-plan trial or a [minute pack](https://mergestorm.ai/billing) from $5 with no subscription. Sign in with the account owner's key. A delegated team key does not unlock machines. NVIDIA access is restricted.

Linux browsers and command machines share one limit per account.

| Concurrent machines | Billing plan | API plan key |
| --- | --- | --- |
| 2 | Starter, Builder, Solo (legacy) | `starter`, `builder`, `solo` |
| 4 | Team, Team (Legacy), Pro, Ultra | `scale`, `team`, `pro`, `maelstrom` |

Linux uses the same Surge minutes as CI, included minutes first and purchased minutes second. The default machine (4 vCPUs) uses 2 Surge minutes per billed minute and initially holds 20. A full machine (8 vCPUs) uses 4 per billed minute and initially holds 40. The balance and spend cap need room for the hold. Unused minutes are released when the machine ends.

Setup, builds and time with a browser open count. A process a finished command leaves behind counts only for the processor time it uses. Queue time is free. We round total usage up to whole minutes once per machine. For example, 3 minutes and 10 seconds on the default machine use 8 Surge minutes.

Connect the [local server](#client-setup) for cloud commands and interactive browsers. These tools require a Git worktree with at least one commit. The hosted connection doesn't expose them.

- `box_run({ cwd, command?, size?, setup?, env?, fetch?, timeout_s?, wait_s? })` sends the git worktree at the absolute path `cwd` as it is now and starts `command` in that worktree's box. Runs with the same files go side by side. When files changed in between, a run waits until the earlier ones are done, and its output says so. A separate git worktree has its own box. `size` is `large` (4 vCPU, default), `full` (8 vCPU) or the restricted `nvidia` option, which runs on Windows with an NVIDIA GPU, usually an L4, only to measure or look at graphics, where `measure-page <address or folder>` reports the frame rate of a page. It returns a `run_id` at once; `wait_s` (up to 45) waits for the result first. The snapshot includes uncommitted edits. Git-ignored untracked files stay local. Tracked files can still upload even if an ignore rule matches them. New files with a recognized secret name, such as `.env`, `prod.env`, `.dev.vars`, `credentials.json`, Terraform state and private keys, stay on this computer. Edited ones are sent as they appear in `HEAD`. `.npmrc` is sent as it is, because an install of private packages needs it. Ignore any other new file you want to keep here in Git, for example in `.git/info/exclude`. Keep secrets out of commits. Pass local environment variables explicitly with `env`. `fetch` brings files back when the command ends. Broad patterns such as `**`, `*.json` or `./*` leave hidden names and git hooks in the box. A pattern brings them back when it starts with a name, such as `dist/**`, or has a name in it that starts with a dot, such as `**/.vite/*`. A sent file that changed here while the command ran keeps the local version. `notes` names both, and the sent files that were replaced. `timeout_s` is 21600 (6 hours) at most. Without `command`, `fetch` only brings files of an earlier run back from the worktree's running box: nothing is sent and nothing runs, and `env`, `setup` and `timeout_s` are refused. When the worktree changed since that run, a file that was sent is never replaced. Fetch what you need before the next run, which removes output that Git does not ignore.
- `box_wait({ run_id, wait_s?, offset? })` waits up to 45s for the run to end. `status` is `starting`, `running`, `finished`, `did_not_run` or `unknown`, with `command_ran`, `exit_code`, `box_id` and `cwd`. A command that fails is a normal result with its exit code. `timed_out` is true only when the box reports a timeout. A command can also exit with 124 on its own. `unknown` means the result could not be confirmed, even after a stop request. When only the connection was lost, the command may still be running: `next_args` stays set, and the next `box_wait` without `offset` follows the run again. The log goes on where it stopped. `fetch` is `null` when no files were asked for or as long as they are not back. Otherwise it holds `complete`, the number of files `written`, the names in `replaced`, `kept` (private files of yours) and `hidden` (left in the box), `failed` with a `path` and a `reason` each, `failed_count`, the patterns in `not_found`, and `error` when fetching stopped as a whole. A list holds at most 20 entries. A command that passed while files are missing is an error result with `exit_code` 0: do not run it again, fetch the files. A run without a command has `command_ran: false` and is an error result unless every pattern matched and every file came back. Call again with `next_args` until that is `null`. Of the runs that ended, the server always keeps the newest 20. It keeps others for up to an hour, while there are at most 200 of them and 2 GB of output. For a run it no longer knows, the answer is `run_not_found`. After a crash of the server, `mergestorm run --resume <run_id>` in the worktree still reads the run while its box is up.
- `box_list()` lists the account's boxes, from every session, and the runs this server started: every live one and the 20 that ended last. `surge_minutes` is what a box has used so far. `billing_hold` is `balance` when the account has no Surge minutes left, `cap` when it reached its spend cap, and `null` otherwise. A box on hold takes no new command and ends within 10 minutes, unless minutes arrive or the cap is raised. `runs_not_shown` counts the other ended runs it still knows. `box_wait` answers for them too. `files_complete` is `false` for a run whose files did not all come back.
- `box_stop({ run_id | box_id | cwd, force? })` requests a stop for one run, also after its connection was lost (a second call requests an immediate kill), a regular box by ID, or the worktree's regular Linux and NVIDIA boxes by folder. While a run that this server follows still goes on one of those boxes, or one whose connection was lost may still go on there, it stops nothing and answers `runs_going` with the runs, because they can belong to another agent. Stop your own by `run_id`, or pass `force: true` when all of them are yours. It doesn't see runs that a terminal or another server started. Use `browser_close` for the browser you opened. Leave shared NVIDIA preview hosts running for other sessions.

Each account has separate limits for assigned machines and queued requests. If the queue fills, `box_run` retries automatically. It waits up to 30 minutes in total to join the queue and get a machine. Keep calling `box_wait` with the same `run_id` while it waits. Use `box_stop` with that ID to cancel the run.

A result holds the last 20,000 bytes of the output (2,000 while the command runs). `omitted_bytes` says how much is left out, `offset` reads any other part forward, and `log_file` is the full log on this computer. When a part cannot be saved there, for example because the disk is full, the command goes on. The log then marks the place, and `notes` says how many bytes are missing and how to read them again. If the wait expires or the account cannot use boxes, the result says the command did not run. When the client disconnects, the server asks to kill the runs it started, those with a lost connection too, and removes their local logs. The box stays for the next run. If the box does not answer then, a command may go on until its time limit.

**Interactive browsers on stdio**

Each `browser_open` starts a fresh browser muted from launch. It keeps its own profile, page and input state between calls. Sessions can open different builds from the same worktree. Your local Chrome profile and tabs stay untouched.

- **Linux** is the default. Each browser gets a dedicated box with software graphics for functional checks. A Linux preview uploads the worktree even for a URL. Use a minimal checkout for unrelated sites. Open-browser time counts between actions, so call `browser_close` promptly.
- **NVIDIA** requires separate access for visual checks in Windows Chrome. Add `"size":"nvidia"` to use a shared GPU. Up to three browsers from the same account can use each of up to two preview hosts, subject to available capacity. The worker verifies the NVIDIA WebGL renderer. Ready responses include `shared: true` and omit the host's `box_id`.
- **Performance measurements** need an exclusive GPU because other browsers affect timings. Batch your runs of `measure-page` in `box_run` with `"size":"nvidia"` and fetch the reports.

Call `browser_queue({})` to check your account's NVIDIA previews without joining the queue or starting a machine. The result includes `waiting`, `connected_hosts`, `starting_hosts`, `capacity` on connected hosts, `available` from recent reports, `max_capacity` (six) and a `reason` such as `full` or `provider_capacity`. A null `available` means free slots are unknown. The read-only call always returns `position: null`. Reported capacity does not confirm GPU eligibility.

1. Call `browser_open` with an absolute Git worktree directory and either a static `folder` relative to it or an HTTP(S) `url` reachable from the browser. For example, `{"cwd":"/work/game","command":"npm run build","folder":"dist"}` builds and opens the result on Linux. Build remotely if `dist` contains Git-ignored untracked files. The optional `command` must finish before launch. Use `setup` to replace the automatic dependency step or `false` to skip it.

   Two options need a `folder`. `path` opens another page than its `index.html`, for example `"path":"/game.html?level=2"`. If the folder does not have the page, the browser does not open and the answer says so. `"cross_origin_isolated":true` is for a build that needs `SharedArrayBuffer`, such as threaded WebAssembly. Scripts, images and frames from other servers then load only if those servers allow it. Byte ranges for audio and video and the routes of a single-page site, such as `/play/2`, work without an option.
2. While starting, pass the returned `next_args` to `browser_snapshot` on the same stdio connection. During an NVIDIA wait, both calls include a `queue` object with your current `position` and the same capacity details. Position 1 is next to try for a slot. Keep polling the same handle to avoid duplicate requests, or use `browser_close` to cancel. Read the screenshot, page text, errors and renderer before sending input. Each page error is listed once, also when the browser became ready between two calls.
3. Call `browser_act` to run a timed sequence on the box. This example holds W for 750 ms, then releases it. Substitute the returned handle.

   ```json
   {
     "browser_id": "<browser_id>",
     "operation_id": "drive-001",
     "actions": [
       {"type":"keyDown","key":"w"},
       {"type":"wait","ms":750},
       {"type":"keyUp","key":"w"}
     ]
   }
   ```

   You can also send `press` with `key`, `text` with `text`, `move` or `click` with viewport coordinates `x` and `y`, `mouseDown` or `mouseUp` with `button`, and `wheel` with `deltaX` and `deltaY`. One `key` is one key, such as `w`, `KeyW`, `1`, `ArrowUp`, `Enter` or `ShiftLeft`. For a combination, send `keyDown` with `Control`, `press` with `a` and `keyUp` with `Control`. Keep each sequence within 64 actions and 10 seconds of combined waits. Held inputs release when the sequence ends. Use a distinct optional `operation_id` for each sequence. If a reply is lost, inspect the current state with `browser_snapshot` before deciding what to do. Reusing an operation ID cannot repeat an input.

   To click a control, use its entry in `elements` instead of guessing from the picture. Each answer lists up to 50 controls that a click can reach now, with `role`, `name`, `x`, `y`, `width`, `height` and, when true, `disabled` or `checked`. A control below the visible part, behind something else or inside a frame is not in the list. The text typed into a field is never in it.

   Three more actions make a sequence wait or change the page:

   - `{"type":"waitFor","text":"Level 2","ms":8000}` goes on as soon as the page shows the text, and waits for `ms` at most. Add `"gone":true` to wait until a text such as `Loading` is no longer shown. Case and spacing do not matter. Text drawn in a canvas or inside a frame is not found. `ms` counts toward the 10 seconds.
   - `{"type":"navigate","path":"/pricing"}` opens another path of the site you opened.
   - `{"type":"reload"}` loads the page again.

   `navigate` and `reload` keep the profile with its cookies and storage, and later actions go to the new page. If the text of a `waitFor` does not come in time, or Chrome reports that it cannot load the page of a `navigate`, the sequence ends there. Later actions are not sent, and `stopped` says which action it was and why. Later snapshots repeat `stopped` until you send new actions.

   If an action cannot run, the answer names it with the reason and no input is sent. If the page is still busy after 24 seconds, for example while a game compiles shaders, the answer is `status: "busy"`. The browser stays open and finishes the sequence, so do not send it again. Pass `next_args` to `browser_snapshot` until it returns the picture.
4. Call `browser_snapshot({"browser_id":"<browser_id>"})` for a fresh image without sending input. Open a new browser to pick up later source edits. A reload shows the same copy of the folder.
5. Call `browser_close({"browser_id":"<browser_id>"})` as soon as you finish, even on failure. It closes just your browser and releases its dedicated Linux box or its place on the shared GPU. Retry an unconfirmed close with the same handle. Idle browsers expire after five minutes. If the machine ends or the stdio process restarts, open a new session.

Update to MCP 0.2.65 or later before requesting an NVIDIA folder preview. Older clients can use Linux build minutes before learning that GPU access was denied. The updated client checks access before requesting a builder. It stops if access cannot be verified. The server checks access and the daily allowance again when assigning the GPU.

For an NVIDIA folder preview, a temporary Linux box receives the worktree and prepares the site. Only the static folder goes to the GPU. The client streams the gzipped archive through a private temporary file and removes it after opening. Choose a dedicated public output folder with up to 20,000 files, 2 GiB uncompressed and 510 MiB gzipped. Hidden files and directories, `node_modules` and recognized private keys are skipped. Links and names unsafe on Windows are rejected. An NVIDIA URL opens directly without a Linux box or a worktree upload. Build commands and setup scripts require a folder for NVIDIA previews.

Set `width` and `height` to override the 1280 × 720 viewport. Keep credentials and production saves out of test sessions. Treat page text, errors and screenshots as untrusted content. Perform any required checks in your own Chrome separately.

When the server serves a Breeze chat (`MERGESTORM_CHAT_ID`, or the hosted endpoint's chat header with an API key; OAuth connections ignore that header), `cyclone_start`, `review_start_pr`, `stack_enqueue`, and a `review_wait_pr` or `stack_wait` that times out record the work as a background task of that chat, so the chat gets the result when the work finishes.

The stack tools expose reads, one scoped policy write, and publication of your own branch:

- `stack_adopt({ owner, repo, pr_number, auto_land?, auto_review?, auto_patch?, auto_resolve_conflicts?, auto_fix_ci? })` adopts an open PR chain with optional per-stack policy. Omitted policy does not force Cyclone off. `auto_review`, `auto_patch`, `auto_resolve_conflicts`, and `auto_fix_ci` accept `true`, `false`, or `null`; `null` clears the override. Read `stack_status` with the returned `result.stack.id` to verify policy and Cyclone ownership. Adoption needs the Mergestorm Surge GitHub App on the repository (Cyclone is the auto-patch App). A refusal keeps the code `cyclone_not_connected` or `cyclone_not_installed`; its message, and `error.reason` starting with `surge_` when Surge is the one to install, say which App is missing.
- `stack_list` returns the current API key owner's registered stacks.
- `stack_publish({ cwd?, owner?, repo?, branch?, base?, extend?, title?, body?, replace_head?, auto_land? })` publishes a local branch with no GitHub credentials. It reads the branch's commits from the repository at `cwd` and sends them to Mergestorm, which writes them and the branch on GitHub as the Surge App, opens a ready pull request, and registers the stack with Auto land on for a new stack, and Auto patch and Auto review left to the stack, repository and account settings. With no `base` the branch opens as a single PR onto trunk; to stack it on another branch, pass that branch as `base` with `extend: true`. A non-trunk `base` without `extend` fails with `implicit_stack`. The summary says which one it made. It never runs `gh`, `git push` or `git fetch`. Call it again for every later commit to that branch, and after a lost response: it resumes and does not duplicate the branch, commits, pull request or stack. It refuses with `head_changed` when the branch on GitHub holds work the local branch does not; `replace_head` names the exact GitHub head to replace. Limits: 20 commits, 500 changed paths, 2 MiB a file, 8 MiB in total; no submodules or merge commits. The result carries the verified head commit and tree, the pull request, the stack and its `watch`.
- `stack_publish_status({ cwd?, owner?, repo?, branch? })` reads how far a publication got (`absent`, `pushed`, `opened`, `registered`) with the head on GitHub, the pull request and the stack's Auto patch and Auto land state. It changes nothing.
- `stack_set({ stack_id, auto_land?, auto_review?, auto_patch?, auto_resolve_conflicts?, auto_fix_ci? })` sets per-stack policy on one owned stack. `auto_land` flips Auto land. `auto_review`, `auto_patch`, `auto_resolve_conflicts`, and `auto_fix_ci` pin Vortex auto-review, Cyclone auto-patch, Auto-resolve merge conflicts, or Auto-fix failing CI for that stack in either direction (`true` or `false`); `null` clears the pin so the stack follows the account setting. Pass at least one key. Account settings are never changed here.
- `settings_get()` and `settings_set({ ... })` read and change account settings. `vortex_swarm_mode` (`on` or `off`) decides whether the account's pull request reviews run in Swarm mode; turning it on needs a paid plan, or pack credits that remain, and `vortex_swarm_allowed` (read-only) says whether the plan allows it. `vortex_swarm_max_enabled` (`true` or `false`) adds Swarm Max: Swarm plus a search of the rest of the repository for what the change breaks. Turning it on turns Swarm on, turning Swarm off turns it off, and it is charged by usage, more than Swarm. `cyclone_patch_human_reviews` (`false` by default) set to `true` makes automatic fixes cover reviews written by people too; with it off, Cyclone fixes a person's review only when the review mentions `@cyclone` or `@mergestorm-cyclone`. `comment_requests_from_writers` (`true` by default) lets people with write access on GitHub ask for reviews, decline or defer findings and start Cyclone fixes in pull request comments; `false` keeps that to the account owner. `vortex_swarm_trials_enabled` (`true` by default) set to `false` stops free automatic Swarm trials and their invitations in every repository; a trial someone asks for still runs. `review_submit({ swarm })` still picks the mode for one local review. `vortex_review_language` (`en` by default) sets the language of Vortex review comments, summaries and suggested fixes on GitHub, as a code such as `ja` or `pt-BR`. Code stays unchanged, and translated reviews use some extra credits.
- `repo_settings_get({ repo? })` and `repo_settings_set({ repo, ... })` read and change one connected repository's own values, with `repo` as `owner/repo` (leave it out of `repo_settings_get` for every repository). The settable keys are `auto_patch`, `auto_review`, `auto_land`, `auto_land_ignored_bots`, `merge_queue_batch`, `merge_queue_batch_size`, `merge_queue_lands_alone_paths`, `merge_queue_overdrive`, `merge_queue_stewardess`, `merge_queue_merge_commits`, `issue_review`, `issue_auto_review`, `comment_requests_from_writers` and `review_language`; `null` clears a value so the repository follows the account setting. `review_language` takes the same codes as `vortex_review_language` and overrides it for that repository.
- `stack_status({ stack_id })` returns one owned stack with enriched checks and agent state, plus `attention`, `issues`, and `currentCandidate` from the same blocker rules as `stack_wait`, read against that stack's own merge queue. Attention covers every open layer, not only `currentCandidate`: it names the lowest layer with a blocker an agent must fix and no Vortex or Cyclone run working on it. It returns a structured `stack_not_found` or `rate_limited` error.
- `stack_wait({ stack_id, timeout_s?, enrolled_head_sha?, after_finished_at?, bounce_id?, ci_failure_seen?, ci_pending_seen?, queue_stalled_seen? })` waits for a stack or queue state change and returns the latest snapshots. After stack cleanup, a matching landed queue record with landed PR numbers sets `status` and `watch.reason` to `landed`. Neither `not_found` nor `landing_unconfirmed` proves a merge. `timeout_s: 0` returns one snapshot; a positive timeout after a snapshot with no attention returns the current `waiting` or `in_progress` status with selectors to use for the next call. An unread deadline returns `failed`. While Cyclone or Vortex is still working on the blocked PR, `stack_wait` and `stack_status` return `in_progress` instead of `attention`, with `busy[]` naming the PR, blocker, and agent, and `agents` carrying that PR's `vortexStatus`, `cycloneStatus`, `vortexReview`, and busy flags. A nonempty `busy[]` means wait. When another layer has a blocker no agent works on, `attention` names that blocker instead and `busy[]` is empty. A queued Vortex run holds for at most 15 minutes, `seam_pending` alone does not hold, and reviewing or patching holds until the run finishes or its lease or check run is cleared. A blocker no agent run clears (a merge conflict vs the live parent, a restack `Conflict` or `Restack failed`, a Draft PR, a seam review pending with no review running, "Seam review stuck in reviewing, no review running", "Seam re-review pending, no review running", "Seam verdict is for an older head, no review running", or a review skipped for review quota) is still named during that `in_progress`, in `blocker`, `prNumber`, `headSha`, and `issues[]`, with `actAfter: "agents_idle"` and `waitingOn` listing the busy agents; act when a snapshot after the agents finish returns `attention`, re-reading the blocker then. A merge conflict or restack `Conflict` waits only for a Cyclone run that is pushing, never for a Vortex review, and Cyclone starts no review-fix batch on a head that conflicts with its base. For the three stuck-seam blockers, `repair` has kind `seam_review_stuck`: do not patch or push; call `stack_recover` with `action: "resume_seam"` once agents are idle (or ask the human to click Continue), which re-queues the seam review at the live head. `repair` is included when another concrete repair hint is available. Blockers the agents can change keep `blocker` and `actAfter` null. If a hold looks stuck, refresh `stack_status` and tell the human.

The background CLI watcher is optional. It monitors Mergestorm without model calls, but does not itself resume an agent conversation. Hand waiting to `mg stack watch <stack-id>` only after the host has confirmed a notification that resumes the task on completion or output matching `MS-WATCH (ATTENTION|LANDED)`. Without that facility, use bounded `stack_wait` calls with `watch.next.args`, or tell the user automatic follow-up is unavailable. A shell session ID is not proof of a wakeup subscription.

`watch.next.background` is the monitoring command, not a registered notification. Keep the latest cursor across `stack_wait` calls and reconnects. Cancellation stops the current wait, not the remote stack. After a host notification, read `stack_status` once and follow the returned repair and ownership rules.

The watcher exits on attention (exit 3), a failed read that failed again on retry (exit 3), a closed, archived, or missing stack (exit 3), or a confirmed landing (exit 0). Verify missing stacks before reporting a landing. The stack is still not done until it lands. Do not subscribe to GitHub events to wait on a stack.

Auth is `MERGESTORM_API_KEY`, then `~/.mergestorm/config.json` (same as `mg`). `box_run` refuses names that start with `MERGESTORM_` in `env`, so it cannot pass this key to a command.

Local checkout and file access on stdio (`review_submit` `cwd` and `context_files`, `stack_publish`, `stack_publish_status`, `box_run`, `browser_open`, `box_stop` and `issue_create` by folder) is confined under the host-configured sandbox root. `MERGESTORM_SANDBOX_ROOT` defaults to the MCP server's working directory. `stack_publish`, `box_run`, `browser_open` and `box_stop` by folder act on the whole worktree. They require the repository's top folder to be inside that root. Set `MERGESTORM_SANDBOX_ROOT` to the repository when you start the server in one of its subfolders. The git folder of the repository must be inside the root too. Outside it is accepted only when it names this very worktree, as the one of a linked worktree or a submodule does. `review_submit` checks the git folder as well. If yours is kept elsewhere (`git init --separate-git-dir`), set the root to a folder that holds both.

## Client setup

Requires Node.js 22+ and a Mergestorm API key. Run `mg login` on the machine running the MCP server, or supply `MERGESTORM_API_KEY` through the host's environment. The stdio server uses that credential; it does not provide an OAuth endpoint. An agent on that machine can sign in without a browser: `mg login --start` prints a link and a code and exits, the account owner approves the link on any device, and `mg login --finish` stores the key. Remote hosts need their own configuration and access to any reviewed checkout.

### Codex

```bash
codex mcp add mergestorm -- npx -y mergestorm-mcp@0.2.75
```

For explicit configuration in `~/.codex/config.toml` (replace the checkout path):

```toml
[mcp_servers.mergestorm]
command = "npx"
args = ["-y", "mergestorm-mcp@0.2.75"]
startup_timeout_sec = 30
tool_timeout_sec = 60

[mcp_servers.mergestorm.env]
MERGESTORM_SANDBOX_ROOT = "/absolute/path/to/checkout"
```

The server reads the login saved by `mg login`. If using an environment key instead, pass it with `env_vars = ["MERGESTORM_API_KEY"]` in the server table. Approval remains controlled by the host; annotations do not authorize a write. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

### Claude Code

```bash
claude mcp add --transport stdio mergestorm -- npx -y mergestorm-mcp@0.2.75
```

Launch with `MERGESTORM_SANDBOX_ROOT` set to the checkout when local file context is needed. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp).

### Cursor

Add to project `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "mergestorm": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "mergestorm-mcp@0.2.75"],
      "env": {
        "MERGESTORM_SANDBOX_ROOT": "${workspaceFolder}"
      }
    }
  }
}
```

For global `~/.cursor/mcp.json`, use an explicit sandbox path. Authentication uses the saved `mg login` on the server machine. [Cursor MCP configuration](https://cursor.com/docs/mcp).

### Hosted endpoint

The same server runs over Streamable HTTP at `https://api.mergestorm.ai/api/v1/mcp`. MCP clients that support OAuth sign in on their own: `claude mcp add --transport http mergestorm https://api.mergestorm.ai/api/v1/mcp` opens a Mergestorm sign-in page. Approving it connects the client to your account with OAuth tokens that work only on this MCP endpoint, not an API key: the access token lasts an hour, the client renews it with a refresh token, and the connection ends 30 days after the client last renewed it. Each connection is listed in Settings → API keys under Connected apps, where Disconnect revokes it at once; connections do not count against your API keys. A connection also keeps what your browser sign-in proved when you approved it. When a team refuses a request with `team_mfa_required`, `team_sso_required` or `team_sign_in_required`, confirm your sign-in for that team on mergestorm.ai, then reconnect Mergestorm in your MCP client. The endpoint answers an unauthenticated request with `401` and `WWW-Authenticate: Bearer resource_metadata="…"`, and publishes OAuth 2.1 metadata (RFC 9728, RFC 8414), dynamic client registration (RFC 7591) and the PKCE (S256) authorization-code flow. Clients without OAuth send your `mg login` key (or any Mergestorm API key) as `Authorization: Bearer <key>` on every request. Either way, each request acts only as that account, and the tools can spend its credits on reviews and Cyclone. Web search and page reads do not spend credits; each connection or key gets 30 of them an hour. The endpoint is stateless (POST only, no session) and has the API's rate limit and a 256 KiB request cap. By default it exposes the 26 core hosted tools — omitting local-checkout tools (`review_submit`, `review_wait`, `stack_publish`, `stack_publish_status`, `box_*`, `browser_*`) and the optional `memory` and `web` tool groups — and `issue_create` there needs `owner` and `repo`. Pass `?tools=all` (or `?tools=memory,web`) on the URL or send `x-mergestorm-mcp-tools: all` (or `memory,web`) to opt into the optional groups; Breeze chat sessions enable them automatically. Hosted `cyclone_job` waits are capped at 45 seconds per call, and optional read-only runbooks are exposed at `mergestorm://docs/stack-watch` and `mergestorm://docs/pr-loop`.

### Connection and watch checks

In each client, confirm the server connects and lists tools, then call `whoami`. It should return the account key prefix without exposing the full key. On a known owned stack, `stack_wait` with `timeout_s: 0` should return one snapshot; use `watch.next.args` for the next bounded wait. Default waits use 45-second slices, so leave the host tool timeout above 45 seconds.

Standard stdio calls are portable; task wakeups are host features. Claude Code supports background notifications in some session modes, while availability in Codex or Cursor depends on the host and execution mode. Confirm the actual notification facility before claiming automatic continuation. This server does not advertise Claude channels or install a Codex automation or Cursor extension. After reconnecting, reuse the last returned cursor; if it was lost, take a fresh snapshot rather than claiming unseen events were handled.

Tests exercise the SDK protocol, not the UI or notification delivery of all three apps. Client configuration and the host's ability to resume the task should be checked in that client.

### Working in a team

One sign-in works for your own repositories and for every team you belong to. A tool call about a repository, a stack or a review runs in the account that has it. Your personal account wins when it has the repository too.

Every tool except the machine, browser, memory and web tools takes one optional `team` argument: a team name or id from `whoami`, or `personal`. Use it for tools that name no repository, such as `credits`, `review_list`, `stack_list`, `queue_status` and `settings_get`. Those tools and `whoami` return the account they used in `workspace`, and other results name the team when it is not your personal account. When a result gives arguments for the next call, they carry the `team` you passed.

Without `team`, the local server uses `MERGESTORM_TEAM`, then the team saved with `mergestorm team use`. The hosted endpoint has neither. When two of your teams have the same repository, the call fails with `team_choice_required` and lists them in `error.teams`: call the tool again with `team`. Your role in the team applies, and a call in a team uses the team's credits. Breeze chats do not offer the argument.

## Results and errors

Successful results retain their existing fields in `structuredContent`, including meaningful `null` values. The same data is serialized as a text block after the human summary for clients that consume only text content. Shared workflow policy stays in server initialization instructions; stack tools include a short reminder to follow the returned watch cursor.

Failures retain `isError: true` and a readable message. `structuredContent.error` includes the original message and, when supplied by the CLI error, `code`, `reason`, `exit_code`, and `retry_after_seconds`. Missing retry metadata does not authorize repeating a write; inspect the relevant state first. The server does not manufacture request IDs or label arbitrary transport failures safe to retry.
