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

const infoLines = (app) => app.logs.filter(([level]) => level === "info");
const warnLines = (app) => app.logs.filter(([level]) => level === "warn");

test("sending an alert writes one info line with the state in its fields", () => {
	const { alerts, app } = setup();
	alerts.failure("list.stale", "list has not synced", { immediate: true });
	assert.deepStrictEqual(infoLines(app), [
		[
			"info",
			"[Alerts] list.stale alert sent",
			{
				kind: "list.stale",
				consecutive_failures: 1,
				alerting: true,
				immediate: true,
				last_error: "list has not synced",
				sent: true,
			},
		],
	]);
});

test("a reminder writes an info line too", () => {
	const { alerts, app } = setup({
		status: statusRecord({
			consecutive_failures: 5,
			alerting: true,
			last_alert_at: new Date(NOW.getTime() - 25 * HOUR).toISOString(),
		}),
	});
	alerts.failure("details", "MAL API status 500");
	const lines = infoLines(app);
	assert.strictEqual(lines.length, 1);
	assert.strictEqual(lines[0][1], "[Alerts] details reminder sent");
	assert.deepStrictEqual(lines[0][2], {
		kind: "details",
		consecutive_failures: 6,
		alerting: true,
		immediate: false,
		last_error: "MAL API status 500",
		sent: true,
	});
});

test("a failure below the alert threshold writes no info line", () => {
	const { alerts, app } = setup();
	alerts.failure("details", "MAL API status 500");
	assert.strictEqual(infoLines(app).length, 0);
});

test("clearing an alert writes one info line", () => {
	const { alerts, app } = setup({
		status: statusRecord({
			consecutive_failures: 4,
			alerting: true,
			last_error: "MAL API status 500",
			last_alert_at: NOW.toISOString(),
		}),
	});
	alerts.success("details");
	assert.deepStrictEqual(infoLines(app), [
		[
			"info",
			"[Alerts] details recovered, alert cleared",
			{
				kind: "details",
				consecutive_failures: 4,
				alerting: false,
				immediate: false,
				last_error: "MAL API status 500",
				sent: true,
			},
		],
	]);
	alerts.success("details");
	assert.strictEqual(infoLines(app).length, 1);
});

test("a Gotify warning carries the alert state and sent false", () => {
	const { alerts, app } = setup({ env: { GOTIFY_URL: "", GOTIFY_TOKEN: "secret-token" } });
	alerts.failure("list.stale", "stale", { immediate: true });
	const warnings = warnLines(app);
	assert.strictEqual(warnings.length, 1);
	assert.deepStrictEqual(warnings[0][2], {
		kind: "list.stale",
		consecutive_failures: 1,
		alerting: false,
		immediate: true,
		last_error: "stale",
		sent: false,
	});
});

test("a rejected Gotify send warns with the error and sent false", () => {
	const { alerts, app } = setup({ http: () => respond(401, "unauthorized") });
	alerts.failure("details", "MAL API status 500", { immediate: true });
	const warnings = warnLines(app);
	assert.strictEqual(warnings.length, 1);
	assert.strictEqual(warnings[0][2].sent, false);
	assert.strictEqual(warnings[0][2].kind, "details");
	assert.match(warnings[0][2].error, /401/);
	assert.strictEqual(infoLines(app).length, 0);
});

test("the token and the Gotify URL never appear in a log field", () => {
	const { alerts, app } = setup({ http: () => respond(500, "boom") });
	alerts.failure("details", "MAL API status 500", { immediate: true });
	alerts.success("details");
	const text = JSON.stringify(app.logs);
	assert.ok(!text.includes("secret-token"));
	assert.ok(!text.includes("gotify.example"));
});

test("an immediate failure still reaches Gotify when sync_status cannot be read", () => {
	const { alerts, app, calls } = setup();
	app.findFirstRecordByFilter = () => {
		throw new Error("database is locked");
	};
	alerts.failure("voices", "MAL characters page status 403 (anime 1)", { immediate: true });
	assert.strictEqual(calls.length, 1);
	assert.strictEqual(calls[0].headers["X-Gotify-Key"], "secret-token");
	const body = JSON.parse(calls[0].body);
	assert.strictEqual(body.title, "natroutter.fi: voices broken");
	assert.strictEqual(body.priority, 8);
	assert.strictEqual(
		body.message,
		"voices failed, the alert state could not be read: MAL characters page status 403 (anime 1)",
	);
	assert.strictEqual(app.records("sync_status").length, 0);
});

test("a normal failure sends nothing when sync_status cannot be read", () => {
	const { alerts, app, calls } = setup();
	app.findFirstRecordByFilter = () => {
		throw new Error("database is locked");
	};
	alerts.failure("voices", "MAL characters page status 500 (anime 1)");
	assert.strictEqual(calls.length, 0);
});

test("runResult records one failure that sums up the run", () => {
	const { alerts, app, calls } = setup();
	alerts.runResult("details", [{ message: "a" }, { message: "b" }, { message: "c" }]);
	const record = savedStatus(app, "details");
	assert.strictEqual(record.get("consecutive_failures"), 1);
	assert.strictEqual(record.get("last_error"), "3 failures: a | b | c");
	assert.strictEqual(calls.length, 0);
});

test("runResult keeps a single message as it is and alerts at once when one failure is immediate", () => {
	const single = setup();
	single.alerts.runResult("voices", [{ message: "only one" }]);
	assert.strictEqual(savedStatus(single.app, "voices").get("last_error"), "only one");
	assert.strictEqual(single.calls.length, 0);

	const immediate = setup();
	immediate.alerts.runResult("voices", [{ message: "a" }, { message: "b", immediate: true }]);
	assert.strictEqual(immediate.calls.length, 1);
	assert.strictEqual(savedStatus(immediate.app, "voices").get("alerting"), true);
});

test("runResult records a success for a run without failures", () => {
	const { alerts, app } = setup({ status: statusRecord({ consecutive_failures: 2 }) });
	alerts.runResult("details", []);
	const record = savedStatus(app, "details");
	assert.strictEqual(record.get("consecutive_failures"), 0);
	assert.strictEqual(record.get("last_success_at"), NOW.toISOString());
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
