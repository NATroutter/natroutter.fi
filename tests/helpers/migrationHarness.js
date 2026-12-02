// Runs a PocketBase JS migration file in a vm context against an in-memory schema.
const fs = require("node:fs");
const vm = require("node:vm");

const INSTANCE_ERROR =
	"Field instances inside the Collection constructor are silently dropped by PocketBase. " +
	"Create the collection without fields and use collection.fields.add(new XField({...})) instead.";

// The context a migration file runs in. `migrate` registration is handled by loadMigration.
function createMigrationContext(hooks) {
	const fieldType = (type) =>
		function Field(options) {
			const field = { type, ...options };
			// Marks a real field instance, the way the JSVM tells instances from plain objects
			Object.defineProperty(field, "__instance", { value: true, enumerable: false });
			return field;
		};
	const context = {
		migrate(upFn, downFn) {
			if (hooks) hooks(upFn, downFn);
		},
		Collection: function Collection(options) {
			for (const field of (options && options.fields) || []) {
				if (!field || typeof field !== "object" || field.__instance || !("type" in field)) {
					throw new Error(INSTANCE_ERROR);
				}
			}
			return { type: "base", ...options };
		},
		JSONField: fieldType("json"),
		DateField: fieldType("date"),
		TextField: fieldType("text"),
		NumberField: fieldType("number"),
		BoolField: fieldType("bool"),
	};
	return vm.createContext(context);
}

function loadMigration(file) {
	let up = null;
	let down = null;
	const context = createMigrationContext((upFn, downFn) => {
		up = upFn;
		down = downFn;
	});
	vm.runInContext(fs.readFileSync(file, "utf8"), context, { filename: file });
	if (!up || !down) throw new Error("migration did not call migrate(up, down): " + file);
	return { up, down };
}

// collections: { collectionName: [field objects] }
// records: { collectionName: [row objects] }, rows that truncateCollection removes
function createSchemaApp(collections, records) {
	const store = new Map();
	for (const [name, fields] of Object.entries(collections || {})) {
		store.set(name, { name, fieldList: fields.map((field) => ({ ...field })), indexes: [] });
	}
	const rows = new Map();
	for (const [name, list] of Object.entries(records || {}))
		rows.set(
			name,
			list.map((row) => ({ ...row })),
		);
	const saved = [];

	const wrap = (entry) => ({
		...entry,
		name: entry.name,
		get indexes() {
			return entry.indexes;
		},
		set indexes(value) {
			entry.indexes = value;
		},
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
		// Mirrors PocketBase's app.truncateCollection(collection): removes every record
		truncateCollection(collection) {
			rows.set(collection.name, []);
		},
		records(name) {
			return rows.get(name) || [];
		},
	};
}

module.exports = { loadMigration, createSchemaApp, createMigrationContext };
