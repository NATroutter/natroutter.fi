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
	assert.ok(second.app.logs.some(([, message]) => /up to date/.test(message)));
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
		app: createFakeApp({ collections: { anime_favorites: [{ id: "fav1", data: { data: { anime: [1], characters: [] } } }] } }),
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

test("only calls myanimelist.net", () => {
	const { hook } = run();
	assert.ok(hook.httpCalls.length > 0);
	for (const call of hook.httpCalls) assert.ok(call.url.startsWith("https://myanimelist.net/"), call.url);
});
