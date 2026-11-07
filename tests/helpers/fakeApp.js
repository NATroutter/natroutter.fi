// In-memory stand-in for the PocketBase $app, used by hook tests.

function isPlainValue(value) {
	return value !== null && typeof value === "object";
}

function createRecord(collectionName, fields) {
	const data = {};
	for (const [key, value] of Object.entries(fields || {})) data[key] = value;
	const record = {
		id: data.id,
		collectionName,
		get(field) {
			return data[field];
		},
		set(field, value) {
			// PocketBase stores JSON fields as text, so a copy also keeps hook-realm objects comparable in tests
			data[field] = isPlainValue(value) ? JSON.parse(JSON.stringify(value)) : value;
			if (field === "id") record.id = value;
		},
		getString(field) {
			const value = data[field];
			if (value === null || value === undefined) return "";
			if (typeof value === "object") return JSON.stringify(value);
			return String(value);
		},
		getStringSlice(field) {
			const value = data[field];
			return Array.isArray(value) ? value : [];
		},
	};
	return record;
}

function parseFilter(filter, params) {
	if (!filter) return [];
	return filter.split(" && ").map((part) => {
		const match = /^\s*(\w+)\s*=\s*\{:(\w+)\}\s*$/.exec(part);
		if (!match) throw new Error("fakeApp supports only 'field = {:param}' filters, got: " + part);
		const [, field, param] = match;
		if (!params || !(param in params)) throw new Error("missing filter param: " + param);
		return { field, value: params[param] };
	});
}

function compareValues(a, b) {
	if (a === b) return 0;
	if (a === undefined || a === null) return -1;
	if (b === undefined || b === null) return 1;
	return a < b ? -1 : 1;
}

function createFakeApp({ collections } = {}) {
	const store = new Map();
	let nextId = 1;
	const logs = [];

	for (const [name, rows] of Object.entries(collections || {})) {
		store.set(
			name,
			rows.map((row) => createRecord(name, row)),
		);
	}

	const list = (name) => {
		if (!store.has(name)) store.set(name, []);
		return store.get(name);
	};

	const matching = (collection, filter, params) => {
		const conditions = parseFilter(filter, params);
		return list(collection).filter((record) =>
			conditions.every((c) => String(record.get(c.field)) === String(c.value)),
		);
	};

	return {
		logs,
		findCollectionByNameOrId(name) {
			return { name };
		},
		findRecordsByFilter(collection, filter, sort, limit, offset, params) {
			let rows = matching(collection, filter, params);
			if (sort) {
				const desc = sort.startsWith("-");
				const field = desc ? sort.slice(1) : sort;
				rows = rows.slice().sort((a, b) => {
					const result = compareValues(a.get(field), b.get(field));
					return desc ? -result : result;
				});
			}
			const start = offset > 0 ? offset : 0;
			return limit > 0 ? rows.slice(start, start + limit) : rows.slice(start);
		},
		findFirstRecordByFilter(collection, filter, params) {
			const rows = matching(collection, filter, params);
			if (rows.length === 0) throw new Error("sql: no rows in result set");
			return rows[0];
		},
		save(record) {
			if (!record.id) record.set("id", "rec_" + nextId++);
			const rows = list(record.collectionName);
			if (!rows.includes(record)) rows.push(record);
		},
		logger() {
			// Extra fields are key and value pairs like in slog. An odd count would become !BADKEY in PocketBase.
			const push =
				(level) =>
				(message, ...pairs) => {
					if (pairs.length % 2 !== 0) {
						throw new Error("logger got an odd number of field arguments after: " + message);
					}
					const fields = {};
					for (let i = 0; i < pairs.length; i += 2) {
						const value = pairs[i + 1];
						// A JSON copy keeps hook-realm objects comparable and drops anything PocketBase could not log
						fields[pairs[i]] = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
					}
					logs.push([level, message, fields]);
				};
			return { debug: push("debug"), info: push("info"), warn: push("warn"), error: push("error") };
		},
		records(collection) {
			return list(collection);
		},
	};
}

module.exports = { createFakeApp, createRecord };
