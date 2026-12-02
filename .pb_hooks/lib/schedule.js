// Scheduling and per-show sync state for the anime sync hooks.
// Pure helpers: no PocketBase globals and no clock. Callers pass deps and now.

const { readJson, readDate } = require("./records.js");

const HOT_MAX_AGE_MS = 6 * 3600000;
const COLD_MAX_AGE_MS = 24 * 3600000;
const RETRY_BASE_MS = 15 * 60000;
const RETRY_MAX_MS = 24 * 3600000;
const PAGE_SIZE = 1000;

function isHot(record) {
	const listStatus = readJson(record, "list_status", {}) || {};
	const data = readJson(record, "data", {}) || {};
	return listStatus.status === "watching" || data.status === "currently_airing";
}

function nextRetryAt(failures, now) {
	const steps = failures > 1 ? failures - 1 : 0;
	const delay = Math.min(RETRY_BASE_MS * Math.pow(2, steps), RETRY_MAX_MS);
	return new Date(now.getTime() + delay);
}

function readSyncState(record) {
	const state = readJson(record, "sync_state", {});
	return state && typeof state === "object" ? state : {};
}

function getKindState(record, kind) {
	const entry = readSyncState(record)[kind] || {};
	return {
		failures: Number(entry.failures) || 0,
		retry_after: entry.retry_after || "",
		last_error: entry.last_error || "",
	};
}

function writeKindState(record, kind, entry) {
	const state = readSyncState(record);
	state[kind] = entry;
	record.set("sync_state", state);
}

function markKindFailed(record, kind, message, now) {
	const failures = getKindState(record, kind).failures + 1;
	writeKindState(record, kind, {
		failures,
		retry_after: nextRetryAt(failures, now).toISOString(),
		last_error: message,
	});
}

function markKindOk(record, kind) {
	writeKindState(record, kind, { failures: 0, retry_after: "", last_error: "" });
}

function loadAllSeries(deps) {
	const all = [];
	let offset = 0;
	while (true) {
		const page = deps.app.findRecordsByFilter("anime_series", "", "", PAGE_SIZE, offset);
		for (let i = 0; i < page.length; i++) all.push(page[i]);
		if (page.length < PAGE_SIZE) break;
		offset += PAGE_SIZE;
	}
	return all;
}

function inBackoff(record, kind, now) {
	// retry_after lives inside the sync_state JSON, so wrap it for readDate
	const text = getKindState(record, kind).retry_after;
	const retryAfter = readDate({ getString: () => text }, "retry_after");
	return retryAfter !== null && retryAfter.getTime() > now.getTime();
}

function pickDue(records, kind, timestampField, now, limit) {
	const candidates = [];
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (inBackoff(record, kind, now)) continue;
		const fetchedAt = readDate(record, timestampField);
		if (fetchedAt === null) {
			candidates.push({ record, time: -Infinity, index: i });
			continue;
		}
		const maxAge = isHot(record) ? HOT_MAX_AGE_MS : COLD_MAX_AGE_MS;
		if (now.getTime() - fetchedAt.getTime() > maxAge) {
			candidates.push({ record, time: fetchedAt.getTime(), index: i });
		}
	}
	candidates.sort((a, b) => (a.time === b.time ? a.index - b.index : a.time < b.time ? -1 : 1));
	return candidates.slice(0, limit).map((c) => c.record);
}

// The earliest time any of the records becomes due again for the kind, or null when none will.
// Meant for a run with nothing due: a record counts from the later of its stale time and the end of its backoff.
function nextDueAt(records, kind, timestampField) {
	let earliest = null;
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		const fetchedAt = readDate(record, timestampField);
		const retryAfter = readDate({ getString: () => getKindState(record, kind).retry_after }, "retry_after");
		// A never fetched record is due as soon as its backoff ends, and without a backoff it is due already
		if (fetchedAt === null && retryAfter === null) continue;
		let dueAt = fetchedAt === null ? 0 : fetchedAt.getTime() + (isHot(record) ? HOT_MAX_AGE_MS : COLD_MAX_AGE_MS);
		if (retryAfter !== null && retryAfter.getTime() > dueAt) dueAt = retryAfter.getTime();
		if (earliest === null || dueAt < earliest) earliest = dueAt;
	}
	return earliest === null ? null : new Date(earliest);
}

module.exports = {
	HOT_MAX_AGE_MS,
	COLD_MAX_AGE_MS,
	RETRY_BASE_MS,
	RETRY_MAX_MS,
	isHot,
	nextRetryAt,
	getKindState,
	markKindFailed,
	markKindOk,
	loadAllSeries,
	pickDue,
	nextDueAt,
};
