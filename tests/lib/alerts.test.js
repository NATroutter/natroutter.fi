const test = require("node:test");
const assert = require("node:assert");
const { createFakeApp, createRecord } = require("../helpers/fakeApp");
const { respond } = require("../helpers/pbHarness");
const { createAlerts, sendGotify, STALE_THRESHOLDS_MS } = require("../../.pb_hooks/lib/alerts.js");

const NOW = new Date("2026-11-07T12:00:00.000Z");
const HOUR = 3600000;

function setup({ env, http, status } = {}) {
	const app = createFakeApp({ collections: { sync_status: status ? [status] : [] } });
	const calls = [];
	const environment = env || { GOTIFY_URL: "https://gotify.example/", GOTIFY_TOKEN: "secret-token" };
	const deps = {
		app,
		http: {
			send(opts) {
				calls.push(JSON.parse(JSON.stringify(opts)));
				return http ? http(opts) : respond(200, { id: 1 });
			},
		},
		env: (name) => environment[name] || "",
		log: app.logger(),
		newRecord: (name) => createRecord(name),
		sleep: () => {},
		bodyText: (res) => Buffer.from(res.body).toString("utf8"),
	};
	return { app, deps, calls, alerts: createAlerts(deps, NOW) };
}

function statusRecord(fields) {
	return Object.assign({ id: "s1", kind: "details", consecutive_failures: 0, alerting: false }, fields);
}

function savedStatus(app, kind) {
	return app.records("sync_status").find((r) => r.get("kind") === kind);
}

test("loadStatus does not create a record when the lookup fails for another reason", () => {
	const { alerts, app } = setup();
	app.findFirstRecordByFilter = () => {
		throw new Error("invalid filter field kind");
	};
	assert.doesNotThrow(() => alerts.success("list"));
	assert.doesNotThrow(() => alerts.failure("list", "boom"));
	assert.strictEqual(app.records("sync_status").length, 0);
	const warnings = app.logs.filter(([level]) => level === "warn").map(([, message]) => message);
	assert.strictEqual(warnings.length, 2);
	assert.match(warnings[0], /invalid filter field kind/);
});

test("alerts after the third failure only", () => {
	const { alerts, calls, app } = setup();
	alerts.failure("details", "MAL API status 500");
	alerts.failure("details", "MAL API status 500");
	assert.strictEqual(calls.length, 0);
	alerts.failure("details", "MAL API status 500");
	assert.strictEqual(calls.length, 1);
	assert.strictEqual(calls[0].url, "https://gotify.example/message");
	assert.strictEqual(calls[0].method, "POST");
	assert.strictEqual(calls[0].headers["X-Gotify-Key"], "secret-token");
	assert.strictEqual(calls[0].headers["content-type"], "application/json");
	const body = JSON.parse(calls[0].body);
	assert.strictEqual(body.title, "natroutter.fi: details broken");
	assert.strictEqual(body.priority, 8);
	assert.strictEqual(body.message, "details failed 3 times, no success recorded yet: MAL API status 500");
	alerts.failure("details", "MAL API status 500");
	assert.strictEqual(calls.length, 1);
	const record = savedStatus(app, "details");
	assert.strictEqual(record.get("alerting"), true);
	assert.strictEqual(record.get("consecutive_failures"), 4);
	assert.strictEqual(record.get("last_alert_at"), NOW.toISOString());
	assert.strictEqual(record.get("last_failure_at"), NOW.toISOString());
});

test("the alert message names the last success time", () => {
	const { alerts, calls } = setup({
		status: statusRecord({ consecutive_failures: 2, last_success_at: "2026-11-07 10:00:00.000Z" }),
	});
	alerts.failure("details", "MAL API status 500");
	assert.strictEqual(
		JSON.parse(calls[0].body).message,
		"details failed 3 times, last success 2026-11-07T10:00:00.000Z: MAL API status 500",
	);
});

test("immediate failures alert on the first call", () => {
	const { alerts, calls } = setup();
	alerts.failure("list.stale", "list has not synced", { immediate: true });
	assert.strictEqual(calls.length, 1);
	const body = JSON.parse(calls[0].body);
	assert.strictEqual(body.title, "natroutter.fi: list.stale broken");
	assert.strictEqual(body.priority, 8);
	assert.match(body.message, /^list\.stale failed 1 time, no success recorded yet: /);
});

test("truncates the stored error to 2000 characters", () => {
	const { alerts, app } = setup();
	alerts.failure("details", "x".repeat(3000));
	assert.strictEqual(savedStatus(app, "details").get("last_error").length, 2000);
});

test("reminds once a day while broken", () => {
	const alerting = (hoursAgo) =>
		statusRecord({
			consecutive_failures: 5,
			alerting: true,
			last_alert_at: new Date(NOW.getTime() - hoursAgo * HOUR).toISOString(),
		});

	const late = setup({ status: alerting(25) });
	late.alerts.failure("details", "MAL API status 500");
	assert.strictEqual(late.calls.length, 1);
	const body = JSON.parse(late.calls[0].body);
	assert.strictEqual(body.title, "natroutter.fi: details still broken");
	assert.strictEqual(body.priority, 5);
	assert.strictEqual(savedStatus(late.app, "details").get("last_alert_at"), NOW.toISOString());

	const early = setup({ status: alerting(23) });
	early.alerts.failure("details", "MAL API status 500");
	assert.strictEqual(early.calls.length, 0);
});

test("recovery sends one message and resets state", () => {
	const { alerts, calls, app } = setup({
		status: statusRecord({ consecutive_failures: 4, alerting: true, last_alert_at: NOW.toISOString() }),
	});
	alerts.success("details");
	assert.strictEqual(calls.length, 1);
	const body = JSON.parse(calls[0].body);
	assert.strictEqual(body.title, "natroutter.fi: details recovered");
	assert.strictEqual(body.priority, 3);
	assert.strictEqual(body.message, "details recovered after 4 times, no success recorded yet");
	const record = savedStatus(app, "details");
	assert.strictEqual(record.get("alerting"), false);
	assert.strictEqual(record.get("consecutive_failures"), 0);
	assert.strictEqual(record.get("last_success_at"), NOW.toISOString());
	alerts.success("details");
	assert.strictEqual(calls.length, 1);
});

test("success without an earlier failure creates the record and sends nothing", () => {
	const { alerts, calls, app } = setup();
	alerts.success("list");
	assert.strictEqual(calls.length, 0);
	assert.strictEqual(savedStatus(app, "list").get("last_success_at"), NOW.toISOString());
});

test("the token never appears in a URL or a log line", () => {
	const { alerts, calls, app } = setup({ http: () => respond(500, "boom") });
	alerts.failure("details", "MAL API status 500", { immediate: true });
	alerts.failure("details", "MAL API status 500");
	alerts.success("details");
	sendGotify(setup({ env: { GOTIFY_URL: "https://gotify.example", GOTIFY_TOKEN: "secret-token" } }).deps, "t", "m", 5);
	assert.ok(calls.length > 0);
	for (const call of calls) assert.ok(!call.url.includes("secret-token"));
	assert.ok(app.logs.length > 0);
	for (const [, message] of app.logs) assert.ok(!message.includes("secret-token"));
});

test("missing Gotify config only warns", () => {
	const { alerts, calls, app } = setup({ env: { GOTIFY_URL: "", GOTIFY_TOKEN: "secret-token" } });
	alerts.failure("list.stale", "stale", { immediate: true });
	assert.strictEqual(calls.length, 0);
	assert.ok(app.logs.some(([level, message]) => level === "warn" && /not configured/.test(message)));
	assert.strictEqual(savedStatus(app, "list.stale").get("consecutive_failures"), 1);
});

test("Gotify failures never break the caller", () => {
	const { alerts, app } = setup({
		http: () => {
			throw new Error("dial tcp refused");
		},
	});
	assert.doesNotThrow(() => alerts.failure("list.stale", "stale", { immediate: true }));
	const record = savedStatus(app, "list.stale");
	assert.ok(record);
	assert.strictEqual(record.get("consecutive_failures"), 1);
	assert.ok(app.logs.some(([level]) => level === "warn"));
	// The alert was not delivered, so the next failure tries again
	assert.strictEqual(record.get("alerting"), false);
});

test("sendGotify returns false for a non-200 answer", () => {
	const { deps } = setup({ http: () => respond(401, "unauthorized") });
	assert.strictEqual(sendGotify(deps, "t", "m", 5), false);
});

test("stale thresholds match the plan", () => {
	assert.deepStrictEqual(STALE_THRESHOLDS_MS, {
		list: 30 * 60000,
		favorites: 3 * HOUR,
		history: 12 * HOUR,
		manga_relations: 2 * 86400000,
		details: 2 * 86400000,
		cast: 2 * 86400000,
		voices: 2 * 86400000,
	});
});
