// Fixes the sync_status collection created by 1794009700. That migration passed
// field instances and indexes inside the Collection constructor, and PocketBase
// silently dropped them, so the collection came out with only an id column.
// This migration adds the fields the normal way with fields.add and sets the index.
// The rows saved before the fix hold no data, so they are deleted first because
// empty duplicates would break the unique index on kind.
const STATUS_FIELDS = [
	"kind",
	"last_success_at",
	"last_failure_at",
	"last_error",
	"consecutive_failures",
	"alerting",
	"last_alert_at",
];

migrate(
	(app) => {
		const collection = app.findCollectionByNameOrId("sync_status");
		app.truncateCollection(collection);

		const additions = [
			["kind", () => new TextField({ name: "kind", required: true })],
			["last_success_at", () => new DateField({ name: "last_success_at" })],
			["last_failure_at", () => new DateField({ name: "last_failure_at" })],
			["last_error", () => new TextField({ name: "last_error", max: 2000 })],
			["consecutive_failures", () => new NumberField({ name: "consecutive_failures" })],
			["alerting", () => new BoolField({ name: "alerting" })],
			["last_alert_at", () => new DateField({ name: "last_alert_at" })],
		];
		for (const [name, create] of additions) {
			if (!collection.fields.getByName(name)) collection.fields.add(create());
		}
		collection.indexes = ["CREATE UNIQUE INDEX idx_sync_status_kind ON sync_status (kind)"];
		app.save(collection);
	},
	(app) => {
		const collection = app.findCollectionByNameOrId("sync_status");
		collection.indexes = [];
		for (const name of STATUS_FIELDS) collection.fields.removeByName(name);
		app.save(collection);
	},
);
