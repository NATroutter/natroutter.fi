// Drops the Jikan era fields from anime_series. No hook writes them anymore.
// The down migration re-adds them as optional with fields.add, because field
// instances inside a Collection constructor are silently dropped by PocketBase.
migrate(
	(app) => {
		const collection = app.findCollectionByNameOrId("anime_series");
		for (const name of ["jikan_data", "jikan_data_fetched_at", "fetched_at"]) {
			collection.fields.removeByName(name);
		}
		app.save(collection);
	},
	(app) => {
		const collection = app.findCollectionByNameOrId("anime_series");
		collection.fields.add(new JSONField({ name: "jikan_data" }));
		collection.fields.add(new DateField({ name: "jikan_data_fetched_at" }));
		collection.fields.add(new DateField({ name: "fetched_at" }));
		app.save(collection);
	},
);
