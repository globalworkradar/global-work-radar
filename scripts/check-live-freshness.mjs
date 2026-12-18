#!/usr/bin/env node
// GWR live-freshness check.
//
// Judges the public site by the NUMBERS in the data it serves — the
// snapshot timestamp, the record count and the exact bytes — never by
// whether some earlier workflow happened to go green. A stale or
// divergent live file is a failure (exit 1), so the Actions run turns
// red instead of quietly serving old data for weeks.
//
// Two independent failures are caught:
//   1. The live file is older than --max-age-hours, even if it matches
//      the repository. That means collection itself has stopped.
//   2. The live file does not match the repository snapshot after a
//      short deploy grace period. That means the deploy bridge has
//      not carried the new data across.
//
// Usage:
//   node scripts/check-live-freshness.mjs [--repo data/verified-jobs.json]
//     [--live-url https://global-work-radar.pages.dev/data/verified-jobs.json]
//     [--live-file path] [--now ISO8601] [--grace-minutes 75]
//     [--max-age-hours 12]
import { readFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
}
const repoPath = args.repo || 'data/verified-jobs.json';
const liveUrl = args['live-url'] || 'https://global-work-radar.pages.dev/data/verified-jobs.json';
const graceMinutes = Number(args['grace-minutes'] ?? 75);
const maxAgeHours = Number(args['max-age-hours'] ?? 12);
const now = args.now ? Date.parse(args.now) : Date.now();

const problems = [];
const notes = [];

function describe(label, bytes) {
  let json;
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    problems.push(`${label} data is not valid JSON (${error.message}). An HTML fallback page served with status 200 lands here.`);
    return null;
  }
  const records = Array.isArray(json.records) ? json.records.length : null;
  const generatedAt = Date.parse(json.generated_at);
  if (!Number.isFinite(generatedAt)) problems.push(`${label} generated_at is missing or unparseable: ${JSON.stringify(json.generated_at)}`);
  if (!records) problems.push(`${label} records are missing or empty.`);
  if (records !== null && json.count !== records) {
    problems.push(`${label} count field (${json.count}) does not match its records (${records}).`);
  }
  if (Number.isFinite(generatedAt) && generatedAt - now > 10 * 60000) {
    problems.push(`${label} generated_at is in the future: ${json.generated_at}`);
  }
  return {
    generatedAt,
    generatedAtText: json.generated_at,
    records,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
  };
}

const repo = describe('Repository', readFileSync(repoPath));

let liveBytes;
if (args['live-file']) {
  liveBytes = readFileSync(args['live-file']);
} else {
  const separator = liveUrl.includes('?') ? '&' : '?';
  const response = await fetch(`${liveUrl}${separator}freshness=${now}`, {
    headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'gwr-live-freshness-check' },
    signal: AbortSignal.timeout(60000),
  }).catch((error) => {
    console.error(`::error::GWR live data could not be fetched: ${error.message}`);
    process.exit(1);
  });
  if (!response.ok) {
    console.error(`::error::GWR live data returned HTTP ${response.status} for ${liveUrl}`);
    process.exit(1);
  }
  liveBytes = Buffer.from(await response.arrayBuffer());
}
const live = describe('Live', liveBytes);

let verdict = 'FAIL';
if (repo && live && Number.isFinite(repo.generatedAt) && Number.isFinite(live.generatedAt)) {
  const liveAgeHours = (now - live.generatedAt) / 3600000;
  const repoAgeMinutes = (now - repo.generatedAt) / 60000;
  const lagHours = (repo.generatedAt - live.generatedAt) / 3600000;
  const identical = repo.sha256 === live.sha256;

  console.log(`GWR_REPO_GENERATED_AT=${repo.generatedAtText}`);
  console.log(`GWR_REPO_RECORDS=${repo.records}`);
  console.log(`GWR_LIVE_GENERATED_AT=${live.generatedAtText}`);
  console.log(`GWR_LIVE_RECORDS=${live.records}`);
  console.log(`GWR_LIVE_AGE_HOURS=${liveAgeHours.toFixed(2)}`);
  console.log(`GWR_LIVE_LAG_HOURS=${lagHours.toFixed(2)}`);
  console.log(`GWR_BYTES_IDENTICAL=${identical}`);

  if (liveAgeHours > maxAgeHours) {
    problems.push(
      `Live data is ${liveAgeHours.toFixed(1)} hours old (${live.generatedAtText}, ${live.records} records), ` +
      `past the ${maxAgeHours}-hour limit. The public site is serving a stale snapshot, whatever the workflows say.`
    );
  }
  if (!identical) {
    const mismatch =
      `Live data (${live.generatedAtText}, ${live.records} records) does not match the repository ` +
      `(${repo.generatedAtText}, ${repo.records} records).`;
    if (lagHours < 0) {
      problems.push(`${mismatch} The live file is NEWER than the checked-out repository, so this checkout is not the deployed source.`);
    } else if (repoAgeMinutes <= graceMinutes && liveAgeHours <= maxAgeHours) {
      notes.push(`${mismatch} The repository snapshot is only ${repoAgeMinutes.toFixed(0)} minutes old, inside the ${graceMinutes}-minute deploy grace period. The next hourly run fails if the bridge has still not carried it across.`);
      verdict = 'PENDING_DEPLOY';
    } else {
      problems.push(`${mismatch} The repository snapshot is ${repoAgeMinutes.toFixed(0)} minutes old, past the ${graceMinutes}-minute deploy grace period, so the bridge has not deployed it.`);
    }
  } else if (liveAgeHours <= maxAgeHours) {
    verdict = 'PASS';
  }
}

if (problems.length) verdict = 'FAIL';
console.log(`GWR_LIVE_FRESHNESS=${verdict}`);
for (const note of notes) console.log(`::notice::${note}`);
for (const problem of problems) console.error(`::error::${problem}`);

if (process.env.GITHUB_STEP_SUMMARY && repo && live) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
    `## GWR live freshness: ${verdict}`, '',
    '| | Snapshot (UTC) | Records | Bytes |', '|---|---|---|---|',
    `| Repository | ${repo.generatedAtText} | ${repo.records} | ${repo.bytes} |`,
    `| Live site | ${live.generatedAtText} | ${live.records} | ${live.bytes} |`, '',
    ...problems.map((p) => `- **Problem:** ${p}`),
    ...notes.map((n) => `- ${n}`), '',
  ].join('\n'));
}
process.exit(verdict === 'FAIL' ? 1 : 0);
