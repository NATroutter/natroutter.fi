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
		characters: [{ id: "old1", character_id: 155904, data: { mal_id: 155904, name: "Old", voices }, fetched_at: ago(1000) }],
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
		series: [
			{ anime_id: 61987, characters: known, character_meta: meta, cast_fetched_at: ago(48 * 3600000) },
		],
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
		if (record.collectionName === "anime_characters" && record.get("character_id") === 155904) throw new Error("disk full");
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
