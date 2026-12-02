// Health, totals, idle heartbeats and the watchdog summary on the anime sync log lines.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");
const { buildCharacterData } = require("../../.pb_hooks/lib/characters.js");

const HOOKS = path.join(__dirname, "..", "..", ".pb_hooks");
const FIXTURES = path.join(__dirname, "..", "fixtures");
const NOW = new Date("2026-11-07T12:00:00.000Z");
const MINUTE = 60000;
const HOUR = 3600000;
const DAY = 86400000;

const fixture = (...parts) => JSON.parse(fs.readFileSync(path.join(FIXTURES, ...parts), "utf8"));
const text = (...parts) => fs.readFileSync(path.join(FIXTURES, ...parts), "utf8");
const malDetails = fixture("mal-api", "anime-61987-details.json");
const anilistRelations = fixture("anilist", "anime-61987-relations.json");
const manga86769 = fixture("mal-api", "manga-86769.json");
const castFixture = fixture("mal-api", "anime-61987-characters.json");
const charactersPage = text("mal", "anime-61987-characters.html");
const profile = text("mal", "profile-favorites.html");
const rss = text("mal", "rss-rwe.xml");

const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();
const later = (ms) => new Date(NOW.getTime() + ms).toISOString();

function start(file, cron, { collections, http, env }) {
	const app = createFakeApp({ collections });
	const hook = loadHook(path.join(HOOKS, file), { app, http, env: env || {}, now: NOW });
	hook.runCron(cron);
	return { app, hook };
}

const linesOf = (app, level, prefix) => app.logs.filter(([l, message]) => l === level && message.startsWith(prefix));

const healthOk = (lastSuccessAt) => ({
	consecutive_failures: 0,
	alerting: false,
	last_success_at: lastSuccessAt,
	last_failure_at: null,
	last_error: "",
});

// ---- details ----

function routeDetails(opts) {
	if (opts.url.startsWith("https://graphql.anilist.co")) return respond(200, anilistRelations);
	if (opts.url.includes("/v2/manga/86769")) return respond(200, manga86769);
	if (opts.url.includes("/v2/manga/")) return respond(404, { error: "not_found" });
	return respond(200, malDetails);
}

const DETAILS = ["animeDetailsSync.pb.js", "Sync Anime Details"];
const MAL_ENV = { MAL_CLIENT_ID: "client-id" };

test("details summary carries health and totals", () => {
	const { app } = start(...DETAILS, {
		collections: {
			anime_series: [
				{ anime_id: 61987, title: "Show" },
				{
					anime_id: 2,
					title: "Done",
					details_fetched_at: ago(HOUR),
					cast_fetched_at: ago(HOUR),
					voices_fetched_at: ago(HOUR),
					dubbed: true,
				},
				{ anime_id: 3, title: "Other", details_fetched_at: ago(HOUR) },
			],
			sync_status: [],
		},
		http: routeDetails,
		env: MAL_ENV,
	});
	const lines = linesOf(app, "info", "[AnimeDetailsSync]");
	assert.strictEqual(lines.length, 1);
	const fields = lines[0][2];
	assert.strictEqual(lines[0][1], "[AnimeDetailsSync] updated 1 shows, 0 failed, 0 still missing details");
	assert.deepStrictEqual(fields.totals, { series: 3, with_details: 3, with_cast: 1, with_voices: 1, dubbed: 1 });
	assert.deepStrictEqual(fields.health, healthOk(NOW.toISOString()));
	assert.deepStrictEqual(fields.health_manga_relations, healthOk(NOW.toISOString()));
});

test("details health shows the failure streak after a failed run", () => {
	const { app } = start(...DETAILS, {
		collections: {
			anime_series: [{ anime_id: 61987, title: "Show" }],
			sync_status: [
				{ kind: "details", consecutive_failures: 1, alerting: false, last_success_at: ago(DAY), last_error: "old" },
			],
		},
		http: (opts) => (opts.url.includes("/v2/anime/") ? respond(500, "oops") : routeDetails(opts)),
		env: MAL_ENV,
	});
	const fields = linesOf(app, "info", "[AnimeDetailsSync]")[0][2];
	assert.deepStrictEqual(fields.health, {
		consecutive_failures: 2,
		alerting: false,
		last_success_at: ago(DAY),
		last_failure_at: NOW.toISOString(),
		last_error: "MAL details status 500 (anime 61987)",
	});
	assert.deepStrictEqual(fields.totals, { series: 1, with_details: 0, with_cast: 0, with_voices: 0, dubbed: 0 });
});

test("details error line for a missing client id carries health", () => {
	const { app } = start(...DETAILS, { collections: { anime_series: [], sync_status: [] }, http: routeDetails });
	const lines = linesOf(app, "error", "[AnimeDetailsSync] details sync skipped");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][2].health.consecutive_failures, 1);
	assert.strictEqual(lines[0][2].health.last_error, "MAL_CLIENT_ID is not set");
});

test("an idle details run writes one debug heartbeat and no info line", () => {
	const { app, hook } = start(...DETAILS, {
		collections: {
			anime_series: [
				{ anime_id: 1, title: "Fresh", details_fetched_at: ago(HOUR) },
				{
					anime_id: 2,
					title: "Backoff",
					details_fetched_at: ago(30 * HOUR),
					sync_state: { details: { failures: 2, retry_after: later(2 * HOUR), last_error: "x" } },
				},
			],
			sync_status: [
				{
					kind: "details",
					consecutive_failures: 2,
					alerting: false,
					last_success_at: ago(3 * HOUR),
					last_failure_at: ago(HOUR),
					last_error: "boom",
				},
			],
		},
		http: routeDetails,
		env: MAL_ENV,
	});
	assert.strictEqual(hook.httpCalls.length, 0);
	assert.strictEqual(linesOf(app, "info", "[AnimeDetailsSync]").length, 0);
	const lines = linesOf(app, "debug", "[AnimeDetailsSync]");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeDetailsSync] nothing due, 0 still missing details");
	const fields = lines[0][2];
	assert.strictEqual(typeof fields.durationMs, "number");
	delete fields.durationMs;
	assert.deepStrictEqual(fields, {
		remaining: 0,
		totals: { series: 2, with_details: 2, with_cast: 0, with_voices: 0, dubbed: 0 },
		health: {
			consecutive_failures: 2,
			alerting: false,
			last_success_at: ago(3 * HOUR),
			last_failure_at: ago(HOUR),
			last_error: "boom",
		},
		next_due_at: later(2 * HOUR),
	});
});

test("an idle run with no series reports a null next_due_at and a null health", () => {
	const { app } = start(...DETAILS, {
		collections: { anime_series: [], sync_status: [] },
		http: routeDetails,
		env: MAL_ENV,
	});
	const fields = linesOf(app, "debug", "[AnimeDetailsSync]")[0][2];
	assert.strictEqual(fields.next_due_at, null);
	assert.strictEqual(fields.health, null);
	assert.strictEqual(fields.remaining, 0);
});

// ---- cast ----

const CAST = ["animeCastSync.pb.js", "Sync Anime Cast"];

test("cast summary carries health and totals", () => {
	const { app } = start(...CAST, {
		collections: {
			anime_series: [
				{ anime_id: 61987, title: "Show" },
				{ anime_id: 2, title: "Other", voices_fetched_at: ago(HOUR) },
			],
			anime_characters: [],
			sync_status: [],
		},
		http: () => respond(200, castFixture),
		env: MAL_ENV,
	});
	const lines = linesOf(app, "info", "[AnimeCastSync]");
	assert.strictEqual(lines.length, 1);
	const fields = lines[0][2];
	assert.strictEqual(fields.totals.series, 2);
	assert.deepStrictEqual(fields.totals, { series: 2, with_details: 0, with_cast: 2, with_voices: 1, dubbed: 0 });
	assert.deepStrictEqual(fields.health, healthOk(NOW.toISOString()));
});

test("an idle cast run writes one debug heartbeat", () => {
	const { app } = start(...CAST, {
		collections: {
			anime_series: [{ anime_id: 1, title: "Fresh", cast_fetched_at: ago(2 * HOUR) }],
			anime_characters: [],
			sync_status: [],
		},
		http: () => respond(200, castFixture),
		env: MAL_ENV,
	});
	assert.strictEqual(linesOf(app, "info", "[AnimeCastSync]").length, 0);
	const lines = linesOf(app, "debug", "[AnimeCastSync]");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeCastSync] nothing due, 0 still missing cast");
	assert.strictEqual(lines[0][2].next_due_at, later(22 * HOUR));
	assert.deepStrictEqual(lines[0][2].totals, { series: 1, with_details: 0, with_cast: 1, with_voices: 0, dubbed: 0 });
});

// ---- voices ----

const VOICES = ["animeVoicesSync.pb.js", "Sync Anime Voices"];

function castMeta() {
	const meta = {};
	for (const entry of castFixture.data) meta[String(entry.node.id)] = { role: entry.role, favorites: 1 };
	return meta;
}

function castRecords() {
	return castFixture.data.map((entry) => ({
		id: "c" + entry.node.id,
		character_id: entry.node.id,
		data: buildCharacterData(entry.node, null),
	}));
}

test("voices summary carries health and totals with the run's dub flag applied", () => {
	const { app } = start(...VOICES, {
		collections: {
			anime_series: [
				{ anime_id: 61987, title: "Show", cast_fetched_at: ago(HOUR), character_meta: castMeta() },
				{ anime_id: 2, title: "Dubbed", dubbed: true, voices_fetched_at: ago(HOUR), cast_fetched_at: ago(HOUR) },
			],
			anime_characters: castRecords(),
			sync_status: [],
		},
		http: () => respond(200, charactersPage),
		env: {},
	});
	const lines = linesOf(app, "info", "[AnimeVoicesSync]");
	assert.strictEqual(lines.length, 1);
	const fields = lines[0][2];
	assert.deepStrictEqual(fields.totals, { series: 2, with_details: 0, with_cast: 2, with_voices: 2, dubbed: 2 });
	assert.deepStrictEqual(fields.health, healthOk(NOW.toISOString()));
});

test("an idle voices run writes one debug heartbeat", () => {
	const { app } = start(...VOICES, {
		collections: {
			anime_series: [
				{ anime_id: 1, title: "Fresh", cast_fetched_at: ago(HOUR), voices_fetched_at: ago(HOUR) },
				{ anime_id: 2, title: "No cast yet" },
			],
			anime_characters: [],
			sync_status: [],
		},
		http: () => respond(200, charactersPage),
		env: {},
	});
	assert.strictEqual(linesOf(app, "info", "[AnimeVoicesSync]").length, 0);
	const lines = linesOf(app, "debug", "[AnimeVoicesSync]");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeVoicesSync] nothing due, 1 still missing voices");
	assert.strictEqual(lines[0][2].remaining, 1);
	assert.strictEqual(lines[0][2].next_due_at, later(23 * HOUR));
});

// ---- list ----

const LIST = ["animeListSync.pb.js", "Sync Anime List"];
const listEntry = (id, title) => ({ node: { id, title }, list_status: { status: "watching", score: 8 } });

test("list summary carries totals and health", () => {
	const { app } = start(...LIST, {
		collections: {
			anime_series: [
				{
					anime_id: 1,
					title: "One",
					list_status: { status: "watching", score: 8 },
					list_status_synced_at: ago(10 * MINUTE),
				},
				{ anime_id: 2, title: "Two", list_status: { status: "watching", score: 8 } },
			],
			sync_status: [],
		},
		http: () => respond(200, { data: [listEntry(1, "One"), listEntry(2, "Two"), listEntry(3, "Three")] }),
		env: MAL_ENV,
	});
	const lines = linesOf(app, "info", "[AnimeListSync]");
	assert.strictEqual(lines.length, 1);
	assert.deepStrictEqual(lines[0][2].totals, { list_entries: 3, series_before: 2, series_after: 3 });
	assert.deepStrictEqual(lines[0][2].health, healthOk(NOW.toISOString()));
});

test("a failed list run's error line carries health", () => {
	const { app } = start(...LIST, {
		collections: { anime_series: [], sync_status: [] },
		http: () => respond(503, "down"),
		env: MAL_ENV,
	});
	const lines = linesOf(app, "error", "[AnimeListSync] MAL list status 503");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][2].health.consecutive_failures, 1);
	assert.strictEqual(lines[0][2].health.last_error, "MAL list status 503");
});

test("a list run inside the skip window writes one debug line", () => {
	const { app, hook } = start(...LIST, {
		collections: {
			anime_series: [{ anime_id: 1, title: "One", list_status_synced_at: ago(2 * MINUTE) }],
			sync_status: [{ kind: "list", consecutive_failures: 0, alerting: false, last_success_at: ago(2 * MINUTE) }],
		},
		http: () => respond(200, { data: [listEntry(1, "One")] }),
		env: MAL_ENV,
	});
	assert.strictEqual(hook.httpCalls.length, 0);
	assert.strictEqual(linesOf(app, "info", "[AnimeListSync]").length, 0);
	const lines = linesOf(app, "debug", "[AnimeListSync]");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeListSync] skipped, last sync 2 minutes ago");
	assert.deepStrictEqual(lines[0][2], {
		last_synced_at: ago(2 * MINUTE),
		next_sync_after: later(3 * MINUTE),
		health: healthOk(ago(2 * MINUTE)),
	});
});

// ---- favorites and history ----

test("favorites summary carries totals and health", () => {
	const { app } = start("animeFavorites.pb.js", "Update Anime Favorites", {
		collections: {},
		http: () => respond(200, profile),
	});
	const lines = linesOf(app, "info", "[AnimeFavorites]");
	assert.strictEqual(lines.length, 1);
	assert.deepStrictEqual(lines[0][2].totals, { anime: 8, characters: 4 });
	assert.deepStrictEqual(lines[0][2].health, healthOk(NOW.toISOString()));
});

test("a failed favorites run's error line carries health", () => {
	const { app } = start("animeFavorites.pb.js", "Update Anime Favorites", {
		collections: {},
		http: () => respond(500, "oops"),
	});
	const lines = linesOf(app, "error", "[AnimeFavorites]");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][2].health.consecutive_failures, 1);
	assert.ok(!("totals" in lines[0][2]));
});

test("history summary carries totals and health", () => {
	const { app } = start("animeHistory.pb.js", "Update Anime History", {
		collections: {},
		http: () => respond(200, rss),
	});
	const lines = linesOf(app, "info", "[AnimeHistory]");
	assert.strictEqual(lines.length, 1);
	assert.deepStrictEqual(lines[0][2].totals, { entries: 50 });
	assert.deepStrictEqual(lines[0][2].health, healthOk(NOW.toISOString()));
});

test("a failed history run's error line carries health", () => {
	const { app } = start("animeHistory.pb.js", "Update Anime History", {
		collections: {},
		http: () => respond(500, "oops"),
	});
	const lines = linesOf(app, "error", "[AnimeHistory]");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][2].health.consecutive_failures, 1);
});

// ---- watchdog ----

const WATCHDOG = ["animeWatchdog.pb.js", "Anime Watchdog"];
const GOTIFY = { GOTIFY_URL: "https://gotify.example", GOTIFY_TOKEN: "secret-token" };
const ok = (kind, lastSuccessAt) => ({
	kind,
	last_success_at: lastSuccessAt,
	consecutive_failures: 0,
	alerting: false,
});

test("the watchdog writes one summary with a stale and a fresh kind", () => {
	const { app } = start(...WATCHDOG, {
		collections: {
			sync_status: [ok("list", ago(31 * MINUTE)), ok("favorites", ago(HOUR))],
			anime_series: [],
		},
		http: () => respond(200, { id: 1 }),
		env: GOTIFY,
	});
	const lines = linesOf(app, "info", "[AnimeWatchdog]");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeWatchdog] checked 2 kinds, 1 stale");
	assert.deepStrictEqual(lines[0][2], {
		kinds: [
			{
				kind: "list",
				last_success_at: ago(31 * MINUTE),
				age_minutes: 31,
				threshold_minutes: 30,
				stale: true,
				alerting: true,
			},
			{
				kind: "favorites",
				last_success_at: ago(HOUR),
				age_minutes: 60,
				threshold_minutes: 180,
				stale: false,
				alerting: false,
			},
		],
	});
});

test("the watchdog summary covers the per show kinds by their oldest fetch", () => {
	const { app } = start(...WATCHDOG, {
		collections: {
			sync_status: [ok("details", ago(HOUR))],
			anime_series: [
				{ anime_id: 1, details_fetched_at: ago(3 * DAY), cast_fetched_at: ago(HOUR), voices_fetched_at: ago(HOUR) },
			],
		},
		http: () => respond(200, { id: 1 }),
		env: GOTIFY,
	});
	const lines = linesOf(app, "info", "[AnimeWatchdog]");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeWatchdog] checked 3 kinds, 1 stale");
	assert.deepStrictEqual(lines[0][2].kinds, [
		{
			kind: "details",
			last_success_at: ago(HOUR),
			age_minutes: 4320,
			threshold_minutes: 2880,
			stale: true,
			alerting: true,
		},
		{ kind: "cast", last_success_at: null, age_minutes: 60, threshold_minutes: 2880, stale: false, alerting: false },
		{ kind: "voices", last_success_at: null, age_minutes: 60, threshold_minutes: 2880, stale: false, alerting: false },
	]);
});

test("a watchdog run with nothing to check still writes its summary", () => {
	const { app } = start(...WATCHDOG, {
		collections: { sync_status: [], anime_series: [] },
		http: () => respond(200, {}),
	});
	const lines = linesOf(app, "info", "[AnimeWatchdog]");
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeWatchdog] checked 0 kinds, 0 stale");
	assert.deepStrictEqual(lines[0][2], { kinds: [] });
});
