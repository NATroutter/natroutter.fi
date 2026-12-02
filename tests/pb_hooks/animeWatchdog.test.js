const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");

const HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeWatchdog.pb.js");
const NOW = new Date("2026-11-07T12:00:00.000Z");
const CRON = "Anime Watchdog";
const MINUTE = 60000;
const HOUR = 3600000;
const DAY = 86400000;

const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();

function run({ status, series } = {}) {
	const app = createFakeApp({ collections: { sync_status: status || [], anime_series: series || [] } });
	const hook = loadHook(HOOK, {
		app,
		http: () => respond(200, { id: 1 }),
		env: { GOTIFY_URL: "https://gotify.example", GOTIFY_TOKEN: "secret-token" },
		now: NOW,
	});
	hook.runCron(CRON);
	return { app, hook };
}

function titles(hook) {
	return hook.httpCalls.map((call) => JSON.parse(call.body).title);
}

function ok(kind, lastSuccessAt) {
	return { kind, last_success_at: lastSuccessAt, consecutive_failures: 0, alerting: false };
}

test("registers the watchdog cron every 10 minutes", () => {
	const { hook } = run();
	assert.strictEqual(hook.crons.get(CRON).schedule, "*/10 * * * *");
});

test("alerts when the list sync is stale", () => {
	const stale = run({ status: [ok("list", ago(31 * MINUTE))] });
	assert.deepStrictEqual(titles(stale.hook), ["natroutter.fi: list.stale broken"]);
	const fresh = run({ status: [ok("list", ago(29 * MINUTE))] });
	assert.deepStrictEqual(titles(fresh.hook), []);
});

test("skips a kind without a sync_status record", () => {
	const { hook } = run();
	assert.deepStrictEqual(titles(hook), []);
});

test("alerts when the oldest show details are stale", () => {
	const { hook } = run({
		series: [
			{
				anime_id: 1,
				details_fetched_at: ago(1 * HOUR),
				cast_fetched_at: ago(1 * HOUR),
				voices_fetched_at: ago(1 * HOUR),
			},
			{
				anime_id: 2,
				details_fetched_at: ago(3 * DAY),
				cast_fetched_at: ago(1 * HOUR),
				voices_fetched_at: ago(1 * HOUR),
			},
		],
	});
	assert.deepStrictEqual(titles(hook), ["natroutter.fi: details.stale broken"]);
});

test("a never fetched show alerts only when the kind has not succeeded within the threshold", () => {
	const series = [{ anime_id: 1, details_fetched_at: ago(HOUR), cast_fetched_at: "", voices_fetched_at: ago(HOUR) }];
	const old = run({ series, status: [ok("cast", ago(3 * DAY))] });
	assert.deepStrictEqual(titles(old.hook), ["natroutter.fi: cast.stale broken"]);
	const recent = run({ series, status: [ok("cast", ago(HOUR))] });
	assert.deepStrictEqual(titles(recent.hook), []);
	const noRecord = run({ series });
	assert.deepStrictEqual(titles(noRecord.hook), []);
});

test("a fresh result clears an earlier stale alert", () => {
	const { app, hook } = run({
		status: [
			ok("list", ago(5 * MINUTE)),
			{ kind: "list.stale", consecutive_failures: 2, alerting: true, last_alert_at: ago(HOUR) },
		],
	});
	assert.deepStrictEqual(titles(hook), ["natroutter.fi: list.stale recovered"]);
	const record = app.records("sync_status").find((r) => r.get("kind") === "list.stale");
	assert.strictEqual(record.get("alerting"), false);
});
