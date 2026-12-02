// Safe readers for PocketBase record fields. Importers: lib/schedule.js and the anime sync hooks.
// record.get() on a JSON field can return a byte array in production, so JSON goes through getString.

function readJson(record, field, fallback) {
	const text = record.getString(field);
	if (!text || text === "null") return fallback;
	try {
		return JSON.parse(text);
	} catch (e) {
		return fallback;
	}
}

// PocketBase writes dates as "2026-11-07 12:00:00.000Z" (space instead of T)
function readDate(record, field) {
	const text = record.getString(field);
	if (!text) return null;
	const date = new Date(text.replace(" ", "T"));
	return isNaN(date.getTime()) ? null : date;
}

module.exports = { readJson, readDate };
