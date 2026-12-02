// The Jikan-based sync no longer fills these fields when a show is first saved,
// so they must be optional or every new anime_series record fails validation.
const setRequired = (app, required) => {
	const collection = app.findCollectionByNameOrId("anime_series");
	collection.fields.getByName("character_meta").required = required;
	collection.fields.getByName("fetched_at").required = required;
	app.save(collection);
};

migrate(
	(app) => setRequired(app, false),
	(app) => setRequired(app, true),
);
