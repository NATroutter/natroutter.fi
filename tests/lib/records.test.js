const test = require("node:test");
const assert = require("node:assert");
const { createRecord } = require("../helpers/fakeApp");
const { readJson, readDate } = require("../../.pb_hooks/lib/records.js");

test("readJson parses JSON fields and falls back", () => {
	const record = createRecord("anime_series", {
		data: { status: "currently_airing" },
		empty: "",
		bad: "{oops",
		nul: "null",
	});
	assert.deepStrictEqual(readJson(record, "data", {}), { status: "currently_airing" });
	assert.deepStrictEqual(readJson(record, "empty", { a: 1 }), { a: 1 });
	assert.deepStrictEqual(readJson(record, "bad", []), []);
	assert.deepStrictEqual(readJson(record, "nul", "x"), "x");
	assert.deepStrictEqual(readJson(record, "missing", null), null);
});

test("readDate reads PocketBase and ISO dates", () => {
	const record = createRecord("anime_series", {
		pb: "2026-11-07 12:00:00.000Z",
		iso: "2026-11-07T12:00:00.000Z",
		empty: "",
		junk: "garbage",
	});
	assert.strictEqual(readDate(record, "pb").toISOString(), "2026-11-07T12:00:00.000Z");
	assert.strictEqual(readDate(record, "iso").toISOString(), "2026-11-07T12:00:00.000Z");
	assert.strictEqual(readDate(record, "empty"), null);
	assert.strictEqual(readDate(record, "junk"), null);
});
