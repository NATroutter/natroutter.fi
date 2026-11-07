const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");
const { buildCharacterData } = require("../../.pb_hooks/lib/characters.js");

const HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeVoicesSync.pb.js");
const FIXTURES = path.join(__dirname, "..", "fixtures");
const NOW = new Date("2026-11-07T12:00:00.000Z");
const CRON = "Sync Anime Voices";
const ENV = { GOTIFY_URL: "https://gotify.example", GOTIFY_TOKEN: "secret" };

const castFixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, "mal-api", "anime-61987-characters.json"), "utf8"));
const page = fs.readFileSync(path.join(FIXTURES, "mal", "anime-61987-characters.html"), "utf8");

const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();
const copy = (value) => JSON.parse(JSON.stringify(value));

function castRecords(extra) {
	return castFixture.data.map((entry) => {
		const node = entry.node;
		return Object.assign(
			{ id: "c" + node.id, character_id: node.id, data: buildCharacterData(node, null) },
			extra && extra[node.id] ? extra[node.id] : {},
		);
	});
}

function castMeta() {
	const meta = {};
	for (const entry of castFixture.data) meta[String(entry.node.id)] = { role: entry.role, favorites: 1 };
	return meta;
}

function seriesRow(extra) {
	return Object.assign({ anime_id: 61987, cast_fetched_at: ago(3600000), character_meta: castMeta() }, extra || {});
}

function run({ series, characters, http, env }) {
	const app = createFakeApp({
		collections: {
			anime_series: series || [],
			anime_characters: characters || [],
			sync_status: [],
		},
	});
	const hook = loadHook(HOOK, {
		app,
		http: http || ((opts) => (opts.url.includes("gotify") ? respond(200, {}) : respond(200, page))),
		env: env || ENV,
		now: NOW,
	});
	hook.runCron(CRON);
	return { app, hook };
}

const statusOf = (app, kind) => app.records("sync_status").find((r) => r.get("kind") === kind);
const gotifyCalls = (hook) => hook.httpCalls.filter((c) => c.url.includes("gotify"));
const malCalls = (hook) => hook.httpCalls.filter((c) => c.url.includes("myanimelist"));

test("registers the voices sync cron every minute", () => {
	const { hook } = run({});
	assert.strictEqual(hook.crons.get(CRON).schedule, "* * * * *");
});

test("saves voice actors and the dub flag", () => {
	const { app, hook } = run({ series: [seriesRow()], characters: castRecords() });
	assert.strictEqual(malCalls(hook)[0].url, "https://myanimelist.net/anime/61987/x/characters");
	const record = app.records("anime_characters").find((r) => r.get("character_id") === 156096);
	assert.deepStrictEqual(copy(record.get("data").voices[0]), {
		person: {
			mal_id: 48047,
			url: "https://myanimelist.net/people/48047/Takeo_Ootsuka",
			images: { jpg: { image_url: "https://cdn.myanimelist.net/images/voiceactors/1/74450.jpg" } },
			name: "Ootsuka, Takeo",
		},
		language: "Japanese",
	});
	assert.ok(record.get("voices_by_anime")["61987"].length > 0);
	const series = app.records("anime_series")[0];
	assert.strictEqual(series.get("dubbed"), true);
	assert.strictEqual(series.get("voices_fetched_at"), NOW.toISOString());
	assert.strictEqual(JSON.parse(series.getString("sync_state")).voices.failures, 0);
	assert.strictEqual(statusOf(app, "voices").get("last_success_at"), NOW.toISOString());
});

test("a captcha page changes nothing and alerts at once", () => {
	const { app, hook } = run({
		series: [seriesRow()],
		characters: castRecords(),
		http: (opts) => (opts.url.includes("gotify") ? respond(200, {}) : respond(200, "<html>Too Many Requests</html>")),
	});
	for (const record of app.records("anime_characters")) assert.deepStrictEqual(record.get("data").voices, []);
	assert.strictEqual(app.records("anime_characters")[0].get("voices_by_anime"), undefined);
	const series = app.records("anime_series")[0];
	assert.strictEqual(series.get("dubbed"), undefined);
	assert.strictEqual(series.get("voices_fetched_at"), undefined);
	assert.strictEqual(JSON.parse(series.getString("sync_state")).voices.failures, 1);
	assert.strictEqual(gotifyCalls(hook).length, 1);
	assert.ok(JSON.parse(gotifyCalls(hook)[0].body).title.includes("voices"));
	assert.strictEqual(
		statusOf(app, "voices").get("last_error"),
		"MAL characters page layout may have changed (anime 61987)",
	);
});

test("a 403 alerts at once and stops the run", () => {
	const { app, hook } = run({
		series: [seriesRow(), seriesRow({ anime_id: 2 })],
		characters: castRecords(),
		http: (opts) => (opts.url.includes("gotify") ? respond(200, {}) : respond(403, "denied")),
	});
	assert.strictEqual(gotifyCalls(hook).length, 1);
	assert.strictEqual(malCalls(hook).length, 1);
	assert.strictEqual(statusOf(app, "voices").get("last_error"), "MAL characters page status 403 (anime 61987)");
	assert.strictEqual(JSON.parse(app.records("anime_series")[0].getString("sync_state")).voices.failures, 1);
	assert.strictEqual(app.records("anime_series")[1].get("sync_state"), undefined);
});

test("a 429 alerts at once", () => {
	const { hook } = run({
		series: [seriesRow()],
		characters: castRecords(),
		http: (opts) => (opts.url.includes("gotify") ? respond(200, {}) : respond(429, "slow down")),
	});
	assert.strictEqual(gotifyCalls(hook).length, 1);
});

test("another failure backs off, alerts later and continues with the next show", () => {
	let calls = 0;
	const { app, hook } = run({
		series: [seriesRow(), seriesRow({ anime_id: 2 })],
		characters: castRecords(),
		http: (opts) => {
			if (opts.url.includes("gotify")) return respond(200, {});
			calls++;
			return calls === 1 ? respond(500, "oops") : respond(200, page);
		},
	});
	assert.strictEqual(malCalls(hook).length, 2);
	assert.strictEqual(gotifyCalls(hook).length, 0);
	const first = app.records("anime_series")[0];
	assert.strictEqual(
		JSON.parse(first.getString("sync_state")).voices.last_error,
		"MAL characters page status 500 (anime 61987)",
	);
	assert.strictEqual(first.get("voices_fetched_at"), undefined);
	assert.strictEqual(app.records("anime_series")[1].get("voices_fetched_at"), NOW.toISOString());
	assert.deepStrictEqual(hook.sleeps, [1000]);
});

test("skips characters MAL lists but the cast does not have", () => {
	const characters = castRecords().filter((r) => r.character_id !== 178866);
	const { app } = run({ series: [seriesRow()], characters });
	assert.strictEqual(app.records("anime_characters").length, 31);
	const record = app.records("anime_characters").find((r) => r.get("character_id") === 156096);
	assert.strictEqual(record.get("data").voices[0].language, "Japanese");
	assert.strictEqual(app.records("anime_series")[0].get("voices_fetched_at"), NOW.toISOString());
});

test("merges voice actors from two shows for a shared character", () => {
	const other = {
		mal_id: 999,
		name: "Someone",
		language: "English",
		url: "https://myanimelist.net/people/999/x",
		image_url: "i",
	};
	const { app } = run({
		series: [seriesRow()],
		characters: castRecords({ 156096: { voices_by_anime: { 5: [other] } } }),
	});
	const record = app.records("anime_characters").find((r) => r.get("character_id") === 156096);
	const byAnime = record.get("voices_by_anime");
	assert.deepStrictEqual(Object.keys(byAnime).sort(), ["5", "61987"]);
	const voices = record.get("data").voices;
	assert.ok(voices.some((v) => v.person.mal_id === 999 && v.language === "English"));
	assert.strictEqual(voices[0].language, "Japanese");
});

test("a failing character save marks the show failed without success", () => {
	const app = createFakeApp({
		collections: { anime_series: [seriesRow()], anime_characters: castRecords(), sync_status: [] },
	});
	const save = app.save;
	app.save = (record) => {
		if (record.collectionName === "anime_characters" && record.get("character_id") === 156096) throw new Error("disk full");
		save(record);
	};
	const hook = loadHook(HOOK, {
		app,
		http: (opts) => (opts.url.includes("gotify") ? respond(200, {}) : respond(200, page)),
		env: ENV,
		now: NOW,
	});
	hook.runCron(CRON);
	const series = app.records("anime_series")[0];
	assert.strictEqual(JSON.parse(series.getString("sync_state")).voices.failures, 1);
	assert.strictEqual(series.get("voices_fetched_at"), undefined);
	assert.strictEqual(series.get("dubbed"), undefined);
	assert.strictEqual(statusOf(app, "voices").get("last_success_at"), undefined);
	assert.strictEqual(statusOf(app, "voices").get("last_error"), "could not save character voices (anime 61987)");
});

test("shows without a cast are not candidates", () => {
	const { hook } = run({ series: [seriesRow({ cast_fetched_at: undefined })], characters: castRecords() });
	assert.strictEqual(hook.httpCalls.length, 0);
});

test("a show whose page lists no characters and has no cast is a valid result", () => {
	const { app } = run({
		series: [seriesRow({ character_meta: {} })],
		characters: castRecords(),
		http: () => respond(200, "<html><body>nothing</body></html>"),
	});
	const series = app.records("anime_series")[0];
	assert.strictEqual(series.get("dubbed"), false);
	assert.strictEqual(series.get("voices_fetched_at"), NOW.toISOString());
});

test("handles at most 2 shows per run", () => {
	const { app } = run({
		series: [seriesRow({ anime_id: 1 }), seriesRow({ anime_id: 2 }), seriesRow({ anime_id: 3 })],
	});
	const done = app.records("anime_series").filter((r) => r.get("voices_fetched_at") === NOW.toISOString());
	assert.strictEqual(done.length, 2);
});
