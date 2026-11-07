const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createFakeApp } = require("../helpers/fakeApp");
const { loadHook, respond } = require("../helpers/pbHarness");
const config = require("../../.pb_hooks/lib/config.js");

const HOOK = path.join(__dirname, "..", "..", ".pb_hooks", "malProbe.pb.js");
const FIXTURES = path.join(__dirname, "..", "fixtures", "mal");
const read = (name) => fs.readFileSync(path.join(FIXTURES, name), "utf8");
const CRON = "MAL Probe";

const PAGES = {
	"https://myanimelist.net/rss.php?type=rwe&u=NATroutter": read("rss-rwe.xml"),
	"https://myanimelist.net/anime/61987/x/characters": read("anime-61987-characters.html"),
	"https://myanimelist.net/profile/NATroutter": read("profile-favorites.html"),
};

function run(http) {
	const app = createFakeApp({});
	const hook = loadHook(HOOK, { app, http, now: new Date("2026-11-07T12:00:00Z") });
	hook.runCron(CRON);
	return { app, hook };
}

test("registers the cron every 15 minutes", () => {
	const hook = loadHook(HOOK, { app: createFakeApp({}), http: () => respond(200, "") });
	assert.strictEqual(hook.crons.get(CRON).schedule, "*/15 * * * *");
});

test("logs found markers for all three pages", () => {
	const { app } = run((opts) => respond(200, PAGES[opts.url]));
	const probeLines = app.logs.filter(([, message]) => message.startsWith("[MalProbe] "));
	assert.strictEqual(probeLines.length, 3);
	for (const [level, message] of probeLines) {
		assert.strictEqual(level, "info");
		assert.match(message, /^\[MalProbe\] (rss|characters|profile) status=200 bytes=\d+ marker=found$/);
	}
	const names = probeLines.map(([, message]) => /^\[MalProbe\] (\w+)/.exec(message)[1]);
	assert.deepStrictEqual(names, ["rss", "characters", "profile"]);
});

test("logs status and missing marker on 403", () => {
	const { app } = run(() => respond(403, "Forbidden"));
	const probeLines = app.logs.filter(([, message]) => message.startsWith("[MalProbe] "));
	assert.strictEqual(probeLines.length, 3);
	for (const [level, message] of probeLines) {
		assert.strictEqual(level, "warn");
		assert.match(message, /status=403/);
		assert.match(message, /marker=missing/);
	}
});

test("logs thrown errors without crashing", () => {
	const { app } = run(() => {
		throw new Error("dial tcp timeout");
	});
	const probeLines = app.logs.filter(([, message]) => message.startsWith("[MalProbe] "));
	assert.strictEqual(probeLines.length, 3);
	for (const [level, message] of probeLines) {
		assert.strictEqual(level, "error");
		assert.match(message, /error=/);
		assert.match(message, /dial tcp timeout/);
	}
});

test("sends the browser user agent", () => {
	const { hook } = run((opts) => respond(200, PAGES[opts.url]));
	assert.strictEqual(hook.httpCalls.length, 3);
	for (const call of hook.httpCalls) {
		assert.deepStrictEqual(call.headers, { "user-agent": config.USER_AGENT });
		assert.strictEqual(call.method, "GET");
		assert.strictEqual(call.timeout, 30);
	}
});
