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

function run({ series, status, http, env }) {
	const app = createFakeApp({ collections: { anime_series: series || [], sync_status: status || [] } });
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
});
