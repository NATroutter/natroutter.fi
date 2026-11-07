const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");

const HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeDetailsSync.pb.js");
const FIXTURES = path.join(__dirname, "..", "fixtures");
const NOW = new Date("2026-11-07T12:00:00.000Z");
const CRON = "Sync Anime Details";
const MINUTE = 60000;

const fixture = (...parts) => JSON.parse(fs.readFileSync(path.join(FIXTURES, ...parts), "utf8"));
const malDetails = fixture("mal-api", "anime-61987-details.json");
const anilistRelations = fixture("anilist", "anime-61987-relations.json");
const manga86769 = fixture("mal-api", "manga-86769.json");

const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();

// Routes by URL like the real services. Overrides replace one route with a response.
function router(overrides) {
	const over = overrides || {};
	return (opts) => {
		const url = opts.url;
		if (url.startsWith("https://graphql.anilist.co")) return over.anilist ? over.anilist(opts) : respond(200, anilistRelations);
		if (url.includes("/v2/manga/86769")) return respond(200, manga86769);
		if (url.includes("/v2/manga/")) return respond(404, { error: "not_found" });
		if (url.includes("/v2/anime/")) return over.mal ? over.mal(opts) : respond(200, malDetails);
		return respond(500, "unexpected " + url);
	};
}

function run({ series, status, http, env }) {
	const app = createFakeApp({ collections: { anime_series: series || [], sync_status: status || [] } });
	const hook = loadHook(HOOK, {
		app,
		http: http || router(),
		env: env || { MAL_CLIENT_ID: "client-id" },
		now: NOW,
	});
	hook.runCron(CRON);
	return { app, hook };
}

const statusOf = (app, kind) => app.records("sync_status").find((r) => r.get("kind") === kind);

test("registers the details sync cron every minute", () => {
	const { hook } = run({});
	assert.strictEqual(hook.crons.get(CRON).schedule, "* * * * *");
});

test("fills details for a new show", () => {
	const { app, hook } = run({ series: [{ anime_id: 61987, title: "Show", list_status: { status: "watching" } }] });
	const record = app.records("anime_series")[0];
	const details = JSON.parse(JSON.stringify(record.get("details")));
	assert.strictEqual(details.trailer_youtube_id, "YvNvvUeCztE");
	const manga = details.relations.filter((r) => r.type === "manga");
	assert.deepStrictEqual(
		manga.map((r) => r.mal_id),
		[86769],
	);
	assert.strictEqual(manga[0].url, "https://myanimelist.net/manga/86769");
	assert.strictEqual(record.get("details_fetched_at"), NOW.toISOString());
	assert.strictEqual(JSON.parse(record.getString("sync_state")).details.failures, 0);
	assert.strictEqual(statusOf(app, "details").get("last_success_at"), NOW.toISOString());
	assert.strictEqual(statusOf(app, "manga_relations").get("last_success_at"), NOW.toISOString());
	// MAL details, AniList, then manga 86769 and 107562, with a gap between every two requests
	assert.strictEqual(hook.httpCalls.length, 4);
	assert.deepStrictEqual(hook.sleeps, [1000, 1000, 1000]);
});

test("a MAL details failure keeps old details and backs off", () => {
	const old = { trailer_youtube_id: "old", relations: [] };
	const { app, hook } = run({
		series: [{ anime_id: 61987, details: old, details_fetched_at: ago(48 * 3600000) }],
		http: router({ mal: () => respond(500, "oops") }),
	});
	const record = app.records("anime_series")[0];
	assert.deepStrictEqual(JSON.parse(JSON.stringify(record.get("details"))), old);
	assert.strictEqual(record.get("details_fetched_at"), ago(48 * 3600000));
	const state = JSON.parse(record.getString("sync_state")).details;
	assert.strictEqual(state.failures, 1);
	assert.strictEqual(state.retry_after, new Date(NOW.getTime() + 15 * MINUTE).toISOString());
	assert.strictEqual(state.last_error, "MAL details status 500 (anime 61987)");
	assert.strictEqual(statusOf(app, "details").get("consecutive_failures"), 1);
	assert.strictEqual(hook.httpCalls.length, 1);
});

test("a null MAL answer counts as a failed details fetch", () => {
	const { app } = run({
		series: [{ anime_id: 61987 }],
		http: router({ mal: () => respond(200, "null") }),
	});
	const record = app.records("anime_series")[0];
	assert.strictEqual(record.get("details"), undefined);
	assert.strictEqual(JSON.parse(record.getString("sync_state")).details.failures, 1);
});

test("an AniList failure keeps old manga relations", () => {
	const oldManga = {
		relation: "Adaptation",
		type: "manga",
		mal_id: 86769,
		name: "Old name",
		url: "https://myanimelist.net/manga/86769",
		image_url: null,
	};
	const { app } = run({
		series: [{ anime_id: 61987, details: { trailer_youtube_id: null, relations: [oldManga] } }],
		http: router({ anilist: () => respond(500, "oops") }),
	});
	const record = app.records("anime_series")[0];
	const details = JSON.parse(JSON.stringify(record.get("details")));
	assert.deepStrictEqual(
		details.relations.filter((r) => r.type === "manga"),
		[oldManga],
	);
	assert.ok(details.relations.some((r) => r.type === "anime"));
	assert.strictEqual(record.get("details_fetched_at"), NOW.toISOString());
	const status = statusOf(app, "manga_relations");
	assert.strictEqual(status.get("consecutive_failures"), 1);
	assert.strictEqual(status.get("last_error"), "AniList relations status 500 (anime 61987)");
});

test("handles at most 3 shows per run, never fetched first", () => {
	const series = [
		{ anime_id: 1, details_fetched_at: ago(30 * 3600000) },
		{ anime_id: 2, details_fetched_at: ago(40 * 3600000) },
		{ anime_id: 3 },
		{ anime_id: 4, details_fetched_at: ago(50 * 3600000) },
		{ anime_id: 5 },
	];
	const { app } = run({ series, http: router({ anilist: () => respond(200, { data: { Media: { relations: { edges: [] } } } }) }) });
	const fetched = app.records("anime_series").filter((r) => r.get("details_fetched_at") === NOW.toISOString());
	assert.deepStrictEqual(
		fetched.map((r) => r.get("anime_id")),
		[3, 4, 5],
	);
});

test("a failing show does not stop the next one", () => {
	const { app } = run({
		series: [{ anime_id: 1 }, { anime_id: 61987 }],
		http: router({ mal: (opts) => (opts.url.includes("/anime/1?") ? respond(500, "oops") : respond(200, malDetails)) }),
	});
	const rows = app.records("anime_series");
	assert.strictEqual(rows[0].get("details"), undefined);
	assert.strictEqual(rows[1].get("details_fetched_at"), NOW.toISOString());
});

test("a missing MAL client id is reported once and changes nothing", () => {
	const { app, hook } = run({ series: [{ anime_id: 1 }, { anime_id: 2 }], env: {} });
	assert.strictEqual(hook.httpCalls.length, 0);
	for (const record of app.records("anime_series")) assert.strictEqual(record.get("sync_state"), undefined);
	const status = statusOf(app, "details");
	assert.strictEqual(status.get("consecutive_failures"), 1);
	assert.strictEqual(status.get("last_error"), "MAL_CLIENT_ID is not set");
});

test("shows that are not due cause no requests", () => {
	const { hook } = run({ series: [{ anime_id: 1, details_fetched_at: ago(MINUTE) }] });
	assert.strictEqual(hook.httpCalls.length, 0);
});
