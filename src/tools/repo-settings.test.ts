import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { z } from "zod";
import { CommandError, repoNotConnectedMessage } from "mergestorm/client";
import { repoSettingsGet, repoSettingsPatchFromArgs, repoSettingsSet, repoSettingsSetSchema } from "./repo-settings.js";

const cfg = {
  apiBase: "https://api.example.test",
  apiKey: "msk_live_test_key",
  keySource: "env" as const,
  configPath: "/tmp/mergestorm-test-config.json",
};

const ENTRY = {
  owner: "acme",
  repo: "app",
  auto_patch_enabled: false,
  auto_review_enabled: null,
  auto_land_default: true,
  auto_land_ignored_bots: null,
  merge_queue_batch_enabled: null,
  merge_queue_batch_size: null,
  merge_queue_lands_alone_paths: null,
  merge_queue_overdrive: null,
  merge_queue_stewardess: null,
  merge_queue_merge_commits: null,
  issue_review_enabled: null,
  issue_auto_review_enabled: null,
  comment_requests_from_writers: null,
  vortex_review_language: null,
};

const MQ_INHERIT =
  "auto_land_ignored_bots inherit · merge_queue_batch inherit · merge_queue_overdrive inherit · merge_queue_stewardess inherit · merge_queue_merge_commits inherit · issue_review inherit · issue_auto_review inherit · comment_requests_from_writers inherit · merge_queue_batch_size inherit · merge_queue_lands_alone_paths inherit · review_language inherit";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("repo_settings_set PATCHes the named repository with only the given switches", async () => {
  const seen: Array<{ url: string; method?: string; body: unknown }> = [];
  globalThis.fetch = async (input, init) => {
    seen.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
    return Response.json(ENTRY);
  };
  const result = await repoSettingsSet({ repo: "acme/app", auto_patch: false, auto_review: null }, cfg);
  assert.deepEqual(seen, [
    {
      url: "https://api.example.test/api/v1/settings/repos/acme/app",
      method: "PATCH",
      body: { auto_patch_enabled: false, auto_review_enabled: null },
    },
  ]);
  assert.equal(result.summary, `acme/app: auto_patch off · auto_review inherit · auto_land on · ${MQ_INHERIT}`);
  assert.deepEqual(result.data, ENTRY);
});

test("repo_settings_set PATCHes the merge queue overrides and prints their values", async () => {
  const seen: Array<{ body: unknown }> = [];
  globalThis.fetch = async (_input, init) => {
    seen.push({ body: JSON.parse(String(init?.body)) });
    return Response.json({ ...ENTRY, merge_queue_batch_enabled: true, merge_queue_batch_size: 6, merge_queue_lands_alone_paths: ["db/migrate/**", "**/*.sql"] });
  };
  const result = await repoSettingsSet(
    { repo: "acme/app", merge_queue_batch: true, merge_queue_batch_size: 6, merge_queue_lands_alone_paths: ["db/migrate/**", "**/*.sql"] },
    cfg,
  );
  assert.deepEqual(seen, [
    { body: { merge_queue_batch_enabled: true, merge_queue_batch_size: 6, merge_queue_lands_alone_paths: ["db/migrate/**", "**/*.sql"] } },
  ]);
  assert.equal(
    result.summary,
    "acme/app: auto_patch off · auto_review inherit · auto_land on · auto_land_ignored_bots inherit · merge_queue_batch on · merge_queue_overdrive inherit · merge_queue_stewardess inherit · merge_queue_merge_commits inherit · issue_review inherit · issue_auto_review inherit · comment_requests_from_writers inherit · merge_queue_batch_size 6 · merge_queue_lands_alone_paths db/migrate/**,**/*.sql · review_language inherit",
  );
  assert.throws(() => repoSettingsPatchFromArgs({ merge_queue_batch_size: 2.5 }), /merge_queue_batch_size takes a whole number or null/);
  assert.throws(() => repoSettingsPatchFromArgs({ merge_queue_lands_alone_paths: "db" }), /merge_queue_lands_alone_paths takes a list of path patterns or null/);
  assert.deepEqual(repoSettingsPatchFromArgs({ merge_queue_lands_alone_paths: [] }), { merge_queue_lands_alone_paths: [] });
});

test("repo_settings_set refuses a missing repository, no switches and a value that is not true, false or null", async () => {
  await assert.rejects(() => repoSettingsSet({ auto_patch: false }, cfg), /repo takes <owner>\/<repo>/);
  assert.throws(() => repoSettingsPatchFromArgs({}), /At least one of auto_patch, auto_review, auto_land, auto_land_ignored_bots, merge_queue_batch, merge_queue_batch_size, merge_queue_lands_alone_paths, merge_queue_overdrive, merge_queue_stewardess, merge_queue_merge_commits, issue_review, issue_auto_review, comment_requests_from_writers, review_language is required/);
  assert.throws(() => repoSettingsPatchFromArgs({ auto_patch: "off" }), /auto_patch takes true, false, or null/);
});

test("repo_settings_set surfaces the API message when the account did not connect the repository", async () => {
  globalThis.fetch = async () =>
    Response.json({ error: "repo_not_connected", message: "acme/app is not connected to this account." }, { status: 404 });
  await assert.rejects(
    () => repoSettingsSet({ repo: "acme/app", auto_patch: false }, cfg),
    (err: unknown) => err instanceof CommandError && /acme\/app is not connected to this account/.test(err.message),
  );
});

test("repo_settings_get lists every connected repository, or one by name", async () => {
  globalThis.fetch = async (input) => {
    assert.equal(String(input), "https://api.example.test/api/v1/settings/repos");
    return Response.json({ repos: [ENTRY, { ...ENTRY, repo: "other", auto_patch_enabled: null }] });
  };
  const all = await repoSettingsGet({}, cfg);
  assert.equal(
    all.summary,
    `acme/app: auto_patch off · auto_review inherit · auto_land on · ${MQ_INHERIT}\nacme/other: auto_patch inherit · auto_review inherit · auto_land on · ${MQ_INHERIT}`,
  );
  const one = await repoSettingsGet({ repo: "Acme/App" }, cfg);
  assert.deepEqual(one.data, ENTRY);
  await assert.rejects(() => repoSettingsGet({ repo: "acme/missing" }, cfg), { message: repoNotConnectedMessage("acme", "missing") });
});

test("repo_settings_set sets or clears a repository's switch for updates by ignored bots", async () => {
  const seen: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ ...ENTRY, auto_land_ignored_bots: true });
  };
  const result = await repoSettingsSet({ repo: "acme/app", auto_land_ignored_bots: true }, cfg);
  assert.match(result.summary, / · auto_land_ignored_bots on · /);
  assert.deepEqual(repoSettingsPatchFromArgs({ auto_land_ignored_bots: null }), { auto_land_ignored_bots: null });
  assert.throws(() => repoSettingsPatchFromArgs({ auto_land_ignored_bots: "on" }), /auto_land_ignored_bots takes true, false, or null/);
  assert.deepEqual(seen, [{ auto_land_ignored_bots: true }]);
});

test("repo_settings_set sets or clears a repository's merge queue stewardess", async () => {
  const seen: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ ...ENTRY, merge_queue_stewardess: true });
  };
  const result = await repoSettingsSet({ repo: "acme/app", merge_queue_stewardess: true }, cfg);
  assert.match(result.summary, / · merge_queue_stewardess on · /);
  assert.deepEqual(repoSettingsPatchFromArgs({ merge_queue_stewardess: null }), { merge_queue_stewardess: null });
  assert.throws(() => repoSettingsPatchFromArgs({ merge_queue_stewardess: "on" }), /merge_queue_stewardess takes true, false, or null/);
  assert.deepEqual(seen, [{ merge_queue_stewardess: true }]);
});

test("repo_settings_set sets or clears landing with merge commits for a repository", async () => {
  const seen: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ ...ENTRY, merge_queue_merge_commits: true });
  };
  const result = await repoSettingsSet({ repo: "acme/app", merge_queue_merge_commits: true }, cfg);
  assert.match(result.summary, / · merge_queue_merge_commits on · /);
  assert.deepEqual(repoSettingsPatchFromArgs({ merge_queue_merge_commits: null }), { merge_queue_merge_commits: null });
  assert.throws(() => repoSettingsPatchFromArgs({ merge_queue_merge_commits: "on" }), /merge_queue_merge_commits takes true, false, or null/);
  assert.deepEqual(seen, [{ merge_queue_merge_commits: true }]);
});

test("repo_settings_set sets or clears a repository's merge queue overdrive", async () => {
  const seen: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ ...ENTRY, merge_queue_overdrive: true });
  };
  const result = await repoSettingsSet({ repo: "acme/app", merge_queue_overdrive: true }, cfg);
  assert.match(result.summary, / · merge_queue_overdrive on · /);
  assert.deepEqual(repoSettingsPatchFromArgs({ merge_queue_overdrive: null }), { merge_queue_overdrive: null });
  assert.throws(() => repoSettingsPatchFromArgs({ merge_queue_overdrive: "on" }), /merge_queue_overdrive takes true, false, or null/);
  assert.deepEqual(seen, [{ merge_queue_overdrive: true }]);
});

test("repo_settings_set sets or clears a repository's Vortex issue reviews", async () => {
  const seen: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ ...ENTRY, issue_review_enabled: true });
  };
  const result = await repoSettingsSet({ repo: "acme/app", issue_review: true }, cfg);
  assert.match(result.summary, / · issue_review on · /);
  assert.equal(result.data.issue_review_enabled, true);
  assert.deepEqual(repoSettingsPatchFromArgs({ issue_review: null }), { issue_review_enabled: null });
  assert.deepEqual(repoSettingsPatchFromArgs({ issue_review: false }), { issue_review_enabled: false });
  assert.deepEqual(repoSettingsPatchFromArgs({ issue_auto_review: false }), { issue_auto_review_enabled: false });
  assert.deepEqual(repoSettingsPatchFromArgs({ issue_auto_review: null }), { issue_auto_review_enabled: null });
  assert.deepEqual(repoSettingsPatchFromArgs({ comment_requests_from_writers: false }), { comment_requests_from_writers: false });
  assert.throws(() => repoSettingsPatchFromArgs({ issue_review: "on" }), /issue_review takes true, false, or null/);
  assert.deepEqual(seen, [{ issue_review_enabled: true }]);
});

test("repo_settings_set sets or clears a repository's review language", async () => {
  const seen: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ ...ENTRY, vortex_review_language: "pt-BR" });
  };
  const result = await repoSettingsSet({ repo: "acme/app", review_language: "pt-BR" }, cfg);
  assert.match(result.summary, / · review_language pt-BR$/);
  assert.equal(result.data.vortex_review_language, "pt-BR");
  assert.deepEqual(repoSettingsPatchFromArgs({ review_language: null }), { vortex_review_language: null });
  for (const value of ["xx", "pt-br", "", true]) {
    assert.throws(() => repoSettingsPatchFromArgs({ review_language: value }), /review_language takes a supported language code or null/);
  }
  assert.deepEqual(seen, [{ vortex_review_language: "pt-BR" }]);
});

test("the repo_settings_set schema takes a supported review language or null", () => {
  const schema = z.object(repoSettingsSetSchema);
  const accepts = (value: unknown) => schema.safeParse({ repo: "acme/app", review_language: value }).success;
  for (const value of ["en", "ja", "zh-Hant", null]) assert.equal(accepts(value), true, String(value));
  for (const value of ["xx", "JA", "", false]) assert.equal(accepts(value), false, String(value));
  assert.match(repoSettingsSetSchema.review_language.description ?? "", /Vortex review comments, summaries and suggested fixes on GitHub.*Code stays unchanged.*default en.*extra credits/);
});
