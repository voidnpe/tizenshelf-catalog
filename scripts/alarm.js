// The alarm for runs nobody watches (alarm.yml runs it every hour). A failure inside a run cannot
// report itself when the run never starts (startup_failure) or is cut off at its time limit, and a
// schedule that stopped firing fails nothing at all; so this looks at every workflow's recent runs
// from the outside. Each workflow has one issue, "Unattended run failing: <name>" (label
// ci-failure): opened when its latest run that counts failed or its schedule has not succeeded
// within twice its period, reminded at most every 12 hours while that lasts, and closed with a
// comment once the workflow succeeds again. The same file runs in tizenshelf and
// tizenshelf-catalog; keep the two copies equal.
"use strict";

const HOUR = 3600 * 1000;
const LABEL = "ci-failure";
const PREFIX = "Unattended run failing: ";
const REMIND_HOURS = 12;
// Runs nobody is waiting on. A failing pull request run is seen by its author; only its
// startup_failure (a broken workflow file) counts, and a pull request workflow's success.
const UNATTENDED = new Set(["schedule", "push", "workflow_dispatch", "workflow_run"]);
const NOT_A_RESULT = new Set(["skipped", "neutral", "stale", "action_required"]);

/** The period of a cron schedule in hours, for the forms used here (hourly, daily, weekly). */
function cronPeriodHours(cron) {
  const [, hour, , , weekday] = cron.trim().split(/\s+/);
  if (weekday !== "*") return 168 / weekday.split(",").length;
  if (hour === "*") return 1;
  return 24 / hour.split(",").length;
}

/** The shortest period among a workflow file's schedules, or null when it has none. */
function schedulePeriodHours(workflowText) {
  const periods = [...workflowText.matchAll(/^\s*-\s*cron:\s*["']([^"']+)["']/gm)].map((match) =>
    cronPeriodHours(match[1])
  );
  return periods.length ? Math.min(...periods) : null;
}

const time = (value) => Date.parse(value);

/** A cancelled run that a newer run of the same workflow replaced (concurrency) is no failure. */
function superseded(run, runs) {
  return runs.some(
    (other) =>
      time(other.created_at) > time(run.created_at) &&
      time(other.created_at) <= time(run.updated_at) + 60 * 1000
  );
}

/**
 * The state of one workflow from its runs (newest first): { failing: false } or
 * { failing: true, reason, url }. A cancelled run counts as failing unless a newer run replaced
 * it: a run cut off at its time limit ends as cancelled. `since` is when the workflow was made: a
 * schedule is not stale before its first two periods have passed.
 */
function verdict(runs, periodHours, now, since = 0) {
  const unattended = runs.filter((run) => UNATTENDED.has(run.event));
  const pullRequestOnly = unattended.length === 0;
  for (const run of runs) {
    if (run.status !== "completed" || NOT_A_RESULT.has(run.conclusion)) continue;
    const counts =
      UNATTENDED.has(run.event) ||
      run.conclusion === "startup_failure" ||
      (pullRequestOnly && run.conclusion === "success");
    if (!counts) continue;
    if (run.conclusion === "success") break;
    if (run.conclusion === "cancelled" && superseded(run, runs)) continue;
    const why =
      run.conclusion === "cancelled" ? "cancelled (likely its time limit)" : run.conclusion;
    return {
      failing: true,
      reason: `The latest ${run.event} run ended ${why}.`,
      url: run.html_url
    };
  }
  if (periodHours) {
    const success = unattended.find((run) => run.conclusion === "success");
    const limit = 2 * periodHours;
    const from = success ? time(success.created_at) : time(since);
    if (now - from > limit * HOUR) {
      return {
        failing: true,
        reason: `It runs every ${periodHours} hours and has not succeeded in the last ${limit}.`,
        url: success ? success.html_url : null
      };
    }
  }
  return { failing: false };
}

/** The live timestamp must keep more than `marginHours`, or TVs soon refuse the catalog. */
function timestampVerdict(timestamp, now, marginHours) {
  const expires = time(timestamp && timestamp.signed && timestamp.signed.expires);
  const left = (expires - now) / HOUR;
  if (left > marginHours) return { failing: false };
  return {
    failing: true,
    reason: Number.isNaN(left)
      ? "The live timestamp.json has no readable expiry."
      : `The live timestamp.json expires in ${left.toFixed(1)} hours (alarm below ${marginHours}).`,
    url: null
  };
}

/** What to do with the issues: `states` maps a title to a verdict; `issues` are the open alarms. */
function plan(states, issues, now) {
  const steps = [];
  for (const [title, state] of states) {
    const issue = issues.find((open) => open.title === title);
    const link = state.url ? `\n\n${state.url}` : "";
    if (state.failing && !issue) {
      steps.push({
        kind: "create",
        title,
        body: `${state.reason}${link}\n\nThis issue closes itself once it succeeds again.`
      });
    } else if (state.failing && now - time(issue.updated_at) >= REMIND_HOURS * HOUR) {
      steps.push({
        kind: "comment",
        number: issue.number,
        body: `Still failing. ${state.reason}${link}`
      });
    } else if (!state.failing && issue) {
      steps.push({ kind: "close", number: issue.number, body: "It succeeds again; closing." });
    }
  }
  return steps;
}

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

/** The sweep, from github-script in alarm.yml, with the checkout as the working directory. */
async function sweep({
  github,
  context,
  fs = require("node:fs"),
  fetchJson = getJson,
  env = process.env,
  now = Date.now()
}) {
  const { owner, repo } = context.repo;
  const states = new Map();
  const workflows = await github.paginate(github.rest.actions.listRepoWorkflows, {
    owner,
    repo,
    per_page: 100
  });
  for (const workflow of workflows) {
    if (workflow.state !== "active" || !workflow.path.startsWith(".github/workflows/")) continue;
    let text = "";
    try {
      text = fs.readFileSync(workflow.path, "utf8");
    } catch {
      // a workflow not on this checkout (deleted since): no schedule to keep
    }
    const period = schedulePeriodHours(text);
    const list = (query) =>
      github.rest.actions.listWorkflowRuns({ owner, repo, workflow_id: workflow.id, ...query });
    const runs = (await list({ per_page: 100 })).data.workflow_runs;
    if (period) {
      // Pull request runs can push the last scheduled success out of the recent ones.
      const [last] = (await list({ event: "schedule", status: "success", per_page: 1 })).data
        .workflow_runs;
      if (last && !runs.some((run) => run.id === last.id)) runs.push(last);
    }
    states.set(PREFIX + workflow.name, verdict(runs, period, now, workflow.created_at));
  }
  if (env.TIMESTAMP_URL) {
    let timestamp = null;
    try {
      timestamp = await fetchJson(env.TIMESTAMP_URL);
    } catch {
      // unreadable counts as expired below
    }
    states.set(
      PREFIX + "timestamp expiry",
      timestampVerdict(timestamp, now, Number(env.TIMESTAMP_MARGIN_HOURS))
    );
  }
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    owner,
    repo,
    state: "open",
    labels: LABEL,
    per_page: 100
  });
  const steps = plan(states, issues, now);
  for (const step of steps) {
    if (step.kind === "create") {
      await github.rest.issues.create({
        owner,
        repo,
        title: step.title,
        body: step.body,
        labels: [LABEL]
      });
    } else {
      await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: step.number,
        body: step.body
      });
      if (step.kind === "close")
        await github.rest.issues.update({
          owner,
          repo,
          issue_number: step.number,
          state: "closed"
        });
    }
  }
  return steps;
}

module.exports = { cronPeriodHours, schedulePeriodHours, verdict, timestampVerdict, plan, sweep };
