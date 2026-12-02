const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");

const HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "animeHistory.pb.js");
const RSS = fs.readFileSync(path.join(__dirname, "..", "fixtures", "mal", "rss-rwe.xml"), "utf8");
const NOW = new Date("2026-11-07T12:00:00Z");
const CRON = "Update Anime History";

function run({ http, app } = {}) {
	const fakeApp = app || createFakeApp({});
	const hook = loadHook(HOOK, {
		app: fakeApp,
		http: http || (() => respond(200, RSS)),
		now: NOW,
	});
	hook.runCron(CRON);
	return { app: fakeApp, hook };
}

function rssWith(items) {
	return `<?xml version="1.0"?><rss><channel>${items}</channel></rss>`;
}

test("fetches the MAL RSS feed", () => {
	const { hook } = run();
	assert.strictEqual(hook.httpCalls.length, 1);
	assert.strictEqual(hook.httpCalls[0].url, "https://myanimelist.net/rss.php?type=rwe&u=NATroutter");
});

test("saves a snapshot in the shape getHistory reads", () => {
	const { app } = run();
	const saved = app.records("anime_history");
	assert.strictEqual(saved.length, 1);
	const data = saved[0].get("data");
	assert.strictEqual(data.data.length, 50);
	assert.deepStrictEqual(data.data[0], {
		entry: {
			mal_id: 61987,
			type: "anime",
			name: "Kusuriya no Hitorigoto 3rd Season",
			url: "https://myanimelist.net/anime/61987",
		},
		increment: 4,
		date: "2026-11-06T17:36:26+00:00",
	});
});

test("converts PDT offset to UTC", () => {
	const { app } = run();
	const data = app.records("anime_history")[0].get("data");
	assert.strictEqual(data.data[49].date, "2026-10-15T21:25:21+00:00");
});

test("decodes XML entities and skips episode 0 and future items", () => {
	const rss = rssWith(`
<item><title>Kaguya-sama wa Kokurasetai: Tensai-tachi no Ren&apos;ai &amp; &quot;Zunousen&quot;</title>
<link>https://myanimelist.net/anime/40591/Kaguya</link><guid>x</guid>
<description><![CDATA[Re-watching - 7 of 12 episodes]]></description>
<pubDate>Sun, 01 Nov 2026 01:02:03 +0000</pubDate></item>
<item><title>Future Show</title><link>https://myanimelist.net/anime/2/Future</link><guid>x</guid>
<description><![CDATA[Watching - 3 of 12 episodes]]></description>
<pubDate>Fri, 01 Jan 2100 00:00:00 +0000</pubDate></item>
<item><title>Some Plan</title><link>https://myanimelist.net/anime/1/Some</link><guid>x</guid>
<description><![CDATA[Plan to Watch - 0 of 12 episodes]]></description>
<pubDate>Sat, 07 Nov 2026 01:02:03 +0000</pubDate></item>`);
	const { app } = run({ http: () => respond(200, rss) });
	const saved = app.records("anime_history");
	assert.strictEqual(saved.length, 1);
	const entries = saved[0].get("data").data;
	assert.strictEqual(entries.length, 1);
	assert.strictEqual(entries[0].entry.name, `Kaguya-sama wa Kokurasetai: Tensai-tachi no Ren'ai & "Zunousen"`);
	assert.strictEqual(entries[0].entry.mal_id, 40591);
	assert.strictEqual(entries[0].increment, 7);
	assert.strictEqual(entries[0].date, "2026-11-01T01:02:03+00:00");
});

test("does not save when data matches the latest snapshot", () => {
	const first = run();
	assert.strictEqual(first.app.records("anime_history").length, 1);
	const second = run({ app: first.app });
	assert.strictEqual(second.app.records("anime_history").length, 1);
	assert.ok(second.app.logs.some(([, message]) => /no new entries/.test(message)));
});

test("logs and returns when the request throws", () => {
	const { app } = run({
		http: () => {
			throw new Error("dial tcp timeout");
		},
	});
	assert.strictEqual(app.records("anime_history").length, 0);
	assert.ok(app.logs.some(([level, message]) => level === "error" && /dial tcp timeout/.test(message)));
});

test("does not save on non-200 status", () => {
	const { app } = run({ http: () => respond(503, "") });
	assert.strictEqual(app.records("anime_history").length, 0);
	assert.ok(app.logs.some(([level, message]) => level === "error" && /503/.test(message)));
});

const statusOf = (app, kind) => app.records("sync_status").find((r) => r.get("kind") === kind);

test("reports history success even when nothing changed", () => {
	const first = run();
	assert.strictEqual(statusOf(first.app, "history").get("last_success_at"), NOW.toISOString());
	const second = run({ app: first.app });
	assert.strictEqual(second.app.records("anime_history").length, 1);
	assert.strictEqual(statusOf(second.app, "history").get("last_success_at"), NOW.toISOString());
	assert.strictEqual(statusOf(second.app, "history").get("consecutive_failures"), 0);
});

test("reports history failures", () => {
	const status503 = run({ http: () => respond(503, "") });
	assert.strictEqual(statusOf(status503.app, "history").get("consecutive_failures"), 1);
	const thrown = run({
		http: () => {
			throw new Error("dial tcp timeout");
		},
	});
	assert.strictEqual(statusOf(thrown.app, "history").get("consecutive_failures"), 1);
	const empty = run({ http: () => respond(200, "<html></html>") });
	assert.strictEqual(statusOf(empty.app, "history").get("consecutive_failures"), 1);
});

test("sends the browser user agent", () => {
	const { hook } = run();
	assert.match(hook.httpCalls[0].headers["user-agent"], /Chrome\/130/);
});

const infoLines = (app) =>
	app.logs.filter(([level, message]) => level === "info" && message.startsWith("[AnimeHistory]"));

const rssItem = (id, title, episode, pubDate) =>
	`<item><title>${title}</title><link>https://myanimelist.net/anime/${id}/x</link><guid>x</guid>` +
	`<description><![CDATA[Watching - ${episode} of 12 episodes]]></description><pubDate>${pubDate}</pubDate></item>`;

test("a first run writes one summary line with the new entries", () => {
	const { app } = run();
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	const [, message, fields] = lines[0];
	assert.strictEqual(message, "[AnimeHistory] saved 50 new entries");
	assert.strictEqual(typeof fields.durationMs, "number");
	assert.strictEqual(fields.requests, 1);
	assert.strictEqual(fields.updated, 50);
	assert.strictEqual(fields.failed, 0);
	assert.strictEqual(fields.entries.length, 50);
	assert.deepStrictEqual(fields.entries[0], {
		anime_id: 61987,
		title: "Kusuriya no Hitorigoto 3rd Season",
		episode: 4,
		date: "2026-11-06T17:36:26+00:00",
	});
	assert.ok(!("truncated" in fields));
});

test("an unchanged feed writes one line saying there are no new entries", () => {
	const first = run();
	first.app.logs.length = 0;
	const second = run({ app: first.app });
	const lines = infoLines(second.app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeHistory] no new entries");
	assert.deepStrictEqual(lines[0][2].entries, []);
	assert.strictEqual(lines[0][2].updated, 0);
	assert.strictEqual(lines[0][2].requests, 1);
});

test("only entries missing from the latest snapshot count as new", () => {
	const older = rssItem(1, "One", 3, "Sat, 07 Nov 2026 01:00:00 +0000");
	const newer = rssItem(2, "Two", 1, "Sat, 07 Nov 2026 02:00:00 +0000");
	const first = run({ http: () => respond(200, rssWith(older)) });
	first.app.logs.length = 0;
	const second = run({ app: first.app, http: () => respond(200, rssWith(newer + older)) });
	const lines = infoLines(second.app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[AnimeHistory] saved 1 new entries");
	assert.deepStrictEqual(lines[0][2].entries, [
		{ anime_id: 2, title: "Two", episode: 1, date: "2026-11-07T02:00:00+00:00" },
	]);
});

test("a failed feed logs the status and error as fields and no summary", () => {
	const { app } = run({ http: () => respond(503, "") });
	assert.deepStrictEqual(infoLines(app), []);
	const errors = app.logs.filter(([level]) => level === "error");
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0][2].status, 503);
	assert.match(errors[0][2].error, /503/);
	const thrown = run({
		http: () => {
			throw new Error("dial tcp timeout");
		},
	});
	assert.deepStrictEqual(infoLines(thrown.app), []);
	const thrownError = thrown.app.logs.find(([level]) => level === "error");
	assert.strictEqual(thrownError[2].status, 0);
	assert.match(thrownError[2].error, /dial tcp timeout/);
});

test("an empty feed warns with fields and writes no summary", () => {
	const { app } = run({ http: () => respond(200, "<html><body>Too many requests</body></html>") });
	assert.deepStrictEqual(infoLines(app), []);
	const warning = app.logs.find(([level]) => level === "warn");
	assert.strictEqual(warning[2].status, 200);
});

test("does not save an empty snapshot when RSS has no items", () => {
	const { app } = run({ http: () => respond(200, "<html><body>Too many requests</body></html>") });
	assert.strictEqual(app.records("anime_history").length, 0);
	assert.ok(app.logs.some(([level]) => level === "warn" || level === "error"));
});

test("an out of range numeric entity is dropped instead of breaking the run", () => {
	const rss = rssWith(rssItem(1, "Bad &#99999999;entity &#x110000;&middot; ok", 3, "Sat, 07 Nov 2026 01:00:00 +0000"));
	const { app } = run({ http: () => respond(200, rss) });
	const saved = app.records("anime_history");
	assert.strictEqual(saved.length, 1);
	assert.strictEqual(saved[0].get("data").data[0].entry.name, "Bad entity · ok");
});

test("the error and warning lines of a failed history run carry the duration and the request count", () => {
	const failures = [
		() => respond(503, ""),
		() => {
			throw new Error("dial tcp timeout");
		},
		() => respond(200, "<html><body>Too many requests</body></html>"),
	];
	for (const http of failures) {
		const { app } = run({ http });
		const lines = app.logs.filter(([level, message]) => level !== "info" && message.startsWith("[AnimeHistory]"));
		assert.strictEqual(lines.length, 1);
		assert.strictEqual(typeof lines[0][2].durationMs, "number");
		assert.strictEqual(lines[0][2].requests, 1);
		assert.deepStrictEqual(infoLines(app), []);
	}
});

test("a feed that only reordered or lost entries is saved and logged as no new entries", () => {
	const one = rssItem(1, "One", 3, "Sat, 07 Nov 2026 01:00:00 +0000");
	const two = rssItem(2, "Two", 1, "Sat, 07 Nov 2026 02:00:00 +0000");
	const { app } = run({ http: () => respond(200, rssWith(one + two)) });
	for (const feed of [two + one, one]) {
		app.logs.length = 0;
		run({ app, http: () => respond(200, rssWith(feed)) });
		const lines = infoLines(app);
		assert.strictEqual(lines.length, 1);
		assert.strictEqual(lines[0][1], "[AnimeHistory] no new entries");
		assert.deepStrictEqual(lines[0][2].entries, []);
		assert.strictEqual(lines[0][2].updated, 0);
	}
	assert.strictEqual(app.records("anime_history").length, 3);
});
