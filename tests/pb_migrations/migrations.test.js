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
