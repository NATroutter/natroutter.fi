// Fields the MyAnimeList sync writes, plus the sync_status collection that
// tracks per-kind sync health for the Gotify alerts.
const SERIES_FIELDS = ["details", "details_fetched_at", "cast_fetched_at", "voices_fetched_at", "sync_state"];
const CHARACTER_FIELDS = ["voices_by_anime"];

migrate(
	(app) => {
		const series = app.findCollectionByNameOrId("anime_series");
		series.fields.add(new JSONField({ name: "details", maxSize: 2000000 }));
		series.fields.add(new DateField({ name: "details_fetched_at" }));
		series.fields.add(new DateField({ name: "cast_fetched_at" }));
		series.fields.add(new DateField({ name: "voices_fetched_at" }));
		series.fields.add(new JSONField({ name: "sync_state", maxSize: 200000 }));
		app.save(series);

		const characters = app.findCollectionByNameOrId("anime_characters");
		characters.fields.add(new JSONField({ name: "voices_by_anime", maxSize: 2000000 }));
		app.save(characters);

		app.save(
			new Collection({
				type: "base",
				name: "sync_status",
				fields: [
					new TextField({ name: "kind", required: true }),
					new DateField({ name: "last_success_at" }),
					new DateField({ name: "last_failure_at" }),
					new TextField({ name: "last_error", max: 2000 }),
					new NumberField({ name: "consecutive_failures" }),
					new BoolField({ name: "alerting" }),
					new DateField({ name: "last_alert_at" }),
				],
				indexes: ["CREATE UNIQUE INDEX idx_sync_status_kind ON sync_status (kind)"],
			}),
		);
	},
	(app) => {
		app.delete(app.findCollectionByNameOrId("sync_status"));

		const characters = app.findCollectionByNameOrId("anime_characters");
		for (const name of CHARACTER_FIELDS) characters.fields.removeByName(name);
		app.save(characters);

		const series = app.findCollectionByNameOrId("anime_series");
		for (const name of SERIES_FIELDS) series.fields.removeByName(name);
		app.save(series);
	},
);
