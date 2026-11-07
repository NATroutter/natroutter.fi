// alerts.status, seriesTotals, healthOf and nextDueAt: the helpers behind the health and totals log fields.
const test = require("node:test");
const assert = require("node:assert");
const { createFakeApp } = require("../helpers/fakeApp");
const { createAlerts } = require("../../.pb_hooks/lib/alerts.js");
const { seriesTotals, healthOf } = require("../../.pb_hooks/lib/runLog.js");
const { nextDueAt } = require("../../.pb_hooks/lib/schedule.js");
const { createRecord } = require("../helpers/fakeApp");

const NOW = new Date("2026-11-07T12:00:00.000Z");
const HOUR = 3600000;
const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();
const later = (ms) => new Date(NOW.getTime() + ms).toISOString();

function alertsFor(app) {
	const deps = {
		app,
		http: { send: () => ({ statusCode: 200, body: [], json: {} }) },
		env: () => "",
		log: app.logger(),
		newRecord: (name) => createRecord(name),
		sleep: () => {},
		bodyText: () => "",
	};
	return createAlerts(deps, NOW);
}

test("status returns the plain health object of a kind", () => {
	const app = createFakeApp({
		collections: {
			sync_status: [
				{
					kind: "list",
					consecutive_failures: 4,
					alerting: true,
					last_success_at: "2026-11-07 09:00:00.000Z",
					last_failure_at: ago(HOUR),
					last_error: "MAL list status 503",
				},
			],
		},
	});
	assert.deepStrictEqual(alertsFor(app).status("list"), {
		consecutive_failures: 4,
		alerting: true,
		last_success_at: "2026-11-07T09:00:00.000Z",
		last_failure_at: ago(HOUR),
		last_error: "MAL list status 503",
	});
});

test("status gives empty dates as null and an empty error as an empty string", () => {
	const app = createFakeApp({ collections: { sync_status: [{ kind: "cast" }] } });
	assert.deepStrictEqual(alertsFor(app).status("cast"), {
		consecutive_failures: 0,
		alerting: false,
		last_success_at: null,
		last_failure_at: null,
		last_error: "",
	});
});

test("status is null for a missing row and writes nothing", () => {
	const app = createFakeApp({ collections: { sync_status: [] } });
	let saves = 0;
	app.save = () => saves++;
	assert.strictEqual(alertsFor(app).status("list"), null);
	assert.strictEqual(saves, 0);
	assert.strictEqual(app.records("sync_status").length, 0);
});

test("status is null and does not throw when the lookup throws", () => {
	const app = createFakeApp({ collections: { sync_status: [] } });
	app.findFirstRecordByFilter = () => {
		throw new Error("database is locked");
	};
	const alerts = alertsFor(app);
	assert.doesNotThrow(() => alerts.status("list"));
	assert.strictEqual(alerts.status("list"), null);
});

test("healthOf returns null when status throws", () => {
	assert.strictEqual(
		healthOf(
			{
				status: () => {
					throw new Error("broken");
				},
			},
			"list",
		),
		null,
	);
	assert.deepStrictEqual(healthOf({ status: (kind) => ({ kind }) }, "cast"), { kind: "cast" });
});

const series = (fields) => createRecord("anime_series", fields);

test("seriesTotals counts the loaded records", () => {
	const records = [
		series({ id: "a", details_fetched_at: ago(HOUR), cast_fetched_at: ago(HOUR), dubbed: true }),
		series({ id: "b", voices_fetched_at: ago(HOUR) }),
		series({ id: "c" }),
	];
	assert.deepStrictEqual(seriesTotals(records, "details", {}, {}), {
		series: 3,
		with_details: 1,
		with_cast: 1,
		with_voices: 1,
		dubbed: 1,
	});
});

test("seriesTotals applies this run's own results", () => {
	const records = [series({ id: "a" }), series({ id: "b", dubbed: true }), series({ id: "c" })];
	assert.deepStrictEqual(seriesTotals(records, "cast", { a: true }, {}), {
		series: 3,
		with_details: 0,
		with_cast: 1,
		with_voices: 0,
		dubbed: 1,
	});
	assert.deepStrictEqual(seriesTotals(records, "voices", { a: true, b: true }, { a: true, b: false }), {
		series: 3,
		with_details: 0,
		with_cast: 0,
		with_voices: 2,
		dubbed: 1,
	});
});

test("nextDueAt is the earliest time a show becomes due, backoff included", () => {
	const fresh = series({ details_fetched_at: ago(HOUR) });
	const backoff = series({
		details_fetched_at: ago(30 * HOUR),
		sync_state: { details: { failures: 1, retry_after: later(2 * HOUR), last_error: "x" } },
	});
	assert.strictEqual(nextDueAt([fresh], "details", "details_fetched_at").toISOString(), later(23 * HOUR));
	assert.strictEqual(nextDueAt([fresh, backoff], "details", "details_fetched_at").toISOString(), later(2 * HOUR));
});

test("nextDueAt uses the hot age for a watching show and is null for no shows", () => {
	const hot = series({ details_fetched_at: ago(HOUR), list_status: { status: "watching" } });
	assert.strictEqual(nextDueAt([hot], "details", "details_fetched_at").toISOString(), later(5 * HOUR));
	assert.strictEqual(nextDueAt([], "details", "details_fetched_at"), null);
});
