const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");

const HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeFavorites.pb.js");
const PROFILE = fs.readFileSync(path.join(__dirname, "..", "fixtures", "mal", "profile-favorites.html"), "utf8");
const NOW = new Date("2026-11-07T12:00:00.000Z");
const CRON = "Update Anime Favorites";

const GOTIFY = { GOTIFY_URL: "https://gotify.test", GOTIFY_TOKEN: "tok" };
const gotifyOr = (page) => (opts) => (opts.url.startsWith("https://gotify.test") ? respond(200, {}) : page(opts));

function run({ http, app, env } = {}) {
	const fakeApp = app || createFakeApp({});
	const hook = loadHook(HOOK, {
		app: fakeApp,
		http: http || (() => respond(200, PROFILE)),
		env: env,
		now: NOW,
	});
	hook.runCron(CRON);
	return { app: fakeApp, hook };
}

const statusOf = (app, kind) => app.records("sync_status").find((r) => r.get("kind") === kind);

test("registers the favorites cron every hour", () => {
	const { hook } = run();
	assert.strictEqual(hook.crons.get(CRON).schedule, "0 * * * *");
	assert.strictEqual(hook.httpCalls[0].url, "https://myanimelist.net/profile/NATroutter");
});

test("saves favorites parsed from the MAL profile", () => {
	const { app } = run();
	const saved = app.records("anime_favorites");
	assert.strictEqual(saved.length, 1);
	const data = saved[0].get("data");
	assert.strictEqual(data.data.anime.length, 8);
	assert.strictEqual(data.data.characters.length, 4);
	assert.strictEqual(statusOf(app, "favorites").get("last_success_at"), NOW.toISOString());
});

test("does not save when favorites did not change", () => {
	const first = run();
	const record = first.app.records("anime_favorites")[0];
	let saves = 0;
	const originalSave = first.app.save;
	first.app.save = (r) => {
		if (r === record) saves++;
		return originalSave.call(first.app, r);
	};
	const second = run({ app: first.app });
	assert.strictEqual(second.app.records("anime_favorites").length, 1);
	assert.strictEqual(saves, 0);
	assert.ok(second.app.logs.some(([, message]) => /no changes/.test(message)));
	assert.strictEqual(statusOf(second.app, "favorites").get("consecutive_failures"), 0);
});

test("updates the one record in place when favorites changed", () => {
	const app = createFakeApp({
		collections: { anime_favorites: [{ id: "fav1", data: { data: { anime: [], characters: [] } } }] },
	});
	run({ app });
	const saved = app.records("anime_favorites");
	assert.strictEqual(saved.length, 1);
	assert.strictEqual(saved[0].id, "fav1");
	assert.strictEqual(saved[0].get("data").data.anime.length, 8);
});

test("a page without favorites sections changes nothing and alerts at once", () => {
	const { app, hook } = run({
		env: GOTIFY,
		http: gotifyOr(() => respond(200, "<html><body>Just a moment...</body></html>")),
		app: createFakeApp({
			collections: { anime_favorites: [{ id: "fav1", data: { data: { anime: [1], characters: [] } } }] },
		}),
	});
	assert.deepStrictEqual(JSON.parse(JSON.stringify(app.records("anime_favorites")[0].get("data"))), {
		data: { anime: [1], characters: [] },
	});
	const status = statusOf(app, "favorites");
	assert.strictEqual(status.get("consecutive_failures"), 1);
	assert.strictEqual(status.get("alerting"), true);
	assert.ok(hook.httpCalls.some((c) => c.url === "https://gotify.test/message"));
});

test("a page with both sections but no entries keeps cached data and alerts normally", () => {
	const good = { data: { anime: [1], characters: [2] } };
	const app = createFakeApp({ collections: { anime_favorites: [{ id: "fav1", data: good }] } });
	let saves = 0;
	const originalSave = app.save;
	app.save = (r) => {
		if (r.collectionName === "anime_favorites") saves++;
		return originalSave.call(app, r);
	};
	const page = '<html><body><ul id="anime_favorites"></ul><ul id="character_favorites"></ul></body></html>';
	const { hook } = run({ app, env: GOTIFY, http: gotifyOr(() => respond(200, page)) });
	assert.strictEqual(saves, 0);
	assert.deepStrictEqual(JSON.parse(JSON.stringify(app.records("anime_favorites")[0].get("data"))), good);
	const status = statusOf(app, "favorites");
	assert.strictEqual(status.get("consecutive_failures"), 1);
	assert.strictEqual(status.get("alerting"), false);
	assert.ok(!hook.httpCalls.some((c) => c.url === "https://gotify.test/message"));
});

test("403 and 429 alert at once and write nothing", () => {
	for (const code of [403, 429]) {
		const { hook, app } = run({ env: GOTIFY, http: gotifyOr(() => respond(code, "")) });
		assert.strictEqual(app.records("anime_favorites").length, 0);
		assert.strictEqual(statusOf(app, "favorites").get("consecutive_failures"), 1);
		assert.strictEqual(statusOf(app, "favorites").get("alerting"), true);
		assert.ok(hook.httpCalls.some((c) => c.url === "https://gotify.test/message"));
	}
});

test("other statuses and request errors write nothing and count one failure", () => {
	const cases = [
		() => respond(503, ""),
		() => {
			throw new Error("dial tcp timeout");
		},
	];
	for (const http of cases) {
		const { app } = run({ http });
		assert.strictEqual(app.records("anime_favorites").length, 0);
		assert.strictEqual(statusOf(app, "favorites").get("consecutive_failures"), 1);
		assert.strictEqual(statusOf(app, "favorites").get("alerting"), false);
	}
});

const infoLines = (app) =>
	app.logs.filter(([level, message]) => level === "info" && message.startsWith("[AnimeFavorites]"));

test("a first run writes one summary line naming every added favorite", () => {
	const { app } = run();
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	const [, message, fields] = lines[0];
	assert.strictEqual(message, "[AnimeFavorites] saved 8 anime and 4 characters");
	assert.strictEqual(typeof fields.durationMs, "number");
	assert.strictEqual(fields.requests, 1);
	assert.strictEqual(fields.updated, 1);
	assert.strictEqual(fields.failed, 0);
	const saved = app.records("anime_favorites")[0].get("data").data;
	assert.deepStrictEqual(
		fields.anime_added,
		saved.anime.map((a) => ({ id: a.mal_id, name: a.title })),
	);
	assert.deepStrictEqual(
		fields.characters_added,
		saved.characters.map((c) => ({ id: c.mal_id, name: c.name })),
	);
	assert.strictEqual(fields.anime_added.length, 8);
	assert.ok(fields.anime_added.every((a) => typeof a.id === "number" && a.name.length > 0));
	assert.deepStrictEqual(fields.anime_removed, []);
	assert.deepStrictEqual(fields.characters_removed, []);
});

test("a changed profile names what was added and what was removed", () => {
	const previous = {
		data: {
			anime: [{ mal_id: 999, title: "Gone show" }],
			characters: [{ mal_id: 888, name: "Gone character" }],
		},
	};
	const app = createFakeApp({ collections: { anime_favorites: [{ id: "fav1", data: previous }] } });
	run({ app });
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.deepStrictEqual(lines[0][2].anime_removed, [{ id: 999, name: "Gone show" }]);
	assert.deepStrictEqual(lines[0][2].characters_removed, [{ id: 888, name: "Gone character" }]);
	assert.strictEqual(lines[0][2].anime_added.length, 8);
	assert.strictEqual(lines[0][2].characters_added.length, 4);
});

test("an unchanged profile writes one line saying there are no changes", () => {
	const first = run();
	first.app.logs.length = 0;
	const second = run({ app: first.app });
	const lines = infoLines(second.app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeFavorites] no changes");
	assert.strictEqual(lines[0][2].requests, 1);
	assert.strictEqual(lines[0][2].updated, 0);
	assert.deepStrictEqual(lines[0][2].anime_added, []);
	assert.deepStrictEqual(lines[0][2].anime_removed, []);
	assert.deepStrictEqual(lines[0][2].characters_added, []);
	assert.deepStrictEqual(lines[0][2].characters_removed, []);
});

test("a failed profile fetch logs the status and error as fields and no summary", () => {
	const { app } = run({ http: () => respond(503, "") });
	assert.deepStrictEqual(infoLines(app), []);
	const errors = app.logs.filter(([level]) => level === "error");
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0][2].status, 503);
	assert.strictEqual(errors[0][2].error, "MAL profile status 503");
});

test("the Gotify token never reaches a log field", () => {
	const env = { GOTIFY_URL: "https://gotify.test", GOTIFY_TOKEN: "tok-secret-value" };
	const { app } = run({ env, http: gotifyOr(() => respond(403, "")) });
	assert.ok(app.logs.length > 0);
	assert.ok(!JSON.stringify(app.logs).includes("tok-secret-value"));
	assert.ok(!JSON.stringify(app.logs).includes("gotify.test"));
});

test("only calls myanimelist.net", () => {
	const { hook } = run();
	assert.ok(hook.httpCalls.length > 0);
	for (const call of hook.httpCalls) assert.ok(call.url.startsWith("https://myanimelist.net/"), call.url);
});

const { parseProfileFavorites } = require("../../.pb_hooks/lib/malHtml.js");

const profile = parseProfileFavorites(PROFILE);
const copy = (value) => JSON.parse(JSON.stringify(value));
// The profile with every anime favorite removed, the anime section itself is still there
const animeStart = PROFILE.indexOf('id="anime_favorites"');
const characterStart = PROFILE.indexOf('id="character_favorites"');
const emptyAnimeSection =
	PROFILE.slice(0, animeStart) +
	PROFILE.slice(animeStart, characterStart).replace(/<li\b[\s\S]*?<\/li>/g, "") +
	PROFILE.slice(characterStart);

function cachedApp(data) {
	return createFakeApp({ collections: { anime_favorites: [{ id: "fav1", data: { data } }] } });
}

const gotifySent = (hook) => hook.httpCalls.filter((c) => c.url === "https://gotify.test/message");

test("a renamed anime section keeps the cached anime, saves the parsed characters and alerts at once", () => {
	assert.strictEqual(profile.anime.length, 8);
	const app = cachedApp({ anime: profile.anime, characters: [{ mal_id: 888, name: "Gone character" }] });
	const renamed = PROFILE.replace('id="anime_favorites"', 'id="anime_favs"');
	const { hook } = run({ app, env: GOTIFY, http: gotifyOr(() => respond(200, renamed)) });
	const saved = app.records("anime_favorites");
	assert.strictEqual(saved.length, 1);
	assert.deepStrictEqual(copy(saved[0].get("data")), {
		data: { anime: profile.anime, characters: profile.characters },
	});
	const message = "MAL profile has no anime favorites section (the page layout may have changed)";
	const status = statusOf(app, "favorites");
	assert.strictEqual(status.get("consecutive_failures"), 1);
	assert.strictEqual(status.get("alerting"), true);
	assert.strictEqual(status.get("last_success_at"), undefined);
	assert.strictEqual(status.get("last_error"), message);
	assert.strictEqual(gotifySent(hook).length, 1);
	const errors = app.logs.filter(([level]) => level === "error");
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0][2].error, message);
	assert.strictEqual(errors[0][2].status, 200);
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeFavorites] saved 8 anime and 4 characters");
	assert.strictEqual(lines[0][2].updated, 1);
	assert.strictEqual(lines[0][2].failed, 1);
	assert.deepStrictEqual(lines[0][2].anime_added, []);
	assert.deepStrictEqual(lines[0][2].anime_removed, []);
	assert.deepStrictEqual(lines[0][2].characters_removed, [{ id: 888, name: "Gone character" }]);
});

test("an empty anime section keeps the 8 cached anime and alerts at once", () => {
	const cached = { anime: profile.anime, characters: profile.characters };
	const app = cachedApp(cached);
	let saves = 0;
	const originalSave = app.save;
	app.save = (r) => {
		if (r.collectionName === "anime_favorites") saves++;
		return originalSave.call(app, r);
	};
	const { hook } = run({ app, env: GOTIFY, http: gotifyOr(() => respond(200, emptyAnimeSection)) });
	assert.strictEqual(saves, 0);
	assert.deepStrictEqual(copy(app.records("anime_favorites")[0].get("data")), { data: cached });
	const status = statusOf(app, "favorites");
	assert.strictEqual(status.get("alerting"), true);
	assert.strictEqual(status.get("last_success_at"), undefined);
	assert.strictEqual(status.get("last_error"), "MAL profile has an empty anime favorites section while 8 are cached");
	assert.strictEqual(gotifySent(hook).length, 1);
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeFavorites] no changes");
	assert.strictEqual(lines[0][2].failed, 1);
});

test("both sections changed name the two kept lists in one alert", () => {
	const app = cachedApp({ anime: profile.anime, characters: profile.characters });
	const page = emptyAnimeSection.replace('id="character_favorites"', 'id="character_favs"');
	const { hook } = run({ app, env: GOTIFY, http: gotifyOr(() => respond(200, page)) });
	assert.strictEqual(
		statusOf(app, "favorites").get("last_error"),
		"MAL profile has an empty anime favorites section while 8 are cached and no character favorites section (the page layout may have changed)",
	);
	assert.strictEqual(statusOf(app, "favorites").get("consecutive_failures"), 1);
	assert.strictEqual(gotifySent(hook).length, 1);
	assert.deepStrictEqual(copy(app.records("anime_favorites")[0].get("data")), {
		data: { anime: profile.anime, characters: profile.characters },
	});
});

test("a first run with an empty anime section saves the empty list", () => {
	const { app, hook } = run({ env: GOTIFY, http: gotifyOr(() => respond(200, emptyAnimeSection)) });
	const saved = app.records("anime_favorites");
	assert.strictEqual(saved.length, 1);
	assert.deepStrictEqual(copy(saved[0].get("data")), { data: { anime: [], characters: profile.characters } });
	assert.strictEqual(statusOf(app, "favorites").get("last_success_at"), NOW.toISOString());
	assert.strictEqual(gotifySent(hook).length, 0);
});

test("the error line of a failed favorites run carries the duration and the request count", () => {
	const { app } = run({ http: () => respond(503, "busy") });
	const errors = app.logs.filter(([level]) => level === "error");
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(typeof errors[0][2].durationMs, "number");
	assert.strictEqual(errors[0][2].requests, 1);
	assert.strictEqual(errors[0][2].status, 503);
	assert.strictEqual(errors[0][2].error, "MAL profile status 503");
	assert.deepStrictEqual(infoLines(app), []);
});
