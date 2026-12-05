// Run with: node --test scripts/
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { cronPeriodHours, schedulePeriodHours, verdict, timestampVerdict, plan, sweep } = require("./alarm.js");

const NOW = Date.parse("2026-12-05T12:00:00Z");
const at = (hoursAgo) => new Date(NOW - hoursAgo * 3600 * 1000).toISOString();
const run = (hoursAgo, conclusion, event = "schedule", minutes = 5) => ({
  event,
  status: "completed",
  conclusion,
  created_at: at(hoursAgo),
  updated_at: at(hoursAgo - minutes / 60),
  html_url: `https://example.test/runs/${hoursAgo}`
});

test("schedules read as their period", () => {
  assert.equal(cronPeriodHours("41 * * * *"), 1);
  assert.equal(cronPeriodHours("17 3,15 * * *"), 12);
  assert.equal(cronPeriodHours("41 4 * * *"), 24);
  assert.equal(cronPeriodHours("29 3 * * 0"), 168);
  assert.equal(schedulePeriodHours('on:\n  schedule:\n    - cron: "29 3 * * 0"\n    - cron: \'17 3,15 * * *\'\n'), 12);
  assert.equal(schedulePeriodHours("on:\n  push:\n"), null);
});

test("the latest run that counts decides", () => {
  assert.equal(verdict([run(1, "success"), run(2, "failure")], 24, NOW).failing, false);
  for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
    const state = verdict([run(1, conclusion), run(2, "success")], 24, NOW);
    assert.equal(state.failing, true);
    assert.match(state.reason, new RegExp(conclusion));
    assert.equal(state.url, "https://example.test/runs/1");
  }
  // Running, skipped and failing pull request runs say nothing about the unattended runs.
  const running = { ...run(0, null), status: "in_progress" };
  assert.equal(verdict([running, run(0.5, "skipped"), run(0.7, "failure", "pull_request"), run(1, "success")], 24, NOW).failing, false);
});

test("a run cut off at its limit fails; one replaced by a newer run does not", () => {
  const cutOff = verdict([run(1, "cancelled", "schedule", 45), run(2, "cancelled", "schedule", 45)], 1, NOW);
  assert.deepEqual([cutOff.failing, /time limit/.test(cutOff.reason)], [true, true]);
  const running = (hoursAgo) => ({ ...run(hoursAgo, null, "push"), status: "in_progress" });
  // Replaced: the newer run started while the older one still ran.
  assert.equal(verdict([running(1), run(1.01, "cancelled", "push", 30)], null, NOW).failing, false);
  // Not replaced: the newer run started after the older one had ended.
  assert.equal(verdict([running(0.2), run(1.01, "cancelled", "push", 30)], null, NOW).failing, true);
});

test("a pull request workflow counts its startup failures and its successes", () => {
  assert.equal(verdict([run(1, "startup_failure", "pull_request_target")], null, NOW).failing, true);
  assert.equal(verdict([run(1, "success", "pull_request_target"), run(2, "startup_failure", "pull_request_target")], null, NOW).failing, false);
  // With unattended runs, a pull request's success does not clear their failure.
  assert.equal(verdict([run(1, "success", "pull_request"), run(2, "failure")], 168, NOW).failing, true);
});

test("a schedule that has not succeeded within twice its period is stale", () => {
  const stale = verdict([run(30, "success")], 12, NOW);
  assert.equal(stale.failing, true);
  assert.match(stale.reason, /every 12 hours.*last 24/);
  assert.equal(stale.url, "https://example.test/runs/30");
  assert.equal(verdict([run(20, "success")], 12, NOW).failing, false);
  assert.deepEqual(verdict([], 24, NOW), { failing: true, reason: "It runs every 24 hours and has not succeeded in the last 48.", url: null });
  assert.equal(verdict([], null, NOW).failing, false);
  // A new schedule has two periods before it can be stale.
  assert.equal(verdict([], 168, NOW, at(100)).failing, false);
  assert.equal(verdict([], 168, NOW, at(400)).failing, true);
});

test("the timestamp alarms below its margin", () => {
  const expiring = (hours) => ({ signed: { expires: at(-hours) } });
  assert.equal(timestampVerdict(expiring(11), NOW, 10).failing, false);
  assert.match(timestampVerdict(expiring(9.5), NOW, 10).reason, /expires in 9\.5 hours/);
  assert.match(timestampVerdict(null, NOW, 10).reason, /no readable expiry/);
});

test("one issue per workflow: opened, reminded every 12 hours, closed on success", () => {
  const failing = { failing: true, reason: "Broke.", url: "https://example.test/runs/9" };
  const open = (number, title, hoursAgo) => ({ number, title, updated_at: at(hoursAgo) });
  const steps = plan(
    new Map([
      ["A", failing],
      ["B", failing],
      ["C", failing],
      ["D", { failing: false }],
      ["E", { failing: false }],
      ["F", { failing: true, reason: "Stale.", url: null }]
    ]),
    [open(1, "B", 2), open(2, "C", 13), open(3, "D", 50)],
    NOW
  );
  assert.deepEqual(steps, [
    { kind: "create", title: "A", body: "Broke.\n\nhttps://example.test/runs/9\n\nThis issue closes itself once it succeeds again." },
    { kind: "comment", number: 2, body: "Still failing. Broke.\n\nhttps://example.test/runs/9" },
    { kind: "close", number: 3, body: "It succeeds again; closing." },
    { kind: "create", title: "F", body: "Stale.\n\nThis issue closes itself once it succeeds again." }
  ]);
});

test("the sweep reads every workflow and the timestamp, then acts on the issues", async () => {
  const calls = [];
  const workflows = [
    { id: 1, name: "release-pr", path: ".github/workflows/release-pr.yml", state: "active" },
    { id: 2, name: "timestamp", path: ".github/workflows/timestamp.yml", state: "active" },
    { id: 3, name: "old", path: ".github/workflows/old.yml", state: "disabled_manually" },
    { id: 4, name: "gone", path: ".github/workflows/gone.yml", state: "active" },
    { id: 5, name: "Dependabot", path: "dynamic/dependabot/dependabot-updates", state: "active" },
    { id: 6, name: "scan", path: ".github/workflows/scan.yml", state: "active", created_at: at(1000) }
  ];
  const runs = { 1: [run(1, "success", "push")], 2: [run(30, "failure", "push")], 4: [], 6: [run(1, "success", "pull_request")] };
  // The last scheduled success is fetched apart: 6 has only pull request runs among the recent ones.
  const scheduled = { 2: [{ ...run(30, "success"), id: 20 }], 6: [{ ...run(100, "success"), id: 60 }] };
  const github = {
    paginate: async (method) => (method === "workflows" ? workflows : [{ number: 1, title: "Unattended run failing: release-pr", updated_at: at(20) }]),
    rest: {
      actions: {
        listRepoWorkflows: "workflows",
        listWorkflowRuns: async ({ workflow_id, event }) => ({
          data: { workflow_runs: event ? (scheduled[workflow_id] ?? []) : [...runs[workflow_id]] }
        })
      },
      issues: {
        listForRepo: "issues",
        create: async (args) => calls.push(["create", args.title, args.labels]),
        createComment: async (args) => calls.push(["comment", args.issue_number]),
        update: async (args) => calls.push(["update", args.issue_number, args.state])
      }
    }
  };
  const files = {
    ".github/workflows/timestamp.yml": '    - cron: "17 3,15 * * *"\n',
    ".github/workflows/scan.yml": '    - cron: "29 3 * * 0"\n',
    ".github/workflows/release-pr.yml": "on: push\n"
  };
  const fs = {
    readFileSync: (path) => {
      if (!(path in files)) throw new Error("ENOENT");
      return files[path];
    }
  };
  const context = { repo: { owner: "o", repo: "r" } };
  const env = { TIMESTAMP_URL: "https://example.test/timestamp.json", TIMESTAMP_MARGIN_HOURS: "10" };
  await sweep({ github, context, fs, env, now: NOW, fetchJson: async () => ({ signed: { expires: at(-5) } }) });
  assert.deepEqual(calls, [
    ["comment", 1],
    ["update", 1, "closed"],
    ["create", "Unattended run failing: timestamp", ["ci-failure"]],
    ["create", "Unattended run failing: timestamp expiry", ["ci-failure"]]
  ]);
  // An unreadable timestamp is an alarm too.
  calls.length = 0;
  await sweep({ github, context, fs, env, now: NOW, fetchJson: async () => { throw new Error("offline"); } });
  assert.deepEqual(calls.at(-1), ["create", "Unattended run failing: timestamp expiry", ["ci-failure"]]);
});
