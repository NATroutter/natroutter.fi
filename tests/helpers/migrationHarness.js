// Runs a PocketBase JS migration file in a vm context against an in-memory schema.
const fs = require("node:fs");
const vm = require("node:vm");

function loadMigration(file) {
	let up = null;
	let down = null;
	const fieldType = (type) =>
		function Field(options) {
			return { type, ...options };
		};
	const context = {
		migrate(upFn, downFn) {
			up = upFn;
			down = downFn;
		},
		Collection: fieldType("collection"),
		JSONField: fieldType("json"),
		DateField: fieldType("date"),
		TextField: fieldType("text"),
		NumberField: fieldType("number"),
		BoolField: fieldType("bool"),
	};
	vm.createContext(context);
	vm.runInContext(fs.readFileSync(file, "utf8"), context, { filename: file });
	if (!up || !down) throw new Error("migration did not call migrate(up, down): " + file);
	return { up, down };
}

// collections: { collectionName: [field objects] }
function createSchemaApp(collections) {
	const store = new Map();
	for (const [name, fields] of Object.entries(collections || {})) {
		store.set(name, { name, fieldList: fields.map((field) => ({ ...field })), indexes: [] });
	}
	const saved = [];

	const wrap = (entry) => ({
		...entry,
		name: entry.name,
		indexes: entry.indexes,
		fields: {
			getByName(fieldName) {
				return entry.fieldList.find((field) => field.name === fieldName) || null;
			},
			add(field) {
				entry.fieldList.push(field);
			},
			removeByName(fieldName) {
				entry.fieldList = entry.fieldList.filter((field) => field.name !== fieldName);
			},
			get list() {
				return entry.fieldList;
			},
		},
		_entry: entry,
	});

	return {
		saved,
		findCollectionByNameOrId(name) {
			if (!store.has(name)) throw new Error("sql: no rows in result set");
			return wrap(store.get(name));
		},
		save(collection) {
			saved.push(collection.name);
			if (collection._entry) {
				store.set(collection.name, collection._entry);
				return;
			}
			// A collection built with `new Collection({...})` in the migration.
			const { fields, indexes, ...rest } = collection;
			store.set(collection.name, {
				...rest,
				fieldList: (fields || []).map((field) => ({ ...field })),
				indexes: indexes || [],
			});
		},
		delete(collection) {
			store.delete(collection.name);
		},
	};
}

module.exports = { loadMigration, createSchemaApp };
