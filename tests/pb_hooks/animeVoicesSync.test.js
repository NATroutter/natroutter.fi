const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");
const { buildCharacterData } = require("../../.pb_hooks/lib/characters.js");
const { parseCharactersPage } = require("../../.pb_hooks/lib/malHtml.js");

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
		if (record.collectionName === "anime_characters" && record.get("character_id") === 156096)
			throw new Error("disk full");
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

const infoLines = (app) =>
	app.logs.filter(([level, message]) => level === "info" && message.startsWith("[AnimeVoicesSync]"));
const errorLines = (app) =>
	app.logs.filter(([level, message]) => level === "error" && message.startsWith("[AnimeVoicesSync]"));

test("a run with work writes one summary line with a field by field show entry", () => {
	const parsed = parseCharactersPage(page);
	const withVoices = parsed.characters.filter((c) => c.voice_actors.length > 0);
	const actorIds = new Set();
	const languages = new Set();
	for (const character of parsed.characters) {
		for (const actor of character.voice_actors) {
			actorIds.add(actor.mal_id);
			languages.add(actor.language);
		}
	}
	assert.ok(withVoices.length > 0);

	const { app } = run({ series: [seriesRow({ title: "Show" })], characters: castRecords() });
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	const [, message, fields] = lines[0];
	assert.strictEqual(message, "[AnimeVoicesSync] updated 1 shows, 0 failed, 0 still missing voices");
	assert.strictEqual(typeof fields.durationMs, "number");
	assert.strictEqual(fields.requests, 1);
	assert.strictEqual(fields.updated, 1);
	assert.strictEqual(fields.failed, 0);
	assert.strictEqual(fields.remaining, 0);
	assert.deepStrictEqual(fields.dubbed, [61987]);
	assert.deepStrictEqual(fields.shows, [
		{
			anime_id: 61987,
			title: "Show",
			result: "updated",
			characters_with_voices: withVoices.length,
			voice_actors: actorIds.size,
			languages: Array.from(languages).sort(),
			dubbed: true,
		},
	]);
});

test("a 403 is a failed show, ends the run and still writes the summary", () => {
	const { app } = run({
		series: [seriesRow({ title: "Show" }), seriesRow({ anime_id: 2 })],
		characters: castRecords(),
		http: (opts) => (opts.url.includes("gotify") ? respond(200, {}) : respond(403, "denied")),
	});
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeVoicesSync] updated 0 shows, 1 failed, 2 still missing voices");
	// The MAL request plus the immediate Gotify alert
	assert.strictEqual(lines[0][2].requests, 2);
	assert.deepStrictEqual(lines[0][2].dubbed, []);
	assert.deepStrictEqual(lines[0][2].shows, [
		{
			anime_id: 61987,
			title: "Show",
			result: "failed",
			error: "MAL characters page status 403 (anime 61987)",
			status: 403,
		},
	]);
	const errors = errorLines(app);
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0][2].anime_id, 61987);
	assert.strictEqual(errors[0][2].title, "Show");
	assert.strictEqual(errors[0][2].status, 403);
	assert.strictEqual(errors[0][2].error, "MAL characters page status 403 (anime 61987)");
});

test("a changed page layout is a failed show with status 200", () => {
	const { app } = run({
		series: [seriesRow({ title: "Show" })],
		characters: castRecords(),
		http: (opts) => (opts.url.includes("gotify") ? respond(200, {}) : respond(200, "<html>Too Many Requests</html>")),
	});
	const show = infoLines(app)[0][2].shows[0];
	assert.strictEqual(show.result, "failed");
	assert.strictEqual(show.status, 200);
	assert.strictEqual(show.error, "MAL characters page layout may have changed (anime 61987)");
});

test("a request error is a failed show with status 0", () => {
	const { app } = run({
		series: [seriesRow({ title: "Show" })],
		characters: castRecords(),
		http: () => {
			throw new Error("dial tcp timeout");
		},
	});
	const show = infoLines(app)[0][2].shows[0];
	assert.strictEqual(show.status, 0);
	assert.strictEqual(show.error, "MAL characters page request failed: dial tcp timeout (anime 61987)");
});

test("an idle run writes no info line", () => {
	const noCast = run({ series: [seriesRow({ cast_fetched_at: undefined })], characters: castRecords() });
	assert.deepStrictEqual(infoLines(noCast.app), []);
	const fresh = run({ series: [seriesRow({ voices_fetched_at: ago(60000) })], characters: castRecords() });
	assert.deepStrictEqual(infoLines(fresh.app), []);
});

test("the Gotify token never reaches a log line or field", () => {
	const env = { GOTIFY_URL: "https://gotify.test", GOTIFY_TOKEN: "gotify-token-secret" };
	const { app } = run({
		series: [seriesRow()],
		characters: castRecords(),
		env,
		http: (opts) => (opts.url.includes("gotify") ? respond(200, {}) : respond(403, "denied")),
	});
	assert.ok(app.logs.some(([level, message]) => level === "info" && message.startsWith("[Alerts]")));
	const text = JSON.stringify(app.logs);
	assert.ok(!text.includes("gotify-token-secret"));
	assert.ok(!text.includes("gotify.test"));
});

test("handles at most 2 shows per run", () => {
	const { app } = run({
		series: [seriesRow({ anime_id: 1 }), seriesRow({ anime_id: 2 }), seriesRow({ anime_id: 3 })],
	});
	const done = app.records("anime_series").filter((r) => r.get("voices_fetched_at") === NOW.toISOString());
	assert.strictEqual(done.length, 2);
});

const CAST_HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeCastSync.pb.js");

function copyOnReadApp(series) {
	return createFakeApp({
		collections: { anime_series: series, anime_characters: castRecords(), sync_status: [] },
		copyOnRead: true,
	});
}

function castHook(app) {
	return loadHook(CAST_HOOK, { app, http: () => respond(200, castFixture), env: { MAL_CLIENT_ID: "id" }, now: NOW });
}

test("a cast save made while the voices run waits for MAL survives the voices save", () => {
	const app = copyOnReadApp([
		seriesRow({ id: "s1", title: "Show", characters: ["old"], cast_fetched_at: ago(48 * 3600000) }),
	]);
	const cast = castHook(app);
	let castRuns = 0;
	const hook = loadHook(HOOK, {
		app,
		http: (opts) => {
			if (opts.url.includes("gotify")) return respond(200, {});
			if (castRuns === 0) {
				castRuns++;
				cast.runCron("Sync Anime Cast");
			}
			return respond(200, page);
		},
		env: ENV,
		now: NOW,
	});
	hook.runCron(CRON);
	assert.strictEqual(castRuns, 1);
	const series = app.records("anime_series")[0];
	assert.strictEqual(series.getStringSlice("characters").length, 32);
	assert.strictEqual(series.get("cast_fetched_at"), NOW.toISOString());
	assert.strictEqual(series.get("dubbed"), true);
	assert.strictEqual(series.get("voices_fetched_at"), NOW.toISOString());
	const state = JSON.parse(series.getString("sync_state"));
	assert.strictEqual(state.cast.failures, 0);
	assert.strictEqual(state.voices.failures, 0);
	const jinshi = app.records("anime_characters").find((r) => r.get("character_id") === 156096);
	assert.strictEqual(jinshi.get("fetched_at"), NOW.toISOString());
	assert.strictEqual(jinshi.get("voices_by_anime")["61987"].length, 5);
});

test("a cast save made before a voices failure survives the failure save", () => {
	const app = copyOnReadApp([
		seriesRow({ id: "s1", title: "Show", characters: ["old"], cast_fetched_at: ago(48 * 3600000) }),
	]);
	const cast = castHook(app);
	const hook = loadHook(HOOK, {
		app,
		http: (opts) => {
			if (opts.url.includes("gotify")) return respond(200, {});
			cast.runCron("Sync Anime Cast");
			return respond(500, "oops");
		},
		env: ENV,
		now: NOW,
	});
	hook.runCron(CRON);
	const series = app.records("anime_series")[0];
	assert.strictEqual(series.getStringSlice("characters").length, 32);
	assert.strictEqual(series.get("cast_fetched_at"), NOW.toISOString());
	const state = JSON.parse(series.getString("sync_state"));
	assert.strictEqual(state.cast.failures, 0);
	assert.strictEqual(state.voices.failures, 1);
});

test("remaining leaves out the shows this run saved when finds return copies", () => {
	const app = copyOnReadApp([seriesRow({ anime_id: 1 }), seriesRow({ anime_id: 2 }), seriesRow({ anime_id: 3 })]);
	const hook = loadHook(HOOK, { app, http: () => respond(200, page), env: {}, now: NOW });
	hook.runCron(CRON);
	const lines = infoLines(app);
	assert.strictEqual(lines[0][1], "[AnimeVoicesSync] updated 2 shows, 0 failed, 1 still missing voices");
});

const { mergeVoices } = require("../../.pb_hooks/lib/characters.js");

const NO_ACTORS = "MAL characters page has no voice actors, the layout may have changed (anime 61987)";
const NO_LANGUAGES = "MAL characters page has no voice actor languages, the layout may have changed (anime 61987)";
// MAL renamed the class of the voice actor rows, so every character parses without voice actors
const renamedRows = page.split("js-anime-character-va-lang").join("js-anime-va-row");
const jinshiActors = parseCharactersPage(page).characters.find((c) => c.mal_id === 156096).voice_actors;
const jinshiNode = castFixture.data.find((entry) => entry.node.id === 156096).node;

// The cast with Jinshi's 5 voice actors already stored for this show
function castWithJinshiVoices() {
	const byAnime = { 61987: jinshiActors };
	return castRecords({
		156096: { voices_by_anime: byAnime, data: buildCharacterData(jinshiNode, { voices: mergeVoices(byAnime) }) },
	});
}

function pageRun(html, series, characters) {
	return run({
		series: [series],
		characters,
		http: (opts) => (opts.url.includes("gotify") ? respond(200, {}) : respond(200, html)),
	});
}

function assertNothingWritten(app, hook, message, series) {
	const record = app.records("anime_series")[0];
	assert.strictEqual(record.get("voices_fetched_at"), series.voices_fetched_at);
	assert.strictEqual(record.get("dubbed"), series.dubbed);
	assert.strictEqual(JSON.parse(record.getString("sync_state")).voices.failures, 1);
	assert.strictEqual(statusOf(app, "voices").get("last_error"), message);
	assert.strictEqual(statusOf(app, "voices").get("alerting"), true);
	assert.strictEqual(gotifyCalls(hook).length, 1);
	const [, summary, fields] = infoLines(app)[0];
	const remaining = series.voices_fetched_at ? 0 : 1;
	assert.strictEqual(summary, `[AnimeVoicesSync] updated 0 shows, 1 failed, ${remaining} still missing voices`);
	assert.strictEqual(fields.failed, 1);
	assert.deepStrictEqual(fields.shows, [
		{ anime_id: 61987, title: "Show", result: "failed", error: message, status: 200 },
	]);
	const errors = errorLines(app);
	assert.strictEqual(errors.length, 1);
	assert.deepStrictEqual(errors[0][2], { anime_id: 61987, title: "Show", status: 200, error: message });
}

test("renamed voice actor rows take nothing from a dubbed show with stored voices and alert at once", () => {
	assert.strictEqual(jinshiActors.length, 5);
	const series = seriesRow({ title: "Show", dubbed: true, voices_fetched_at: ago(48 * 3600000) });
	const { app, hook } = pageRun(renamedRows, series, castWithJinshiVoices());
	assertNothingWritten(app, hook, NO_ACTORS, series);
	const jinshi = app.records("anime_characters").find((r) => r.get("character_id") === 156096);
	assert.deepStrictEqual(copy(jinshi.get("voices_by_anime")["61987"]), jinshiActors);
	assert.deepStrictEqual(copy(jinshi.get("data").voices), mergeVoices({ 61987: jinshiActors }));
	for (const record of app.records("anime_characters")) {
		if (record.get("character_id") !== 156096) assert.strictEqual(record.get("voices_by_anime"), undefined);
	}
});

test("renamed voice actor rows alert for a show with stored voices even without the dub flag", () => {
	const series = seriesRow({ title: "Show", dubbed: false, voices_fetched_at: ago(48 * 3600000) });
	const { app, hook } = pageRun(renamedRows, series, castWithJinshiVoices());
	assertNothingWritten(app, hook, NO_ACTORS, series);
});

test("renamed voice actor rows alert for a dubbed show without stored voices", () => {
	const series = seriesRow({ title: "Show", dubbed: true, voices_fetched_at: ago(48 * 3600000) });
	const { app, hook } = pageRun(renamedRows, series, castRecords());
	assertNothingWritten(app, hook, NO_ACTORS, series);
});

test("a page without voice actors is valid data for a show without stored voices or dub flag", () => {
	const { app, hook } = pageRun(renamedRows, seriesRow({ title: "Show", dubbed: false }), castRecords());
	const record = app.records("anime_series")[0];
	assert.strictEqual(record.get("voices_fetched_at"), NOW.toISOString());
	assert.strictEqual(record.get("dubbed"), false);
	assert.strictEqual(JSON.parse(record.getString("sync_state")).voices.failures, 0);
	assert.strictEqual(gotifyCalls(hook).length, 0);
	for (const character of app.records("anime_characters")) {
		assert.deepStrictEqual(copy(character.get("voices_by_anime")), { 61987: [] });
	}
});

test("a page whose voice actors all lack a language alerts at once and writes nothing", () => {
	const noLanguages = page.replace(/(js-anime-character-language[^>]*>)[^<]*</g, "$1<");
	assert.ok(parseCharactersPage(noLanguages).characters.some((c) => c.voice_actors.length > 0));
	const series = seriesRow({ title: "Show", dubbed: false });
	const { app, hook } = pageRun(noLanguages, series, castRecords());
	assertNothingWritten(app, hook, NO_LANGUAGES, series);
	for (const character of app.records("anime_characters")) {
		assert.strictEqual(character.get("voices_by_anime"), undefined);
	}
});

test("an unexpected error in one show marks it failed and the next show is still saved", () => {
	const app = createFakeApp({
		collections: {
			anime_series: [seriesRow({ anime_id: 1, title: "Broken" }), seriesRow({ anime_id: 2 })],
			anime_characters: castRecords(),
			sync_status: [],
		},
	});
	const broken = app.records("anime_series")[0];
	const getString = broken.getString;
	broken.getString = (field) => {
		if (field === "character_meta") throw new Error("broken record");
		return getString(field);
	};
	const hook = loadHook(HOOK, { app, http: () => respond(200, page), env: {}, now: NOW });
	hook.runCron(CRON);
	const message = "unexpected error for anime 1: Error: broken record";
	assert.strictEqual(JSON.parse(getString("sync_state")).voices.last_error, message);
	assert.strictEqual(app.records("anime_series")[1].get("voices_fetched_at"), NOW.toISOString());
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
	assert.strictEqual(statusOf(app, "voices").get("consecutive_failures"), 1);
});

test("an actor without a language adds no empty language to the summary", () => {
	// The first voice actor row of the page loses its language
	const html = page.replace("js-anime-character-language", "js-anime-character-note");
	const { app } = pageRun(html, seriesRow({ title: "Show" }), castRecords());
	const show = infoLines(app)[0][2].shows[0];
	assert.strictEqual(show.result, "updated");
	assert.ok(show.languages.length > 0);
	for (const language of show.languages) {
		assert.ok(language !== "" && language !== "undefined", "language: " + JSON.stringify(language));
	}
});
