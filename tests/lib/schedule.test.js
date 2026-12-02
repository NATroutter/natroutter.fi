const test = require("node:test");
const assert = require("node:assert");
const { createRecord, createFakeApp } = require("../helpers/fakeApp");
const {
	HOT_MAX_AGE_MS,
	COLD_MAX_AGE_MS,
	RETRY_BASE_MS,
	RETRY_MAX_MS,
	isHot,
	nextRetryAt,
	getKindState,
	markKindFailed,
	markKindOk,
	loadAllSeries,
	pickDue,
} = require("../../.pb_hooks/lib/schedule.js");

const now = new Date("2026-11-07T12:00:00Z");
const hoursAgo = (h) => new Date(now.getTime() - h * 3600000).toISOString();
const series = (fields) => createRecord("anime_series", fields);

test("constants match the plan", () => {
	assert.strictEqual(HOT_MAX_AGE_MS, 6 * 3600000);
	assert.strictEqual(COLD_MAX_AGE_MS, 24 * 3600000);
	assert.strictEqual(RETRY_BASE_MS, 15 * 60000);
	assert.strictEqual(RETRY_MAX_MS, 24 * 3600000);
});

test("isHot is true for watching or currently airing shows", () => {
	assert.strictEqual(isHot(series({ list_status: { status: "watching" } })), true);
	assert.strictEqual(isHot(series({ data: { status: "currently_airing" } })), true);
	assert.strictEqual(
		isHot(series({ list_status: { status: "completed" }, data: { status: "finished_airing" } })),
		false,
	);
	assert.strictEqual(isHot(series({})), false);
});

test("pickDue puts never fetched shows first then oldest", () => {
	const a = series({ id: "a", details_fetched_at: "2026-11-06T00:00:00Z" });
	const b = series({ id: "b", details_fetched_at: "" });
	const c = series({ id: "c", details_fetched_at: "2026-11-05T00:00:00Z" });
	const due = pickDue([a, b, c], "details", "details_fetched_at", now, 2);
	assert.deepStrictEqual(
		due.map((r) => r.id),
		["b", "c"],
	);
});

test("pickDue refreshes hot shows after 6 hours and others after 24 hours", () => {
	const watching = series({ id: "watching", list_status: { status: "watching" }, details_fetched_at: hoursAgo(7) });
	const doneRecent = series({
		id: "doneRecent",
		list_status: { status: "completed" },
		details_fetched_at: hoursAgo(7),
	});
	const doneOld = series({ id: "doneOld", list_status: { status: "completed" }, details_fetched_at: hoursAgo(25) });
	const airing = series({ id: "airing", data: { status: "currently_airing" }, details_fetched_at: hoursAgo(7) });
	const due = pickDue([watching, doneRecent, doneOld, airing], "details", "details_fetched_at", now, 10);
	assert.deepStrictEqual(due.map((r) => r.id).sort(), ["airing", "doneOld", "watching"]);
});

test("pickDue skips shows in backoff", () => {
	const retryAt = new Date(now.getTime() + 3600000).toISOString();
	const blocked = series({
		id: "blocked",
		details_fetched_at: "",
		sync_state: { details: { failures: 1, retry_after: retryAt } },
	});
	const otherKind = series({
		id: "other",
		details_fetched_at: "",
		sync_state: { cast: { failures: 1, retry_after: retryAt } },
	});
	const due = pickDue([blocked, otherKind], "details", "details_fetched_at", now, 10);
	assert.deepStrictEqual(
		due.map((r) => r.id),
		["other"],
	);
});

test("pickDue reads PocketBase style timestamps", () => {
	const fresh = series({ id: "fresh", details_fetched_at: "2026-11-07 11:00:00.000Z" });
	const stale = series({ id: "stale", details_fetched_at: "2026-11-05 11:00:00.000Z" });
	const due = pickDue([fresh, stale], "details", "details_fetched_at", now, 10);
	assert.deepStrictEqual(
		due.map((r) => r.id),
		["stale"],
	);
});

test("nextRetryAt backs off exponentially up to a day", () => {
	const minutes = (n) => new Date(now.getTime() + n * 60000).toISOString();
	assert.strictEqual(nextRetryAt(1, now).toISOString(), minutes(15));
	assert.strictEqual(nextRetryAt(2, now).toISOString(), minutes(30));
	assert.strictEqual(nextRetryAt(3, now).toISOString(), minutes(60));
	assert.strictEqual(nextRetryAt(20, now).toISOString(), minutes(24 * 60));
});

test("getKindState returns defaults for missing state", () => {
	assert.deepStrictEqual(getKindState(series({}), "details"), { failures: 0, retry_after: "", last_error: "" });
});

test("markKindFailed counts failures and markKindOk clears them", () => {
	const record = series({ sync_state: { cast: { failures: 4, retry_after: "x", last_error: "keep" } } });
	markKindFailed(record, "details", "boom", now);
	markKindFailed(record, "details", "boom", now);
	assert.deepStrictEqual(getKindState(record, "details"), {
		failures: 2,
		retry_after: nextRetryAt(2, now).toISOString(),
		last_error: "boom",
	});
	assert.strictEqual(getKindState(record, "cast").failures, 4);
	markKindOk(record, "details");
	assert.deepStrictEqual(getKindState(record, "details"), { failures: 0, retry_after: "", last_error: "" });
	assert.strictEqual(getKindState(record, "cast").last_error, "keep");
});

test("loadAllSeries reads past 1000 records", () => {
	const rows = [];
	for (let i = 0; i < 1500; i++) rows.push({ id: "s" + i, anime_id: i });
	const app = createFakeApp({ collections: { anime_series: rows } });
	assert.strictEqual(loadAllSeries({ app }).length, 1500);
});
