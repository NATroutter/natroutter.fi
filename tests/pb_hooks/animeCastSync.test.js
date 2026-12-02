const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");

const HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeCastSync.pb.js");
const FIXTURES = path.join(__dirname, "..", "fixtures");
const NOW = new Date("2026-11-07T12:00:00.000Z");
const CRON = "Sync Anime Cast";

const castFixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, "mal-api", "anime-61987-characters.json"), "utf8"));

const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();
const copy = (value) => JSON.parse(JSON.stringify(value));

function run({ series, characters, status, http, env, app: givenApp }) {
	const app =
		givenApp ||
		createFakeApp({
			collections: {
				anime_series: series || [],
				anime_characters: characters || [],
				sync_status: status || [],
			},
		});
	const hook = loadHook(HOOK, {
		app,
		http: http || (() => respond(200, castFixture)),
		env: env || { MAL_CLIENT_ID: "client-id" },
		now: NOW,
	});
	hook.runCron(CRON);
	return { app, hook };
}

const statusOf = (app, kind) => app.records("sync_status").find((r) => r.get("kind") === kind);

test("registers the cast sync cron every minute", () => {
	const { hook } = run({});
	assert.strictEqual(hook.crons.get(CRON).schedule, "* * * * *");
});

test("saves the whole cast for a show", () => {
	const { app } = run({ series: [{ anime_id: 61987 }] });
	const characters = app.records("anime_characters");
	assert.strictEqual(characters.length, 32);
	const maomao = characters.find((r) => r.get("character_id") === 155904);
	assert.strictEqual(maomao.get("data").name, "Maomao");
	assert.strictEqual(maomao.get("fetched_at"), NOW.toISOString());

	const record = app.records("anime_series")[0];
	const ids = record.getStringSlice("characters");
	assert.strictEqual(ids.length, 32);
	assert.strictEqual(ids[0], maomao.id);
	assert.deepStrictEqual(copy(record.get("character_meta")["155904"]), { role: "Main", favorites: 26978 });
	assert.strictEqual(record.get("cast_fetched_at"), NOW.toISOString());
	assert.strictEqual(JSON.parse(record.getString("sync_state")).cast.failures, 0);
	assert.strictEqual(statusOf(app, "cast").get("last_success_at"), NOW.toISOString());
});

test("keeps voices on existing character records", () => {
	const voices = [{ person: { mal_id: 5 }, language: "Japanese" }];
	const { app } = run({
		series: [{ anime_id: 61987 }],
		characters: [
			{ id: "old1", character_id: 155904, data: { mal_id: 155904, name: "Old", voices }, fetched_at: ago(1000) },
		],
	});
	const characters = app.records("anime_characters");
	assert.strictEqual(characters.length, 32);
	const maomao = characters.find((r) => r.get("character_id") === 155904);
	assert.strictEqual(maomao.id, "old1");
	assert.strictEqual(maomao.get("data").name, "Maomao");
	assert.deepStrictEqual(copy(maomao.get("data").voices), voices);
});

test("an empty cast never wipes a known cast", () => {
	const known = ["a", "b", "c"];
	const meta = { 1: { role: "Main", favorites: 3 } };
	const { app } = run({
		series: [{ anime_id: 61987, characters: known, character_meta: meta, cast_fetched_at: ago(48 * 3600000) }],
		http: () => respond(200, { data: [], paging: {} }),
	});
	const record = app.records("anime_series")[0];
	assert.deepStrictEqual(record.getStringSlice("characters"), known);
	assert.deepStrictEqual(copy(record.get("character_meta")), meta);
	assert.strictEqual(record.get("cast_fetched_at"), ago(48 * 3600000));
	assert.strictEqual(app.records("anime_characters").length, 0);
	assert.strictEqual(JSON.parse(record.getString("sync_state")).cast.failures, 1);
	assert.strictEqual(statusOf(app, "cast").get("consecutive_failures"), 1);
});

test("an empty cast for a show without characters is a valid result", () => {
	const { app } = run({
		series: [{ anime_id: 61987 }],
		http: () => respond(200, { data: [], paging: {} }),
	});
	const record = app.records("anime_series")[0];
	assert.deepStrictEqual(record.getStringSlice("characters"), []);
	assert.deepStrictEqual(copy(record.get("character_meta")), {});
	assert.strictEqual(record.get("cast_fetched_at"), NOW.toISOString());
	assert.strictEqual(statusOf(app, "cast").get("last_success_at"), NOW.toISOString());
});

test("a MAL failure keeps the cast and backs off", () => {
	const { app } = run({
		series: [{ anime_id: 61987, characters: ["a"], cast_fetched_at: ago(48 * 3600000) }],
		http: () => respond(500, "oops"),
	});
	const record = app.records("anime_series")[0];
	assert.deepStrictEqual(record.getStringSlice("characters"), ["a"]);
	const state = JSON.parse(record.getString("sync_state")).cast;
	assert.strictEqual(state.failures, 1);
	assert.strictEqual(state.last_error, "MAL cast status 500 (anime 61987)");
	assert.strictEqual(statusOf(app, "cast").get("last_error"), "MAL cast status 500 (anime 61987)");
});

test("a failing character save marks the cast failed and keeps the series cast", () => {
	const app = createFakeApp({
		collections: { anime_series: [{ anime_id: 61987, characters: ["a"] }], anime_characters: [], sync_status: [] },
	});
	const save = app.save;
	app.save = (record) => {
		if (record.collectionName === "anime_characters" && record.get("character_id") === 155904)
			throw new Error("disk full");
		save(record);
	};
	run({ app });
	const record = app.records("anime_series")[0];
	assert.deepStrictEqual(record.getStringSlice("characters"), ["a"]);
	assert.strictEqual(record.get("cast_fetched_at"), undefined);
	assert.strictEqual(JSON.parse(record.getString("sync_state")).cast.failures, 1);
	assert.ok(app.logs.some(([level]) => level === "error"));
});

test("handles at most 3 shows per run with a gap between shows", () => {
	const { app, hook } = run({
		series: [{ anime_id: 1 }, { anime_id: 2 }, { anime_id: 3 }, { anime_id: 4 }],
		http: () => respond(200, { data: [], paging: {} }),
	});
	const done = app.records("anime_series").filter((r) => r.get("cast_fetched_at") === NOW.toISOString());
	assert.strictEqual(done.length, 3);
	assert.deepStrictEqual(hook.sleeps, [1000, 1000]);
});

test("a missing MAL client id is reported once and changes nothing", () => {
	const { app, hook } = run({ series: [{ anime_id: 1 }, { anime_id: 2 }], env: {} });
	assert.strictEqual(hook.httpCalls.length, 0);
	for (const record of app.records("anime_series")) assert.strictEqual(record.get("sync_state"), undefined);
	const status = statusOf(app, "cast");
	assert.strictEqual(status.get("consecutive_failures"), 1);
	assert.strictEqual(status.get("last_error"), "MAL_CLIENT_ID is not set");
});

test("shows that are not due cause no requests", () => {
	const { hook } = run({ series: [{ anime_id: 1, cast_fetched_at: ago(60000) }] });
	assert.strictEqual(hook.httpCalls.length, 0);
});

const infoLines = (app) =>
	app.logs.filter(([level, message]) => level === "info" && message.startsWith("[AnimeCastSync]"));
const errorLines = (app) =>
	app.logs.filter(([level, message]) => level === "error" && message.startsWith("[AnimeCastSync]"));
const mainCount = castFixture.data.filter((entry) => entry.role === "Main").length;

test("a run with work writes one summary line with a field by field show entry", () => {
	const { app } = run({
		series: [{ anime_id: 61987, title: "Show" }],
		characters: [{ id: "old1", character_id: 155904, data: { mal_id: 155904, name: "Old" } }],
	});
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	const [, message, fields] = lines[0];
	assert.strictEqual(message, "[AnimeCastSync] updated 1 shows, 0 failed, 0 still missing cast");
	assert.strictEqual(typeof fields.durationMs, "number");
	assert.strictEqual(fields.requests, 1);
	assert.strictEqual(fields.updated, 1);
	assert.strictEqual(fields.failed, 0);
	assert.strictEqual(fields.remaining, 0);
	assert.ok(mainCount > 0);
	assert.deepStrictEqual(fields.shows, [
		{
			anime_id: 61987,
			title: "Show",
			result: "updated",
			characters: 32,
			new_characters: 31,
			main_characters: mainCount,
		},
	]);
});

test("a failed show is listed with its status and error and the error line has the same fields", () => {
	const { app } = run({ series: [{ anime_id: 61987, title: "Show" }], http: () => respond(500, "oops") });
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeCastSync] updated 0 shows, 1 failed, 1 still missing cast");
	assert.strictEqual(lines[0][2].requests, 1);
	assert.deepStrictEqual(lines[0][2].shows, [
		{
			anime_id: 61987,
			title: "Show",
			result: "failed",
			error: "MAL cast status 500 (anime 61987)",
			status: 500,
		},
	]);
	const errors = errorLines(app);
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0][2].anime_id, 61987);
	assert.strictEqual(errors[0][2].title, "Show");
	assert.strictEqual(errors[0][2].status, 500);
	assert.strictEqual(errors[0][2].error, "MAL cast status 500 (anime 61987)");
});

test("a character save failure is a failed show and its error line names the character", () => {
	const app = createFakeApp({
		collections: { anime_series: [{ anime_id: 61987, title: "Show" }], anime_characters: [], sync_status: [] },
	});
	const save = app.save;
	app.save = (record) => {
		if (record.collectionName === "anime_characters" && record.get("character_id") === 155904)
			throw new Error("disk full");
		save(record);
	};
	run({ app });
	const show = infoLines(app)[0][2].shows[0];
	assert.strictEqual(show.result, "failed");
	assert.strictEqual(show.status, 0);
	assert.strictEqual(show.error, "could not save the cast of anime 61987");
	const characterError = errorLines(app).find(([, , fields]) => fields.character_id === 155904);
	assert.ok(characterError);
	assert.strictEqual(characterError[2].anime_id, 61987);
	assert.strictEqual(characterError[2].title, "Show");
	assert.match(characterError[2].error, /disk full/);
});

test("remaining counts the shows that still have no cast after the run", () => {
	const { app } = run({
		series: [1, 2, 3, 4, 5].map((id) => ({ anime_id: id })),
		http: () => respond(200, { data: [], paging: {} }),
	});
	const [, message, fields] = infoLines(app)[0];
	assert.strictEqual(message, "[AnimeCastSync] updated 3 shows, 0 failed, 2 still missing cast");
	assert.strictEqual(fields.remaining, 2);
	assert.strictEqual(fields.requests, 3);
});

test("an idle run writes no info line", () => {
	const idle = run({ series: [{ anime_id: 1, cast_fetched_at: ago(60000) }] });
	assert.deepStrictEqual(infoLines(idle.app), []);
	const noClientId = run({ series: [{ anime_id: 1 }], env: {} });
	assert.deepStrictEqual(infoLines(noClientId.app), []);
	assert.strictEqual(errorLines(noClientId.app)[0][2].error, "MAL_CLIENT_ID is not set");
});

test("the MAL client id never reaches a log line or field", () => {
	const { app } = run({
		series: [{ anime_id: 61987, title: "Show" }],
		env: { MAL_CLIENT_ID: "mal-client-secret" },
		http: () => respond(500, "oops"),
	});
	assert.ok(app.logs.length > 0);
	assert.ok(!JSON.stringify(app.logs).includes("mal-client-secret"));
});

const VOICES_HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeVoicesSync.pb.js");
const charactersPage = fs.readFileSync(path.join(FIXTURES, "mal", "anime-61987-characters.html"), "utf8");
const { buildCharacterData } = require("../../.pb_hooks/lib/characters.js");

function knownCast() {
	const meta = {};
	const characters = castFixture.data.map((entry) => {
		meta[String(entry.node.id)] = { role: entry.role, favorites: 1 };
		return {
			id: "c" + entry.node.id,
			character_id: entry.node.id,
			data: buildCharacterData(entry.node, null),
			fetched_at: ago(48 * 3600000),
		};
	});
	return { characters, meta };
}

test("a voices save made while the cast run waits for MAL survives the cast save", () => {
	const { characters, meta } = knownCast();
	const app = createFakeApp({
		collections: {
			anime_series: [
				{
					id: "s1",
					anime_id: 61987,
					title: "Show",
					characters: characters.map((c) => c.id),
					character_meta: meta,
					cast_fetched_at: ago(48 * 3600000),
				},
			],
			anime_characters: characters,
			sync_status: [],
		},
		copyOnRead: true,
	});
	const voices = loadHook(VOICES_HOOK, { app, http: () => respond(200, charactersPage), env: {}, now: NOW });
	let voiceRuns = 0;
	run({
		app,
		http: () => {
			if (voiceRuns === 0) {
				voiceRuns++;
				voices.runCron("Sync Anime Voices");
			}
			return respond(200, castFixture);
		},
	});
	assert.strictEqual(voiceRuns, 1);
	const jinshi = app.records("anime_characters").find((r) => r.get("character_id") === 156096);
	assert.strictEqual(jinshi.get("fetched_at"), NOW.toISOString());
	assert.strictEqual(jinshi.get("voices_by_anime")["61987"].length, 5);
	assert.ok(jinshi.get("data").voices.length > 0);
	const record = app.records("anime_series")[0];
	assert.strictEqual(record.get("cast_fetched_at"), NOW.toISOString());
	assert.strictEqual(record.get("dubbed"), true);
	assert.strictEqual(record.get("voices_fetched_at"), NOW.toISOString());
	const state = JSON.parse(record.getString("sync_state"));
	assert.strictEqual(state.cast.failures, 0);
	assert.strictEqual(state.voices.failures, 0);
});

test("a voices save made before a cast failure survives the failure save", () => {
	const { characters, meta } = knownCast();
	const app = createFakeApp({
		collections: {
			anime_series: [{ id: "s1", anime_id: 61987, character_meta: meta, cast_fetched_at: ago(48 * 3600000) }],
			anime_characters: characters,
			sync_status: [],
		},
		copyOnRead: true,
	});
	const voices = loadHook(VOICES_HOOK, { app, http: () => respond(200, charactersPage), env: {}, now: NOW });
	run({
		app,
		http: () => {
			voices.runCron("Sync Anime Voices");
			return respond(500, "oops");
		},
	});
	const record = app.records("anime_series")[0];
	assert.strictEqual(record.get("dubbed"), true);
	assert.strictEqual(record.get("voices_fetched_at"), NOW.toISOString());
	const state = JSON.parse(record.getString("sync_state"));
	assert.strictEqual(state.voices.failures, 0);
	assert.strictEqual(state.cast.failures, 1);
});

test("remaining leaves out the shows this run saved when finds return copies", () => {
	const app = createFakeApp({
		collections: {
			anime_series: [1, 2, 3, 4, 5].map((id) => ({ anime_id: id })),
			anime_characters: [],
			sync_status: [],
		},
		copyOnRead: true,
	});
	run({ app, http: () => respond(200, { data: [], paging: {} }) });
	assert.strictEqual(infoLines(app)[0][1], "[AnimeCastSync] updated 3 shows, 0 failed, 2 still missing cast");
});

test("cast entries without a node or a node id are skipped and the show is saved", () => {
	const body = { data: [{ role: "Main" }, { node: {}, role: "Main" }, null].concat(castFixture.data), paging: {} };
	const { app } = run({ series: [{ anime_id: 61987, title: "Show" }], http: () => respond(200, body) });
	const record = app.records("anime_series")[0];
	assert.strictEqual(record.getStringSlice("characters").length, 32);
	assert.strictEqual(record.get("cast_fetched_at"), NOW.toISOString());
	assert.strictEqual(JSON.parse(record.getString("sync_state")).cast.failures, 0);
	assert.strictEqual(app.records("anime_characters").length, 32);
	assert.strictEqual(infoLines(app)[0][2].shows[0].characters, 32);
});

test("an unexpected error in one show marks it failed and the next show is still saved", () => {
	const app = createFakeApp({
		collections: {
			anime_series: [{ anime_id: 1, title: "Broken" }, { anime_id: 2 }],
			anime_characters: [],
			sync_status: [],
		},
	});
	const broken = app.records("anime_series")[0];
	broken.getStringSlice = () => {
		throw new Error("broken record");
	};
	run({ app, http: () => respond(200, { data: [], paging: {} }) });
	const message = "unexpected error for anime 1: Error: broken record";
	assert.strictEqual(JSON.parse(broken.getString("sync_state")).cast.last_error, message);
	assert.strictEqual(app.records("anime_series")[1].get("cast_fetched_at"), NOW.toISOString());
	const [, , fields] = infoLines(app)[0];
	assert.strictEqual(fields.failed, 1);
	assert.strictEqual(fields.updated, 1);
	assert.deepStrictEqual(fields.shows[0], {
		anime_id: 1,
		title: "Broken",
		result: "failed",
		error: message,
		status: 0,
	});
	assert.strictEqual(statusOf(app, "cast").get("consecutive_failures"), 1);
});

test("cast paging past 20 pages is a failed show that keeps the known cast", () => {
	const more = {
		data: [{ node: { id: 1 }, role: "Main" }],
		paging: { next: "https://api.myanimelist.net/v2/anime/61987/characters?offset=1" },
	};
	const { app, hook } = run({
		series: [{ anime_id: 61987, title: "Show", characters: ["a"], cast_fetched_at: ago(48 * 3600000) }],
		http: () => respond(200, more),
	});
	assert.strictEqual(hook.httpCalls.length, 20);
	const record = app.records("anime_series")[0];
	assert.deepStrictEqual(record.getStringSlice("characters"), ["a"]);
	assert.strictEqual(app.records("anime_characters").length, 0);
	const message = "MAL cast paging went past 20 pages (anime 61987)";
	assert.strictEqual(JSON.parse(record.getString("sync_state")).cast.last_error, message);
	assert.deepStrictEqual(infoLines(app)[0][2].shows[0], {
		anime_id: 61987,
		title: "Show",
		result: "failed",
		error: message,
		status: 200,
	});
});
