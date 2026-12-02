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
		if (url.startsWith("https://graphql.anilist.co"))
			return over.anilist ? over.anilist(opts) : respond(200, anilistRelations);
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
	const { app } = run({
		series,
		http: router({ anilist: () => respond(200, { data: { Media: { relations: { edges: [] } } } }) }),
	});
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

const infoLines = (app) =>
	app.logs.filter(([level, message]) => level === "info" && message.startsWith("[AnimeDetailsSync]"));
const errorLines = (app) =>
	app.logs.filter(([level, message]) => level === "error" && message.startsWith("[AnimeDetailsSync]"));

test("a run with work writes one summary line with a field by field show entry", () => {
	const { app } = run({ series: [{ anime_id: 61987, title: "Show", list_status: { status: "watching" } }] });
	const details = JSON.parse(JSON.stringify(app.records("anime_series")[0].get("details")));
	const animeCount = details.relations.filter((r) => r.type === "anime").length;
	const mangaCount = details.relations.filter((r) => r.type === "manga").length;
	const coverCount = details.relations.filter((r) => r.type === "manga" && r.image_url).length;
	assert.ok(animeCount > 0);
	assert.strictEqual(mangaCount, 1);

	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	const [, message, fields] = lines[0];
	assert.strictEqual(message, "[AnimeDetailsSync] updated 1 shows, 0 failed, 0 still missing details");
	assert.strictEqual(typeof fields.durationMs, "number");
	assert.strictEqual(fields.requests, 4);
	assert.strictEqual(fields.updated, 1);
	assert.strictEqual(fields.failed, 0);
	assert.strictEqual(fields.remaining, 0);
	assert.strictEqual(fields.shows.length, 1);
	const show = fields.shows[0];
	assert.strictEqual(show.anime_id, 61987);
	assert.strictEqual(show.title, "Show");
	assert.strictEqual(show.result, "updated");
	assert.strictEqual(show.trailer, true);
	assert.strictEqual(show.anime_relations, animeCount);
	assert.strictEqual(show.manga_relations, mangaCount);
	assert.strictEqual(show.manga_covers, coverCount);
	assert.strictEqual(show.anilist, "ok");
	assert.deepStrictEqual(Object.keys(show).sort(), [
		"anilist",
		"anime_id",
		"anime_relations",
		"manga_covers",
		"manga_relations",
		"result",
		"title",
		"trailer",
	]);
});

test("a skipped manga is a warn line with the show and status fields", () => {
	const { app } = run({ series: [{ anime_id: 61987, title: "Show" }] });
	const warning = app.logs.find(([level, message]) => level === "warn" && /manga 107562/.test(message));
	assert.ok(warning);
	assert.strictEqual(warning[2].anime_id, 61987);
	assert.strictEqual(warning[2].title, "Show");
	assert.strictEqual(warning[2].status, 404);
});

test("a failed show is listed with its status and error and the error line has the same fields", () => {
	const { app } = run({
		series: [{ anime_id: 61987, title: "Show" }],
		http: router({ mal: () => respond(500, "oops") }),
	});
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeDetailsSync] updated 0 shows, 1 failed, 1 still missing details");
	assert.strictEqual(lines[0][2].requests, 1);
	assert.strictEqual(lines[0][2].updated, 0);
	assert.strictEqual(lines[0][2].failed, 1);
	assert.strictEqual(lines[0][2].remaining, 1);
	assert.deepStrictEqual(lines[0][2].shows, [
		{
			anime_id: 61987,
			title: "Show",
			result: "failed",
			error: "MAL details status 500 (anime 61987)",
			status: 500,
		},
	]);
	const errors = errorLines(app);
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0][2].anime_id, 61987);
	assert.strictEqual(errors[0][2].title, "Show");
	assert.strictEqual(errors[0][2].status, 500);
	assert.strictEqual(errors[0][2].error, "MAL details status 500 (anime 61987)");
});

test("a network error is a failed show with status 0", () => {
	const { app } = run({
		series: [{ anime_id: 61987, title: "Show" }],
		http: router({
			mal: () => {
				throw new Error("dial tcp timeout");
			},
		}),
	});
	const show = infoLines(app)[0][2].shows[0];
	assert.strictEqual(show.result, "failed");
	assert.strictEqual(show.status, 0);
	assert.strictEqual(show.error, "MAL details request failed: dial tcp timeout (anime 61987)");
});

test("an AniList failure still counts the show as updated and marks anilist failed", () => {
	const { app } = run({
		series: [{ anime_id: 61987, title: "Show" }],
		http: router({ anilist: () => respond(500, "oops") }),
	});
	const [, , fields] = infoLines(app)[0];
	assert.strictEqual(fields.updated, 1);
	assert.strictEqual(fields.shows[0].result, "updated");
	assert.strictEqual(fields.shows[0].anilist, "failed");
	const errors = errorLines(app);
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0][2].anime_id, 61987);
	assert.strictEqual(errors[0][2].title, "Show");
	assert.strictEqual(errors[0][2].status, 500);
	assert.strictEqual(errors[0][2].error, "AniList relations status 500 (anime 61987)");
});

test("remaining counts the shows that still have no details after the run", () => {
	const series = [1, 2, 3, 4, 5].map((id) => ({ anime_id: id, title: "Show " + id }));
	const { app } = run({
		series,
		http: router({ anilist: () => respond(200, { data: { Media: { relations: { edges: [] } } } }) }),
	});
	const [, message, fields] = infoLines(app)[0];
	assert.strictEqual(message, "[AnimeDetailsSync] updated 3 shows, 0 failed, 2 still missing details");
	assert.strictEqual(fields.remaining, 2);
	assert.strictEqual(fields.shows.length, 3);
});

test("an idle run writes no info line", () => {
	const idle = run({ series: [{ anime_id: 1, details_fetched_at: ago(MINUTE) }] });
	assert.deepStrictEqual(infoLines(idle.app), []);
	const empty = run({});
	assert.deepStrictEqual(infoLines(empty.app), []);
	const noClientId = run({ series: [{ anime_id: 1 }], env: {} });
	assert.deepStrictEqual(infoLines(noClientId.app), []);
	assert.strictEqual(errorLines(noClientId.app).length, 1);
	assert.strictEqual(errorLines(noClientId.app)[0][2].error, "MAL_CLIENT_ID is not set");
});

test("neither the MAL client id nor the Gotify token reaches a log line or field", () => {
	const env = {
		MAL_CLIENT_ID: "mal-client-secret",
		GOTIFY_URL: "https://gotify.test",
		GOTIFY_TOKEN: "gotify-token-secret",
	};
	const mal = router({ mal: () => respond(500, "oops") });
	const { app } = run({
		series: [{ anime_id: 61987, title: "Show", sync_state: {} }],
		status: [{ id: "s1", kind: "details", consecutive_failures: 2, alerting: false }],
		env,
		http: (opts) => (opts.url.startsWith("https://gotify.test") ? respond(200, {}) : mal(opts)),
	});
	assert.ok(app.logs.some(([level, message]) => level === "info" && message.startsWith("[Alerts]")));
	const text = JSON.stringify(app.logs);
	assert.ok(!text.includes("mal-client-secret"));
	assert.ok(!text.includes("gotify-token-secret"));
	assert.ok(!text.includes("gotify.test"));
});

const CAST_HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeCastSync.pb.js");
const castFixture = fixture("mal-api", "anime-61987-characters.json");

test("a cast save made while the details run waits for MAL survives the details save", () => {
	const app = createFakeApp({
		collections: {
			anime_series: [{ id: "s1", anime_id: 61987, title: "Show" }],
			anime_characters: [],
			sync_status: [],
		},
		copyOnRead: true,
	});
	const cast = loadHook(CAST_HOOK, {
		app,
		http: () => respond(200, castFixture),
		env: { MAL_CLIENT_ID: "client-id" },
		now: NOW,
	});
	const mal = router();
	let castRuns = 0;
	const hook = loadHook(HOOK, {
		app,
		http: (opts) => {
			if (opts.url.includes("/v2/anime/") && castRuns === 0) {
				castRuns++;
				cast.runCron("Sync Anime Cast");
			}
			return mal(opts);
		},
		env: { MAL_CLIENT_ID: "client-id" },
		now: NOW,
	});
	hook.runCron(CRON);
	assert.strictEqual(castRuns, 1);
	const record = app.records("anime_series")[0];
	assert.strictEqual(record.getStringSlice("characters").length, 32);
	assert.strictEqual(record.get("cast_fetched_at"), NOW.toISOString());
	assert.strictEqual(record.get("details_fetched_at"), NOW.toISOString());
	assert.strictEqual(JSON.parse(record.getString("details")).trailer_youtube_id, "YvNvvUeCztE");
	const state = JSON.parse(record.getString("sync_state"));
	assert.strictEqual(state.cast.failures, 0);
	assert.strictEqual(state.details.failures, 0);
});

test("a cast save made before a details failure survives the failure save", () => {
	const app = createFakeApp({
		collections: {
			anime_series: [{ id: "s1", anime_id: 61987, title: "Show" }],
			anime_characters: [],
			sync_status: [],
		},
		copyOnRead: true,
	});
	const cast = loadHook(CAST_HOOK, {
		app,
		http: () => respond(200, castFixture),
		env: { MAL_CLIENT_ID: "client-id" },
		now: NOW,
	});
	const hook = loadHook(HOOK, {
		app,
		http: () => {
			cast.runCron("Sync Anime Cast");
			return respond(500, "oops");
		},
		env: { MAL_CLIENT_ID: "client-id" },
		now: NOW,
	});
	hook.runCron(CRON);
	const record = app.records("anime_series")[0];
	assert.strictEqual(record.getStringSlice("characters").length, 32);
	assert.strictEqual(record.get("cast_fetched_at"), NOW.toISOString());
	const state = JSON.parse(record.getString("sync_state"));
	assert.strictEqual(state.cast.failures, 0);
	assert.strictEqual(state.details.failures, 1);
});

test("a show deleted during the run is a failed show and the next show is still saved", () => {
	const app = createFakeApp({
		collections: {
			anime_series: [
				{ id: "gone", anime_id: 1, title: "Gone" },
				{ id: "s2", anime_id: 61987, title: "Show" },
			],
			sync_status: [],
		},
		copyOnRead: true,
	});
	const mal = router();
	const hook = loadHook(HOOK, {
		app,
		http: (opts) => {
			if (opts.url.includes("/v2/anime/1?")) {
				const rows = app.records("anime_series");
				rows.splice(
					rows.findIndex((r) => r.id === "gone"),
					1,
				);
			}
			return mal(opts);
		},
		env: { MAL_CLIENT_ID: "client-id" },
		now: NOW,
	});
	hook.runCron(CRON);
	const rows = app.records("anime_series");
	assert.deepStrictEqual(
		rows.map((r) => r.id),
		["s2"],
	);
	assert.strictEqual(rows[0].get("details_fetched_at"), NOW.toISOString());
	const [, , fields] = infoLines(app)[0];
	assert.strictEqual(fields.updated, 1);
	assert.strictEqual(fields.failed, 1);
	assert.deepStrictEqual(fields.shows[0], {
		anime_id: 1,
		title: "Gone",
		result: "failed",
		error: "could not save anime 1",
		status: 0,
	});
	const gone = errorLines(app).find(([, , f]) => f.anime_id === 1);
	assert.match(gone[2].error, /no rows in result set/);
});

test("remaining leaves out the shows this run saved when finds return copies", () => {
	const app = createFakeApp({
		collections: { anime_series: [1, 2, 3, 4, 5].map((id) => ({ anime_id: id })), sync_status: [] },
		copyOnRead: true,
	});
	const hook = loadHook(HOOK, {
		app,
		http: router({ anilist: () => respond(200, { data: { Media: { relations: { edges: [] } } } }) }),
		env: { MAL_CLIENT_ID: "client-id" },
		now: NOW,
	});
	hook.runCron(CRON);
	assert.strictEqual(infoLines(app)[0][1], "[AnimeDetailsSync] updated 3 shows, 0 failed, 2 still missing details");
});

test("a run with 3 failing shows raises the details failure streak by one", () => {
	const { app } = run({
		series: [{ anime_id: 1 }, { anime_id: 2 }, { anime_id: 3 }],
		status: [{ id: "s1", kind: "details", consecutive_failures: 1, alerting: false }],
		http: router({ mal: () => respond(500, "oops") }),
	});
	const status = statusOf(app, "details");
	assert.strictEqual(status.get("consecutive_failures"), 2);
	assert.strictEqual(
		status.get("last_error"),
		"3 failures: MAL details status 500 (anime 1) | MAL details status 500 (anime 2) | MAL details status 500 (anime 3)",
	);
});

test("a run with one failing show records no details success", () => {
	const { app } = run({
		series: [{ anime_id: 1 }, { anime_id: 61987 }],
		http: router({ mal: (opts) => (opts.url.includes("/anime/1?") ? respond(500, "oops") : respond(200, malDetails)) }),
	});
	const status = statusOf(app, "details");
	assert.strictEqual(status.get("consecutive_failures"), 1);
	assert.strictEqual(status.get("last_success_at"), undefined);
	assert.strictEqual(app.records("anime_series")[1].get("details_fetched_at"), NOW.toISOString());
});

test("a details body without id or without related_anime is a failed fetch that changes nothing", () => {
	const noId = Object.assign({}, malDetails);
	delete noId.id;
	const noRelated = Object.assign({}, malDetails);
	delete noRelated.related_anime;
	const old = { trailer_youtube_id: "old", relations: [] };
	for (const body of [noId, noRelated]) {
		const { app } = run({
			series: [{ anime_id: 61987, title: "Show", details: old, details_fetched_at: ago(48 * 3600000) }],
			http: router({ mal: () => respond(200, body) }),
		});
		const record = app.records("anime_series")[0];
		assert.deepStrictEqual(JSON.parse(record.getString("details")), old);
		assert.strictEqual(record.get("details_fetched_at"), ago(48 * 3600000));
		const message = "MAL details were incomplete, id or related_anime is missing (anime 61987)";
		assert.strictEqual(JSON.parse(record.getString("sync_state")).details.last_error, message);
		assert.strictEqual(infoLines(app)[0][2].shows[0].error, message);
		assert.strictEqual(infoLines(app)[0][2].shows[0].status, 200);
	}
});

test("a null related_anime entry leaves the show updated", () => {
	const body = Object.assign({}, malDetails, { related_anime: [null].concat(malDetails.related_anime) });
	const { app } = run({ series: [{ anime_id: 61987 }], http: router({ mal: () => respond(200, body) }) });
	const record = app.records("anime_series")[0];
	assert.strictEqual(record.get("details_fetched_at"), NOW.toISOString());
	assert.strictEqual(JSON.parse(record.getString("details")).relations.filter((r) => r.type === "anime").length, 5);
	assert.strictEqual(JSON.parse(record.getString("sync_state")).details.failures, 0);
});

test("an unexpected error in one show marks it failed and the next show is still saved", () => {
	const app = createFakeApp({
		collections: { anime_series: [{ anime_id: 1, title: "Broken" }, { anime_id: 61987 }], sync_status: [] },
	});
	const broken = app.records("anime_series")[0];
	const getString = broken.getString;
	broken.getString = (field) => {
		if (field === "details") throw new Error("broken record");
		return getString(field);
	};
	const hook = loadHook(HOOK, { app, http: router(), env: { MAL_CLIENT_ID: "client-id" }, now: NOW });
	hook.runCron(CRON);
	const message = "unexpected error for anime 1: Error: broken record";
	assert.strictEqual(JSON.parse(getString("sync_state")).details.last_error, message);
	assert.strictEqual(app.records("anime_series")[1].get("details_fetched_at"), NOW.toISOString());
	const [, , fields] = infoLines(app)[0];
	assert.strictEqual(fields.updated, 1);
	assert.strictEqual(fields.failed, 1);
	assert.deepStrictEqual(fields.shows[0], {
		anime_id: 1,
		title: "Broken",
		result: "failed",
		error: message,
		status: 0,
	});
});

const oldManga = {
	relation: "Adaptation",
	type: "manga",
	mal_id: 86769,
	name: "Old name",
	url: "https://myanimelist.net/manga/86769",
	image_url: null,
};

test("an AniList 404 or null Media keeps the old manga relations and is neither a failure nor a success", () => {
	const answers = [
		() => respond(404, { data: { Media: null }, errors: [{ message: "Not Found.", status: 404 }] }),
		() => respond(200, { data: { Media: null } }),
	];
	for (const anilist of answers) {
		const { app } = run({
			series: [{ anime_id: 61987, title: "Show", details: { trailer_youtube_id: null, relations: [oldManga] } }],
			http: router({ anilist }),
		});
		const record = app.records("anime_series")[0];
		const details = JSON.parse(record.getString("details"));
		assert.deepStrictEqual(
			details.relations.filter((r) => r.type === "manga"),
			[oldManga],
		);
		assert.strictEqual(record.get("details_fetched_at"), NOW.toISOString());
		assert.strictEqual(statusOf(app, "manga_relations"), undefined);
		assert.strictEqual(statusOf(app, "details").get("last_success_at"), NOW.toISOString());
		assert.deepStrictEqual(errorLines(app), []);
		const show = infoLines(app)[0][2].shows[0];
		assert.strictEqual(show.result, "updated");
		assert.strictEqual(show.anilist, "missing");
	}
});

test("a malformed AniList body is a manga_relations failure that says so", () => {
	const { app } = run({
		series: [{ anime_id: 61987, title: "Show" }],
		http: router({ anilist: () => respond(200, { data: { Media: { relations: null } } }) }),
	});
	const message = "AniList relations response was malformed: AniList response has no relation list (anime 61987)";
	assert.strictEqual(statusOf(app, "manga_relations").get("last_error"), message);
	assert.strictEqual(errorLines(app)[0][2].error, message);
	assert.strictEqual(errorLines(app)[0][2].status, 200);
	assert.strictEqual(infoLines(app)[0][2].shows[0].anilist, "failed");
});
