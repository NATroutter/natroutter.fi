// A log call must never change what a sync run does. Every scenario runs twice, once with the normal logger
// and once with a logger that throws on every call, and both runs must leave the same records and alerts.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");

const HOOKS = path.join(__dirname, "..", "..", ".pb_hooks");
const FIXTURES = path.join(__dirname, "..", "fixtures");
const NOW = new Date("2026-11-07T12:00:00.000Z");
const GOTIFY_URL = "https://gotify.test";
const ENV = { MAL_CLIENT_ID: "client-id", GOTIFY_URL, GOTIFY_TOKEN: "tok" };

const json = (...parts) => JSON.parse(fs.readFileSync(path.join(FIXTURES, ...parts), "utf8"));
const text = (...parts) => fs.readFileSync(path.join(FIXTURES, ...parts), "utf8");
const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();

// Two failures already on record, so one more failure sends an alert that the test can compare
const failingStatus = (kind) => ({ kind, consecutive_failures: 2, alerting: false });

// Gotify answers 200, every other URL goes to the scenario's route
const withGotify = (route) => (opts) => (opts.url.startsWith(GOTIFY_URL) ? respond(200, {}) : route(opts));

function breakLogger(app) {
	const state = { calls: 0 };
	const fail = () => {
		state.calls++;
		throw new Error("logger down");
	};
	app.logger = () => ({ debug: fail, info: fail, warn: fail, error: fail });
	return state;
}

// Runs the cron of one hook file and keeps a thrown error instead of failing the test right away
function runCron(app, file, cron, route) {
	const hook = loadHook(path.join(HOOKS, file), { app, http: withGotify(route), env: ENV, now: NOW });
	let error = null;
	try {
		hook.runCron(cron);
	} catch (err) {
		error = err;
	}
	return { hook, error };
}

// scenario: the hook file and cron, the seed collections, the route of the compared run, and optionally a route for a
// normal run made first (before) and a change to the app after it (prepare)
function assertLogSafe(scenario) {
	const outcome = (broken) => {
		const app = createFakeApp(scenario.collections());
		if (scenario.before) runCron(app, scenario.file, scenario.cron, scenario.before);
		if (scenario.prepare) scenario.prepare(app);
		const logger = broken ? breakLogger(app) : null;
		const { hook, error } = runCron(app, scenario.file, scenario.cron, scenario.route);
		const alerts = hook.httpCalls.filter((call) => call.url.startsWith(GOTIFY_URL)).map((call) => call.body);
		return { app, error, alerts, logger };
	};
	const normal = outcome(false);
	const broken = outcome(true);
	assert.strictEqual(normal.error, null);
	assert.ok(normal.app.logs.length > 0, "the scenario writes log lines");
	assert.ok(broken.logger.calls > 0, "the broken logger was called");
	assert.strictEqual(broken.error, null);
	assert.deepStrictEqual(broken.app.snapshot(), normal.app.snapshot());
	assert.deepStrictEqual(broken.alerts, normal.alerts);
	return normal;
}

const malDetails = json("mal-api", "anime-61987-details.json");
const anilistRelations = json("anilist", "anime-61987-relations.json");
const manga86769 = json("mal-api", "manga-86769.json");

test("a throwing logger leaves the details run unchanged", () => {
	const normal = assertLogSafe({
		file: "animeDetailsSync.pb.js",
		cron: "Sync Anime Details",
		collections: () => ({
			collections: {
				anime_series: [
					{ anime_id: 1, title: "Broken" },
					{ anime_id: 61987, title: "Show" },
				],
				sync_status: [failingStatus("details")],
			},
		}),
		// Anime 1 fails at MAL, every manga but 86769 is a 404 that writes a warning before the show is saved
		route: (opts) => {
			if (opts.url.startsWith("https://graphql.anilist.co")) return respond(200, anilistRelations);
			if (opts.url.includes("/v2/manga/86769")) return respond(200, manga86769);
			if (opts.url.includes("/v2/manga/")) return respond(404, { error: "not_found" });
			if (opts.url.includes("/v2/anime/1?")) return respond(500, "oops");
			return respond(200, malDetails);
		},
	});
	const series = normal.app.records("anime_series");
	assert.strictEqual(JSON.parse(series[0].getString("sync_state")).details.failures, 1);
	assert.ok(series[1].get("details_fetched_at"));
	assert.strictEqual(normal.alerts.length, 1);
	assert.ok(normal.app.logs.some(([level]) => level === "warn"));
});

const listEntry = (id, title) => ({ node: { id, title }, list_status: { status: "watching", score: 8 } });

test("a throwing logger leaves a failed list fetch unchanged", () => {
	const normal = assertLogSafe({
		file: "animeListSync.pb.js",
		cron: "Sync Anime List",
		collections: () => ({ collections: { anime_series: [], sync_status: [failingStatus("list")] } }),
		route: () => respond(503, "busy"),
	});
	assert.strictEqual(normal.alerts.length, 1);
});

test("a throwing logger leaves a list run with a failed save unchanged", () => {
	const normal = assertLogSafe({
		file: "animeListSync.pb.js",
		cron: "Sync Anime List",
		collections: () => ({ collections: { anime_series: [], sync_status: [failingStatus("list")] } }),
		prepare: (app) => {
			const save = app.save;
			app.save = (record) => {
				if (record.collectionName === "anime_series" && record.get("anime_id") === 1) throw new Error("disk full");
				save(record);
			};
		},
		route: () => respond(200, { data: [listEntry(1, "One"), listEntry(2, "Two")] }),
	});
	assert.deepStrictEqual(
		normal.app.records("anime_series").map((record) => record.get("anime_id")),
		[2],
	);
	assert.strictEqual(normal.alerts.length, 1);
});

const PROFILE = text("mal", "profile-favorites.html");

test("a throwing logger leaves a failed favorites fetch unchanged", () => {
	const normal = assertLogSafe({
		file: "animeFavorites.pb.js",
		cron: "Update Anime Favorites",
		collections: () => ({ collections: { sync_status: [failingStatus("favorites")] } }),
		route: () => respond(503, "busy"),
	});
	assert.strictEqual(normal.alerts.length, 1);
});

test("a throwing logger leaves a favorites run that keeps one cached list unchanged", () => {
	const normal = assertLogSafe({
		file: "animeFavorites.pb.js",
		cron: "Update Anime Favorites",
		collections: () => ({ collections: {} }),
		// The first run caches both lists, then the anime section is renamed and only the characters change
		before: () => respond(200, PROFILE),
		prepare: (app) => {
			const record = app.records("anime_favorites")[0];
			const data = record.get("data");
			data.data.characters = data.data.characters.slice(1);
			record.set("data", data);
		},
		route: () => respond(200, PROFILE.replace('id="anime_favorites"', 'id="anime_favs"')),
	});
	const data = normal.app.records("anime_favorites")[0].get("data");
	assert.strictEqual(data.data.anime.length, 8);
	assert.strictEqual(data.data.characters.length, 4);
	assert.strictEqual(normal.alerts.length, 1);
});

const RSS = text("mal", "rss-rwe.xml");

test("a throwing logger leaves a failed history fetch unchanged", () => {
	const normal = assertLogSafe({
		file: "animeHistory.pb.js",
		cron: "Update Anime History",
		collections: () => ({ collections: { sync_status: [failingStatus("history")] } }),
		route: () => respond(503, ""),
	});
	assert.strictEqual(normal.alerts.length, 1);
});

test("a throwing logger leaves a history run with an unreadable item unchanged", () => {
	const feed = RSS.replace("<item>", "<item><title>Broken</title></item><item>");
	const normal = assertLogSafe({
		file: "animeHistory.pb.js",
		cron: "Update Anime History",
		collections: () => ({ collections: {} }),
		route: () => respond(200, feed),
	});
	assert.strictEqual(normal.app.records("anime_history").length, 1);
	assert.ok(normal.app.logs.some(([level]) => level === "warn"));
});

const castFixture = json("mal-api", "anime-61987-characters.json");

test("a throwing logger leaves the cast run unchanged", () => {
	const normal = assertLogSafe({
		file: "animeCastSync.pb.js",
		cron: "Sync Anime Cast",
		collections: () => ({
			collections: {
				anime_series: [
					{ anime_id: 1, title: "Broken" },
					{ anime_id: 61987, title: "Show" },
				],
				anime_characters: [],
				sync_status: [failingStatus("cast")],
			},
		}),
		route: (opts) => (opts.url.includes("/v2/anime/1/") ? respond(500, "oops") : respond(200, castFixture)),
	});
	const series = normal.app.records("anime_series");
	assert.strictEqual(JSON.parse(series[0].getString("sync_state")).cast.failures, 1);
	assert.strictEqual(series[1].getStringSlice("characters").length, 32);
	assert.strictEqual(normal.alerts.length, 1);
});

test("a throwing logger leaves the voices run unchanged", () => {
	const normal = assertLogSafe({
		file: "animeVoicesSync.pb.js",
		cron: "Sync Anime Voices",
		collections: () => ({
			collections: {
				anime_series: [{ anime_id: 1, title: "Broken", cast_fetched_at: ago(3600000) }],
				anime_characters: [],
				sync_status: [failingStatus("voices")],
			},
		}),
		route: () => respond(500, "oops"),
	});
	const series = normal.app.records("anime_series")[0];
	assert.strictEqual(JSON.parse(series.getString("sync_state")).voices.failures, 1);
	assert.strictEqual(normal.alerts.length, 1);
});

test("a list entry whose change fields cannot be built is still saved", () => {
	const app = createFakeApp({
		collections: {
			anime_series: [{ anime_id: 1, title: "Old", list_status: { status: "plan_to_watch" } }],
			sync_status: [],
		},
	});
	const stored = app.records("anime_series")[0];
	const getString = stored.getString;
	stored.getString = (field) => {
		if (field === "list_status" || field === "title") throw new Error("unreadable field");
		return getString(field);
	};
	const { error } = runCron(app, "animeListSync.pb.js", "Sync Anime List", () =>
		respond(200, { data: [listEntry(1, "One")] }),
	);
	assert.strictEqual(error, null);
	assert.strictEqual(stored.get("title"), "One");
	assert.strictEqual(stored.get("list_status_synced_at"), NOW.toISOString());
	const summary = app.logs.find(([level, message]) => level === "info" && message.startsWith("[AnimeListSync]"));
	assert.strictEqual(summary[1], "[AnimeListSync] 1 list entries, 0 changed, 0 new");
	assert.strictEqual(app.records("sync_status")[0].get("last_success_at"), NOW.toISOString());
});
