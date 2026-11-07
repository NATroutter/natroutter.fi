const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { loadMigration, createSchemaApp } = require("../helpers/migrationHarness");

const MIGRATIONS = path.join(__dirname, "..", "..", ".pb_migrations");

test("1794009600 makes character_meta and fetched_at optional", () => {
	const migration = loadMigration(path.join(MIGRATIONS, "1794009600_anime_series_optional_fields.js"));
	const app = createSchemaApp({
		anime_series: [
			{ name: "anime_id", type: "number", required: true },
			{ name: "character_meta", type: "json", required: true },
			{ name: "fetched_at", type: "date", required: true },
		],
	});
	const fields = () => app.findCollectionByNameOrId("anime_series").fields;

	migration.up(app);
	assert.strictEqual(fields().getByName("character_meta").required, false);
	assert.strictEqual(fields().getByName("fetched_at").required, false);
	assert.strictEqual(fields().getByName("anime_id").required, true);
	assert.deepStrictEqual(app.saved, ["anime_series"]);

	migration.down(app);
	assert.strictEqual(fields().getByName("character_meta").required, true);
	assert.strictEqual(fields().getByName("fetched_at").required, true);
});

test("1794009700 adds the sync fields and sync_status collection", () => {
	const migration = loadMigration(path.join(MIGRATIONS, "1794009700_anime_sync_fields.js"));
	const app = createSchemaApp({
		anime_series: [{ name: "anime_id", type: "number", required: true }],
		anime_characters: [{ name: "character_id", type: "number", required: true }],
	});
	const fields = (name) => app.findCollectionByNameOrId(name).fields;
	const names = (name) => fields(name).list.map((field) => field.name);

	migration.up(app);

	const details = fields("anime_series").getByName("details");
	assert.strictEqual(details.type, "json");
	assert.strictEqual(details.maxSize, 2000000);
	assert.notStrictEqual(details.required, true);
	const syncState = fields("anime_series").getByName("sync_state");
	assert.strictEqual(syncState.type, "json");
	assert.strictEqual(syncState.maxSize, 200000);
	assert.notStrictEqual(syncState.required, true);
	for (const name of ["details_fetched_at", "cast_fetched_at", "voices_fetched_at"]) {
		const field = fields("anime_series").getByName(name);
		assert.strictEqual(field.type, "date", name);
		assert.notStrictEqual(field.required, true, name);
	}
	const voices = fields("anime_characters").getByName("voices_by_anime");
	assert.strictEqual(voices.type, "json");
	assert.strictEqual(voices.maxSize, 2000000);
	assert.notStrictEqual(voices.required, true);
	assert.strictEqual(fields("anime_series").getByName("anime_id").required, true);

	assert.deepStrictEqual(app.saved, ["anime_series", "anime_characters", "sync_status"]);
	const status = app.findCollectionByNameOrId("sync_status");
	assert.strictEqual(status.type, "base");
	assert.deepStrictEqual(JSON.parse(JSON.stringify(status.indexes)), ["CREATE UNIQUE INDEX idx_sync_status_kind ON sync_status (kind)"]);
	const statusField = (name) => status.fields.getByName(name);
	assert.strictEqual(statusField("kind").type, "text");
	assert.strictEqual(statusField("kind").required, true);
	assert.strictEqual(statusField("last_success_at").type, "date");
	assert.strictEqual(statusField("last_failure_at").type, "date");
	assert.strictEqual(statusField("last_error").type, "text");
	assert.strictEqual(statusField("last_error").max, 2000);
	assert.strictEqual(statusField("consecutive_failures").type, "number");
	assert.strictEqual(statusField("alerting").type, "bool");
	assert.strictEqual(statusField("last_alert_at").type, "date");
	for (const rule of ["listRule", "viewRule", "createRule", "updateRule", "deleteRule"]) {
		assert.strictEqual(status[rule] === undefined || status[rule] === null, true, rule);
	}

	migration.down(app);

	assert.deepStrictEqual(names("anime_series"), ["anime_id"]);
	assert.deepStrictEqual(names("anime_characters"), ["character_id"]);
	assert.throws(() => app.findCollectionByNameOrId("sync_status"));
});
