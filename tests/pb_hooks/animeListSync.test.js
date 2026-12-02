const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");

const HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeListSync.pb.js");
const NOW = new Date("2026-11-07T12:00:00.000Z");
const CRON = "Sync Anime List";
const MINUTE = 60000;
const FIELDS =
	"list_status,rank,rating,status,nsfw,average_episode_duration,popularity,num_episodes,num_scoring_users,media_type,start_date,end_date,mean,source,main_picture,genres,alternative_titles,synopsis,studios";
const FIRST_URL = `https://api.myanimelist.net/v2/users/NATroutter/animelist?fields=${FIELDS}&limit=1000&sort=list_updated_at&nsfw=1`;

const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();

function entry(id, title, status) {
	return { node: { id, title }, list_status: { status: status || "watching", score: 8 } };
}

function run({ series, status, http, env, app: givenApp }) {
	const app = givenApp || createFakeApp({ collections: { anime_series: series || [], sync_status: status || [] } });
	const hook = loadHook(HOOK, {
		app,
		http: http || (() => respond(200, { data: [entry(61967, "Show A")] })),
		env: env || { MAL_CLIENT_ID: "client-id" },
		now: NOW,
	});
	hook.runCron(CRON);
	return { app, hook };
}

test("registers the list sync cron every minute", () => {
	const { hook } = run({});
	assert.strictEqual(hook.crons.get(CRON).schedule, "* * * * *");
});

test("creates new shows without character data", () => {
	const { app, hook } = run({});
	assert.strictEqual(hook.httpCalls.length, 1);
	assert.strictEqual(hook.httpCalls[0].url, FIRST_URL);
	assert.strictEqual(hook.httpCalls[0].headers["X-MAL-CLIENT-ID"], "client-id");
	assert.strictEqual(hook.httpCalls[0].timeout, 120);
	const rows = app.records("anime_series");
	assert.strictEqual(rows.length, 1);
	const record = rows[0];
	assert.strictEqual(record.get("anime_id"), 61967);
	assert.strictEqual(record.get("title"), "Show A");
	assert.deepStrictEqual(JSON.parse(record.getString("data")), { id: 61967, title: "Show A" });
	assert.deepStrictEqual(JSON.parse(record.getString("list_status")), { status: "watching", score: 8 });
	assert.strictEqual(record.get("list_status_synced_at"), NOW.toISOString());
	assert.strictEqual(record.get("dubbed"), false);
	assert.strictEqual(record.get("character_meta"), undefined);
	assert.strictEqual(record.get("fetched_at"), undefined);
	const status = app.records("sync_status").find((r) => r.get("kind") === "list");
	assert.strictEqual(status.get("consecutive_failures"), 0);
	assert.strictEqual(status.get("last_success_at"), NOW.toISOString());
});

test("updates list status of existing shows", () => {
	const details = { synopsis: "kept" };
	const { app } = run({
		series: [
			{
				id: "rec_old",
				anime_id: 61967,
				title: "Old title",
				details,
				dubbed: true,
				list_status: { status: "plan_to_watch" },
				list_status_synced_at: ago(10 * MINUTE),
			},
		],
		http: () => respond(200, { data: [entry(61967, "Show A", "completed")] }),
	});
	const rows = app.records("anime_series");
	assert.strictEqual(rows.length, 1);
	assert.deepStrictEqual(rows[0].get("details"), details);
	assert.strictEqual(rows[0].get("dubbed"), true);
	assert.strictEqual(rows[0].get("title"), "Show A");
	assert.strictEqual(JSON.parse(rows[0].getString("list_status")).status, "completed");
	assert.strictEqual(rows[0].get("list_status_synced_at"), NOW.toISOString());
});

test("follows paging.next and writes only after every page succeeded", () => {
	const next = "https://api.myanimelist.net/v2/users/NATroutter/animelist?offset=1000";
	const pages = [];
	const { app, hook } = run({
		http: (opts) => {
			pages.push(opts.url);
			if (opts.url === FIRST_URL) return respond(200, { data: [entry(1, "One")], paging: { next } });
			return respond(500, { error: "boom" });
		},
	});
	assert.deepStrictEqual(pages, [FIRST_URL, next]);
	assert.strictEqual(hook.httpCalls.length, 2);
	assert.strictEqual(app.records("anime_series").length, 0);
	const status = app.records("sync_status").find((r) => r.get("kind") === "list");
	assert.strictEqual(status.get("last_error"), "MAL list status 500");

	const ok = run({
		http: (opts) =>
			opts.url === FIRST_URL
				? respond(200, { data: [entry(1, "One")], paging: { next } })
				: respond(200, { data: [entry(2, "Two")] }),
	});
	assert.deepStrictEqual(
		ok.app.records("anime_series").map((r) => r.get("anime_id")),
		[1, 2],
	);
});

test("waits 5 minutes between list syncs", () => {
	const recent = run({ series: [{ anime_id: 1, list_status_synced_at: ago(2 * MINUTE) }] });
	assert.strictEqual(recent.hook.httpCalls.length, 0);
	assert.strictEqual(recent.app.records("sync_status").length, 0);
	const due = run({ series: [{ anime_id: 1, list_status_synced_at: ago(6 * MINUTE) }] });
	assert.strictEqual(due.hook.httpCalls.length, 1);
});

test("reads PocketBase style sync times with a space", () => {
	const stamp = ago(2 * MINUTE).replace("T", " ");
	const { hook } = run({ series: [{ anime_id: 1, list_status_synced_at: stamp }] });
	assert.strictEqual(hook.httpCalls.length, 0);
});

test("a MAL failure changes nothing and is reported", () => {
	const series = [
		{ anime_id: 61967, title: "Old", list_status: { status: "watching" }, list_status_synced_at: ago(10 * MINUTE) },
	];
	const { app } = run({ series, http: () => respond(500, "oops") });
	const rows = app.records("anime_series");
	assert.strictEqual(rows[0].get("title"), "Old");
	assert.strictEqual(rows[0].get("list_status_synced_at"), ago(10 * MINUTE));
	const status = app.records("sync_status").find((r) => r.get("kind") === "list");
	assert.strictEqual(status.get("consecutive_failures"), 1);
	assert.strictEqual(status.get("last_error"), "MAL list status 500");
});

test("a response without a data array is reported", () => {
	const { app } = run({ http: () => respond(200, { nope: true }) });
	assert.strictEqual(app.records("anime_series").length, 0);
	const status = app.records("sync_status").find((r) => r.get("kind") === "list");
	assert.strictEqual(status.get("consecutive_failures"), 1);
});

test("a missing MAL client id is reported", () => {
	const { app, hook } = run({ env: {} });
	assert.strictEqual(hook.httpCalls.length, 0);
	const status = app.records("sync_status").find((r) => r.get("kind") === "list");
	assert.strictEqual(status.get("consecutive_failures"), 1);
	assert.strictEqual(status.get("last_error"), "MAL_CLIENT_ID is not set");
});

test("the client id never reaches a log line", () => {
	const { app } = run({ http: () => respond(500, "oops") });
	for (const [, message] of app.logs) assert.ok(!String(message).includes("client-id"));
	assert.ok(!JSON.stringify(app.logs).includes("client-id"));
	const ok = run({});
	assert.ok(!JSON.stringify(ok.app.logs).includes("client-id"));
});

const infoLines = (app) =>
	app.logs.filter(([level, message]) => level === "info" && message.startsWith("[AnimeListSync]"));

function oldRow(id, title, status) {
	return {
		id: "rec_" + id,
		anime_id: id,
		title,
		data: { id, title },
		list_status: { status, score: 8 },
		list_status_synced_at: ago(10 * MINUTE),
	};
}

test("a run with a new show writes one summary line", () => {
	const { app } = run({});
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	const [, message, fields] = lines[0];
	assert.strictEqual(message, "[AnimeListSync] 1 list entries, 0 changed, 1 new");
	assert.strictEqual(typeof fields.durationMs, "number");
	delete fields.durationMs;
	// The health and totals fields are checked in runHealthTotals.test.js
	delete fields.health;
	delete fields.totals;
	assert.deepStrictEqual(fields, {
		requests: 1,
		updated: 1,
		failed: 0,
		total: 1,
		changed: 0,
		added: 1,
		shows: [
			{
				anime_id: 61967,
				title: "Show A",
				result: "updated",
				added: true,
				changes: { status: [null, "watching"], score: [null, 8] },
			},
		],
	});
});

test("a changed show lists the old and new values of the fields that changed", () => {
	const { app } = run({
		series: [oldRow(61967, "Old title", "plan_to_watch")],
		http: () => respond(200, { data: [entry(61967, "Show A", "completed")] }),
	});
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeListSync] 1 list entries, 1 changed, 0 new");
	assert.strictEqual(lines[0][2].changed, 1);
	assert.strictEqual(lines[0][2].added, 0);
	assert.strictEqual(lines[0][2].updated, 1);
	assert.deepStrictEqual(lines[0][2].shows, [
		{
			anime_id: 61967,
			title: "Show A",
			result: "updated",
			changes: { status: ["plan_to_watch", "completed"], title: ["Old title", "Show A"] },
		},
	]);
});

test("an unchanged list still writes a summary but names no shows", () => {
	const { app } = run({
		series: [oldRow(61967, "Show A", "watching")],
		http: () => respond(200, { data: [entry(61967, "Show A", "watching")] }),
	});
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeListSync] 1 list entries, 0 changed, 0 new");
	assert.deepStrictEqual(lines[0][2].shows, []);
});

test("60 changed entries list 50 shows and count 10 in truncated_shows", () => {
	const ids = Array.from({ length: 60 }, (_, i) => i + 1);
	const { app } = run({
		series: ids.map((id) => oldRow(id, "Show " + id, "plan_to_watch")),
		http: () => respond(200, { data: ids.map((id) => entry(id, "Show " + id, "completed")) }),
	});
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeListSync] 60 list entries, 60 changed, 0 new");
	assert.strictEqual(lines[0][2].shows.length, 50);
	assert.strictEqual(lines[0][2].truncated_shows, 10);
	assert.ok(!("truncated" in lines[0][2]));
});

test("a save failure is listed as a failed show", () => {
	const app = createFakeApp({ collections: { anime_series: [], sync_status: [] } });
	app.save = (record) => {
		if (record.collectionName === "anime_series") throw new Error("disk full");
	};
	run({ app });
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][2].failed, 1);
	assert.strictEqual(lines[0][2].added, 0);
	assert.deepStrictEqual(lines[0][2].shows, [
		{ anime_id: 61967, title: "Show A", result: "failed", error: "Error: disk full", status: 0 },
	]);
	const errors = app.logs.filter(([level]) => level === "error");
	assert.strictEqual(errors[0][2].anime_id, 61967);
	assert.strictEqual(errors[0][2].title, "Show A");
	assert.match(errors[0][2].error, /disk full/);
});

test("a list inside the skip window writes no info line", () => {
	const { app } = run({ series: [{ anime_id: 1, list_status_synced_at: ago(2 * MINUTE) }] });
	assert.deepStrictEqual(infoLines(app), []);
});

test("a failed list request logs the status and error as fields and no summary", () => {
	const { app } = run({ http: () => respond(500, "oops") });
	assert.deepStrictEqual(infoLines(app), []);
	const errors = app.logs.filter(([level]) => level === "error");
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0][2].status, 500);
	assert.strictEqual(errors[0][2].error, "MAL list status 500");
});

const listStatus = (app) => app.records("sync_status").find((r) => r.get("kind") === "list");

test("list pages wait the request gap between them", () => {
	const next = "https://api.myanimelist.net/v2/users/NATroutter/animelist?offset=1000";
	const { hook } = run({
		http: (opts) =>
			opts.url === FIRST_URL
				? respond(200, { data: [entry(1, "One")], paging: { next } })
				: respond(200, { data: [entry(2, "Two")] }),
	});
	assert.strictEqual(hook.httpCalls.length, 2);
	assert.deepStrictEqual(hook.sleeps, [1000]);
});

test("a paging.next outside the MAL API is a failure that writes nothing", () => {
	for (const next of [
		"https://evil.example/v2/users/NATroutter/animelist?offset=1000",
		"http://api.myanimelist.net/v2/x",
	]) {
		const { app, hook } = run({ http: () => respond(200, { data: [entry(1, "One")], paging: { next } }) });
		assert.strictEqual(hook.httpCalls.length, 1);
		assert.strictEqual(app.records("anime_series").length, 0);
		assert.strictEqual(listStatus(app).get("consecutive_failures"), 1);
		assert.strictEqual(listStatus(app).get("last_error"), "MAL list paging.next is not a MAL API URL");
		assert.deepStrictEqual(infoLines(app), []);
	}
});

test("list paging past 20 pages is a failure that writes nothing", () => {
	const next = "https://api.myanimelist.net/v2/users/NATroutter/animelist?offset=1000";
	const { app, hook } = run({ http: () => respond(200, { data: [entry(1, "One")], paging: { next } }) });
	assert.strictEqual(hook.httpCalls.length, 20);
	assert.strictEqual(app.records("anime_series").length, 0);
	assert.strictEqual(listStatus(app).get("last_error"), "MAL list paging went past 20 pages");
	const errors = app.logs.filter(([level]) => level === "error");
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0][2].error, "MAL list paging went past 20 pages");
	assert.strictEqual(errors[0][2].status, 200);
});

test("the error line of a failed list run carries the duration and the request count", () => {
	const failures = [() => respond(503, "busy"), () => respond(200, { nope: true }), () => respond(200, { data: [] })];
	for (const http of failures) {
		const { app } = run({ http });
		const errors = app.logs.filter(([level]) => level === "error");
		assert.strictEqual(errors.length, 1);
		assert.strictEqual(typeof errors[0][2].durationMs, "number");
		assert.strictEqual(errors[0][2].requests, 1);
		assert.deepStrictEqual(infoLines(app), []);
	}
	const noClientId = run({ env: {} });
	const [, , fields] = noClientId.app.logs.find(([level]) => level === "error");
	assert.strictEqual(typeof fields.durationMs, "number");
	assert.strictEqual(fields.requests, 0);
	assert.strictEqual(fields.error, "MAL_CLIENT_ID is not set");
});
