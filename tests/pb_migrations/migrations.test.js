const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const vm = require("node:vm");
const { loadMigration, createSchemaApp, createMigrationContext } = require("../helpers/migrationHarness");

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
	// The constructor cannot carry fields or indexes, 1794009750 adds them
	assert.deepStrictEqual(status.fields.list, []);
	assert.deepStrictEqual(JSON.parse(JSON.stringify(status.indexes)), []);
	for (const rule of ["listRule", "viewRule", "createRule", "updateRule", "deleteRule"]) {
		assert.strictEqual(status[rule] === undefined || status[rule] === null, true, rule);
	}

	migration.down(app);

	assert.deepStrictEqual(names("anime_series"), ["anime_id"]);
	assert.deepStrictEqual(names("anime_characters"), ["character_id"]);
	assert.throws(() => app.findCollectionByNameOrId("sync_status"));
});

const STATUS_INDEX = "CREATE UNIQUE INDEX idx_sync_status_kind ON sync_status (kind)";

test("1794009750 adds the sync_status fields and index", () => {
	const migration = loadMigration(path.join(MIGRATIONS, "1794009750_sync_status_fields.js"));
	// What production has now: sync_status with only an id, plus two empty rows
	const app = createSchemaApp({ sync_status: [] }, { sync_status: [{ id: "a" }, { id: "b" }] });
	const status = () => app.findCollectionByNameOrId("sync_status");

	migration.up(app);

	const field = (name) => status().fields.getByName(name);
	assert.strictEqual(field("kind").type, "text");
	assert.strictEqual(field("kind").required, true);
	assert.strictEqual(field("last_success_at").type, "date");
	assert.strictEqual(field("last_failure_at").type, "date");
	assert.strictEqual(field("last_error").type, "text");
	assert.strictEqual(field("last_error").max, 2000);
	assert.strictEqual(field("consecutive_failures").type, "number");
	assert.strictEqual(field("alerting").type, "bool");
	assert.strictEqual(field("last_alert_at").type, "date");
	assert.strictEqual(status().fields.list.length, 7);
	assert.deepStrictEqual(JSON.parse(JSON.stringify(status().indexes)), [STATUS_INDEX]);
	assert.strictEqual(app.records("sync_status").length, 0);

	migration.down(app);

	assert.deepStrictEqual(status().fields.list, []);
	assert.deepStrictEqual(JSON.parse(JSON.stringify(status().indexes)), []);
});

test("1794009750 skips fields that already exist", () => {
	const migration = loadMigration(path.join(MIGRATIONS, "1794009750_sync_status_fields.js"));
	const app = createSchemaApp({ sync_status: [{ name: "kind", type: "text", required: true }] });

	migration.up(app);

	const names = app.findCollectionByNameOrId("sync_status").fields.list.map((field) => field.name);
	assert.strictEqual(names.filter((name) => name === "kind").length, 1);
	assert.strictEqual(names.length, 7);
});

test("1794009700 then 1794009750 leave sync_status complete on a fresh database", () => {
	const app = createSchemaApp({
		anime_series: [{ name: "anime_id", type: "number", required: true }],
		anime_characters: [{ name: "character_id", type: "number", required: true }],
	});
	loadMigration(path.join(MIGRATIONS, "1794009700_anime_sync_fields.js")).up(app);
	loadMigration(path.join(MIGRATIONS, "1794009750_sync_status_fields.js")).up(app);

	const status = app.findCollectionByNameOrId("sync_status");
	assert.deepStrictEqual(
		status.fields.list.map((field) => field.name),
		["kind", "last_success_at", "last_failure_at", "last_error", "consecutive_failures", "alerting", "last_alert_at"],
	);
	assert.deepStrictEqual(JSON.parse(JSON.stringify(status.indexes)), [STATUS_INDEX]);
});

test("1794009800 drops the Jikan era fields", () => {
	const migration = loadMigration(path.join(MIGRATIONS, "1794009800_drop_jikan_fields.js"));
	const app = createSchemaApp({
		anime_series: [
			{ name: "anime_id", type: "number", required: true },
			{ name: "jikan_data", type: "json" },
			{ name: "jikan_data_fetched_at", type: "date" },
			{ name: "fetched_at", type: "date" },
		],
	});
	const fields = () => app.findCollectionByNameOrId("anime_series").fields;
	const names = () => fields().list.map((field) => field.name);

	migration.up(app);
	assert.deepStrictEqual(names(), ["anime_id"]);
	assert.deepStrictEqual(app.saved, ["anime_series"]);

	migration.down(app);
	assert.deepStrictEqual(names(), ["anime_id", "jikan_data", "jikan_data_fetched_at", "fetched_at"]);
	assert.strictEqual(fields().getByName("jikan_data").type, "json");
	assert.strictEqual(fields().getByName("jikan_data_fetched_at").type, "date");
	assert.strictEqual(fields().getByName("fetched_at").type, "date");
	for (const name of ["jikan_data", "jikan_data_fetched_at", "fetched_at"]) {
		assert.notStrictEqual(fields().getByName(name).required, true, name);
	}
});

test("collection constructor rejects field instances", () => {
	const context = createMigrationContext();
	assert.throws(
		() => vm.runInContext('new Collection({ name: "x", fields: [new TextField({ name: "a" })] })', context),
		/field instances.*dropped.*fields\.add/is,
	);
	assert.doesNotThrow(() => vm.runInContext('new Collection({ type: "base", name: "x" })', context));
});
