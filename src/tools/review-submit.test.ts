import { REVIEW_JOB_ENVELOPE_SCHEMA } from "mergestorm/client";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync,cpSync,mkdirSync,mkdtempSync,rmSync,writeFileSync } from "node:fs";
import { mkdir,mkdtemp,readdir,rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after,afterEach,describe,test } from "node:test";
import { MCP_PR_WAIT_DEFAULT_S,MCP_WAIT_CEILING_S,reviewSubmit,waitTimeoutMs } from "./review-submit.js";

describe("review-submit", { concurrency: false }, () => {
  const cfg = { apiKey: "msk_test", apiBase: "http://127.0.0.1:9" };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("review_submit without idempotency_key sends the same derived key when the call is repeated", async () => {
    const posts: Record<string, unknown>[] = [];
    globalThis.fetch = async (_url, init) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ job_id: "job-1", status: "queued" }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      });
    };
    const input = { diff: "diff --git a/a.txt b/a.txt\n-one\n+two\n", base: "main" };
    await reviewSubmit(input, cfg);
    await reviewSubmit(input, cfg);
    await reviewSubmit({ ...input, idempotency_key: "caller-key" }, cfg);
    assert.match(String(posts[0]!.idempotency_key), /^mg-auto-[0-9a-f]{64}$/);
    assert.equal(posts[1]!.idempotency_key, posts[0]!.idempotency_key);
    assert.equal(posts[2]!.idempotency_key, "caller-key");
  });
});

describe("review-pr", { concurrency: false }, () => {

  const originalFetch = globalThis.fetch;
  const originalRandom = Math.random;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Math.random = originalRandom;
  });

  test("local and PR review waits default to 45s slices with a 300s ceiling", () => {
    assert.equal(MCP_PR_WAIT_DEFAULT_S, 45);
    assert.equal(waitTimeoutMs(undefined, MCP_PR_WAIT_DEFAULT_S), 45_000);
    assert.equal(waitTimeoutMs(undefined), 45_000);
    assert.equal(MCP_WAIT_CEILING_S, 300);
    assert.equal(waitTimeoutMs(300), 300_000);
    assert.equal(waitTimeoutMs(600), 300_000);
  });
});

describe("review-write", { concurrency: false }, () => {
  const cfg = {
    apiKey: "msk_live_test_mcp_write",
    apiBase: "https://api.example.test",
  };

  let originalFetch: typeof globalThis.fetch | undefined;

  afterEach(() => {
    if (originalFetch) {
      globalThis.fetch = originalFetch;
      originalFetch = undefined;
    }
  });

  const templates = new Map<(repo: string) => void, string>();

  after(() => {
    for (const template of templates.values()) rmSync(template, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd });
  }

  function write(repo: string, files: Record<string, string>): void {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), text);
    }
  }

  function repoWith(branch: string, base: Record<string, string>, change?: (repo: string) => void): (repo: string) => void {
    return (repo) => {
      git(repo, "init", "-q", "--template=", "-b", branch);
      appendFileSync(path.join(repo, ".git/config"), "[core]\n\tcheckStat = minimal\n\ttrustctime = false\n[user]\n\temail = test@example.com\n\tname = Test\n");
      write(repo, base);
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "fixture");
      if (!change) return;
      git(repo, "checkout", "-q", "-b", "feature");
      change(repo);
      git(repo, "commit", "-qam", "change");
    };
  }

  async function copyOfRepo(prefix: string, build: (repo: string) => void): Promise<{ root: string; repo: string }> {
    let template = templates.get(build);
    if (template === undefined) {
      template = mkdtempSync(path.join(os.tmpdir(), "mcp-template-"));
      templates.set(build, template);
      build(template);
    }
    const root = await mkdtemp(path.join(os.tmpdir(), prefix));
    const repo = path.join(root, "repo");
    cpSync(template, repo, { recursive: true, preserveTimestamps: true });
    return { root, repo };
  }

  const changedReadme = repoWith("main", { "README.md": "fixture\n" }, (repo) => write(repo, { "README.md": "fixture\nchanged\n" }));
  const repoWithReviewDiff = (prefix: string) => copyOfRepo(prefix, changedReadme);

  function mockReviewFetch(
    responses: { status: number; body: unknown; raw?: boolean; headers?: Record<string, string> }[],
  ): { calls: () => number; posts: () => unknown[] } {
    originalFetch = globalThis.fetch;
    let n = 0;
    const posts: unknown[] = [];
    globalThis.fetch = async (_url, init) => {
      if (String(init?.method ?? "GET").toUpperCase() === "POST" && init?.body) {
        posts.push(JSON.parse(String(init.body)));
      }
      const r = responses[Math.min(n, responses.length - 1)]!;
      n += 1;
      return new Response(r.raw ? String(r.body) : JSON.stringify(r.body), {
        status: r.status,
        headers: { "Content-Type": "application/json", ...r.headers },
      });
    };
    return { calls: () => n, posts: () => posts };
  }

  describe("review write tools", { concurrency: false }, () => {
    test("review_submit refuses a base or a head that looks like a git option and writes no file", async () => {
      const f = await repoWithReviewDiff("mcp-git-option-");
      process.env.MERGESTORM_SANDBOX_ROOT = f.repo;
      const mock = mockReviewFetch([{ status: 500, body: {} }]);
      try {
        for (const refs of [{ base: "--output=written" }, { base: "main", head: "--output=written" }]) {
          await assert.rejects(reviewSubmit({ cwd: f.repo, ...refs }, cfg), /Could not diff/);
        }
        assert.deepEqual((await readdir(f.repo)).sort(), [".git", "README.md"]);
        assert.equal(mock.calls(), 0);
      } finally {
        await rm(f.root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit with omitted wait returns queued and job_id without polling", async () => {
      const f = await repoWithReviewDiff("mcp-submit-");
      process.env.MERGESTORM_SANDBOX_ROOT = f.root;
      try {
        const mock = mockReviewFetch([
          { status: 202, body: { job_id: "job_s", status: "queued", thread_slug: "local/main" } },
        ]);
        const result = await reviewSubmit(
          { cwd: f.repo, base: "main", context: "focus on auth" },
          cfg,
        );
        assert.equal(result.data.schema, REVIEW_JOB_ENVELOPE_SCHEMA);
        assert.equal(result.data.job_id, "job_s");
        assert.equal(result.data.status, "queued");
        assert.equal(mock.calls(), 1);
        const posted = mock.posts()[0] as {
          base_label: string;
          head_label: string;
          diff: string;
          files: { path: string }[];
          context: string;
          thread: string;
        };
        assert.equal(posted.base_label, "main");
        assert.equal(posted.head_label, "HEAD");
        assert.match(posted.diff, /changed/);
        assert.equal(posted.files[0]?.path, "README.md");
        assert.equal(posted.context, "focus on auth");
        assert.match(posted.thread, /^local\//);
      } finally {
        await rm(f.root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    for (const explicitDiff of [false, true]) {
      test(`review_submit discovers origin/HEAD develop for ${explicitDiff ? "explicit" : "collected"} diff`, async () => {
        const f = await repoWithReviewDiff("mcp-develop-");
        process.env.MERGESTORM_SANDBOX_ROOT = f.root;
        try {
          execFileSync("git", ["branch", "-m", "main", "develop"], { cwd: f.repo });
          execFileSync("git", ["update-ref", "refs/remotes/origin/develop", "develop"], { cwd: f.repo });
          execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"], { cwd: f.repo });
          const mock = mockReviewFetch([{ status: 202, body: { job_id: "job_dev", status: "queued" } }]);
          const result = await reviewSubmit({
            cwd: f.repo,
            ...(explicitDiff ? { diff: "diff --git a/a b/a\n+changed\n" } : {}),
          }, cfg);
          assert.equal(result.data.job_id, "job_dev");
          const posted = mock.posts()[0] as { base_label: string; diff: string };
          assert.equal(posted.base_label, "develop");
          assert.match(posted.diff, /changed/);
          assert.equal(mock.calls(), 1);
        } finally {
          await rm(f.root, { recursive: true, force: true });
          delete process.env.MERGESTORM_SANDBOX_ROOT;
        }
      });
    }

    test("review_submit with swarm_max uploads the repository and submits the checkout", async () => {
      const f = await repoWithReviewDiff("mcp-swarm-max-");
      process.env.MERGESTORM_SANDBOX_ROOT = f.repo;
      originalFetch = globalThis.fetch;
      const posts: Record<string, unknown>[] = [];
      const routes: string[] = [];
      const answers = [
        { status: 200, body: { items: [] } },
        { status: 200, body: { vortex_swarm_allowed: true } },
        { status: 201, body: { checkout_id: "checkout-1" } },
        { status: 202, body: { job_id: "job_max", status: "queued", swarm_max: true } },
      ];
      globalThis.fetch = async (url, init) => {
        routes.push(new URL(String(url)).pathname);
        if (typeof init?.body === "string") posts.push(JSON.parse(init.body));
        const answer = answers.shift()!;
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      };
      try {
        const result = await reviewSubmit({ cwd: f.repo, base: "main", swarm_max: true, thread: "mine", context: "why" }, cfg);
        assert.equal(result.data.job_id, "job_max");
        assert.equal(result.data.swarm_max, true);
        assert.deepEqual(routes, ["/api/v1/reviews", "/api/v1/settings", "/api/v1/reviews/checkouts", "/api/v1/reviews"]);
        assert.equal(posts[0]!.checkout_id, "checkout-1");
        assert.equal(posts[0]!.swarm_max, true);
        assert.equal(posts[0]!.thread, "mine");
        assert.equal(posts[0]!.context, "why");
        assert.equal("diff" in posts[0]!, false);
      } finally {
        await rm(f.root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit refuses swarm_max with a diff, with swarm off and from a folder inside the repository", async () => {
      const f = await repoWithReviewDiff("mcp-swarm-max-usage-");
      const nested = path.join(f.repo, "nested");
      await mkdir(nested);
      const mock = mockReviewFetch([{ status: 500, body: {} }]);
      process.env.MERGESTORM_SANDBOX_ROOT = nested;
      try {
        await assert.rejects(reviewSubmit({ swarm_max: true, diff: "diff" }, cfg), /cannot be combined/);
        await assert.rejects(reviewSubmit({ swarm_max: true, swarm: "off" }, cfg), /cannot be combined/);
        await assert.rejects(reviewSubmit({ cwd: nested, base: "main", swarm_max: true }, cfg), /repository root must be inside/);
        assert.equal(mock.calls(), 0);
      } finally {
        await rm(f.root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit accepts an explicit diff from a non-git cwd", async () => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), "mcp-diff-cwd-"));
      process.env.MERGESTORM_SANDBOX_ROOT = cwd;
      try {
        const mock = mockReviewFetch([
          { status: 202, body: { job_id: "job_diff", status: "queued" } },
        ]);
        const result = await reviewSubmit({ cwd, diff: "diff --git a/a b/a\n+changed\n" }, cfg);
        assert.equal(result.data.job_id, "job_diff");
        const posted = mock.posts()[0] as { base_label: string; diff: string };
        assert.equal(posted.base_label, "main");
        assert.match(posted.diff, /changed/);
        assert.equal(mock.calls(), 1);
      } finally {
        delete process.env.MERGESTORM_SANDBOX_ROOT;
        await rm(cwd, { recursive: true, force: true });
      }
    });

    test("review_submit keeps main no_changes when master has a diff", async () => {
      const f = await repoWithReviewDiff("mcp-main-clean-");
      process.env.MERGESTORM_SANDBOX_ROOT = f.root;
      try {
        execFileSync("git", ["branch", "master", "main"], { cwd: f.repo });
        execFileSync("git", ["branch", "-f", "main", "HEAD"], { cwd: f.repo });
        const mock = mockReviewFetch([{ status: 202, body: { job_id: "unexpected" } }]);
        const result = await reviewSubmit({ cwd: f.repo }, cfg);
        assert.equal(result.data.status, "no_changes");
        assert.equal(mock.calls(), 0);
      } finally {
        await rm(f.root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit auto-collect drops tracked files outside the sandbox root", async () => {
      const { root, repo } = await copyOfRepo(
        "mcp-sandbox-",
        repoWith("main", { "README.md": "fixture\n", "pkg/code.ts": "export const x = 1;\n" }, (changed) =>
          write(changed, { "README.md": "fixture\nsecret\n", "pkg/code.ts": "export const x = 2;\n" }),
        ),
      );
      const sandbox = path.join(repo, "pkg");

      process.env.MERGESTORM_SANDBOX_ROOT = sandbox;
      try {
        const mock = mockReviewFetch([
          { status: 202, body: { job_id: "job_sb", status: "queued", thread_slug: "local/main" } },
        ]);
        const result = await reviewSubmit({ cwd: sandbox, base: "main", wait: false }, cfg);
        assert.equal(result.data.job_id, "job_sb");
        const posted = mock.posts()[0] as { files: { path: string }[]; diff: string };
        assert.deepEqual(
          posted.files.map((f) => f.path),
          ["pkg/code.ts"],
        );
        assert.match(posted.diff, /export const x = 2/);
        assert.doesNotMatch(posted.diff, /secret/);
      } finally {
        await rm(root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit sends nothing of a repository that a .git file in the sandbox points at", async () => {
      const f = await repoWithReviewDiff("mcp-planted-git-");
      const planted = path.join(f.root, "planted");
      write(planted, { ".git": `gitdir: ${path.join(f.repo, ".git")}\n` });
      const mock = mockReviewFetch([{ status: 202, body: { job_id: "unexpected", status: "queued" } }]);
      process.env.MERGESTORM_SANDBOX_ROOT = planted;
      try {
        for (const input of [{}, { swarm_max: true }]) {
          await assert.rejects(reviewSubmit({ cwd: planted, base: "main", ...input }, cfg), /keeps its git data in .*, which is outside the configured sandbox root/);
        }
        assert.equal(mock.calls(), 0);
      } finally {
        await rm(f.root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit reviews a deletion-only branch instead of reporting no_changes", async () => {
      const { root, repo } = await copyOfRepo(
        "mcp-delete-",
        repoWith("main", { "auth.ts": "export const check = true;\n", "keep.ts": "export const keep = 1;\n" }, (changed) => rmSync(path.join(changed, "auth.ts"))),
      );

      process.env.MERGESTORM_SANDBOX_ROOT = root;
      try {
        const mock = mockReviewFetch([
          { status: 202, body: { job_id: "job_del", status: "queued", thread_slug: "local/main" } },
        ]);
        const result = await reviewSubmit({ cwd: repo, base: "main", wait: false }, cfg);
        assert.equal(result.data.job_id, "job_del");
        const posted = mock.posts()[0] as { diff: string; files: { path: string }[] };
        assert.match(posted.diff, /auth\.ts/);
        assert.match(posted.diff, /deleted file mode/);
        assert.ok(
          !posted.files.some((f) => f.path === "auth.ts"),
          "deleted file must not be uploaded for contents",
        );
      } finally {
        await rm(root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit on a clean master-only tree returns no_changes", async () => {
      const { root, repo } = await copyOfRepo("mcp-master-clean-", repoWith("master", { "README.md": "fixture\n" }));

      process.env.MERGESTORM_SANDBOX_ROOT = root;
      try {
        const mock = mockReviewFetch([
          { status: 202, body: { job_id: "job_should_not_post", status: "queued" } },
        ]);
        const result = await reviewSubmit({ cwd: repo, wait: false }, cfg);
        assert.equal(result.data.status, "no_changes");
        assert.equal(mock.calls(), 0);
      } finally {
        await rm(root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit sends swarm on as max, an older normal as max, and drops the retired router and specialists inputs", async () => {
      const f = await repoWithReviewDiff("mcp-swarm-");
      process.env.MERGESTORM_SANDBOX_ROOT = f.root;
      try {
        const mock = mockReviewFetch([
          { status: 202, body: { job_id: "job_swarm", status: "queued", swarm_mode: "max", swarm_models: [] } },
          { status: 202, body: { job_id: "job_plain", status: "queued" } },
          { status: 202, body: { job_id: "job_older", status: "queued" } },
        ]);
        const result = await reviewSubmit(
          {
            cwd: f.repo,
            base: "main",
            wait: false,
            swarm: "on",
            router: "manual",
            specialists: ["governance", "seam"],
          },
          cfg,
        );
        assert.equal(mock.calls(), 1);
        const payload = mock.posts()[0] as Record<string, unknown>;
        assert.equal(payload.swarm, "max");
        assert.equal("router_mode" in payload, false);
        assert.equal("specialists" in payload, false);
        assert.equal(result.data.swarm_mode, "max");
        assert.deepEqual(result.data.swarm_models, []);
        await reviewSubmit({ cwd: f.repo, base: "main", wait: false }, cfg);
        assert.equal("swarm" in (mock.posts()[1] as Record<string, unknown>), false);
        await reviewSubmit({ cwd: f.repo, base: "main", wait: false, swarm: "normal" }, cfg);
        assert.equal((mock.posts()[2] as Record<string, unknown>).swarm, "max");
      } finally {
        await rm(f.root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit returns a structured rate_limited envelope on 429", async () => {
      const f = await repoWithReviewDiff("mcp-rate-limit-");
      process.env.MERGESTORM_SANDBOX_ROOT = f.root;
      try {
        mockReviewFetch([
          {
            status: 429,
            body: {
              error: "too_many_in_flight_jobs",
              retry_after_seconds: 30,
            },
            headers: { "Retry-After": "30" },
          },
        ]);
        const result = await reviewSubmit(
          { cwd: f.repo, base: "main", wait: false },
          cfg,
        );
        assert.equal(result.data.status, "rate_limited");
        assert.equal(result.data.retry_after_seconds, 30);
        assert.match(String(result.data.error), /Wait for a running review/);
      } finally {
        await rm(f.root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit wait timeout returns in_progress and the job id", async () => {
      const f = await repoWithReviewDiff("mcp-timeout-");
      process.env.MERGESTORM_SANDBOX_ROOT = f.root;
      try {
        mockReviewFetch([
          { status: 202, body: { job_id: "job_slow", status: "queued" } },
          { status: 200, body: { job_id: "job_slow", status: "in_progress" } },
        ]);
        const result = await reviewSubmit(
          { cwd: f.repo, base: "main", wait: true, timeout_s: 0.05 },
          cfg,
          { pollIntervalMs: 1 },
        );
        assert.equal(result.data.job_id, "job_slow");
        assert.equal(result.data.status, "in_progress");
        assert.match(String(result.data.error), /Timed out/);
      } finally {
        await rm(f.root, { recursive: true, force: true });
        delete process.env.MERGESTORM_SANDBOX_ROOT;
      }
    });

    test("review_submit with explicit diff rejects cwd outside MERGESTORM_SANDBOX_ROOT before calling API", async () => {
      const sandbox = await mkdtemp(path.join(os.tmpdir(), "mcp-diff-sandbox-"));
      const outside = await mkdtemp(path.join(os.tmpdir(), "mcp-diff-outside-"));
      process.env.MERGESTORM_SANDBOX_ROOT = sandbox;
      try {
        const mock = mockReviewFetch([
          { status: 202, body: { job_id: "job_should_not_post", status: "queued" } },
        ]);
        await assert.rejects(
          () => reviewSubmit({ cwd: outside, diff: "diff --git a/a b/a\n+x\n", wait: false }, cfg),
          /sandbox root/i,
        );
        assert.equal(mock.calls(), 0);
      } finally {
        delete process.env.MERGESTORM_SANDBOX_ROOT;
        await rm(sandbox, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      }
    });
  });
});
