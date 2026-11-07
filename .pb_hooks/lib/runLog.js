// Helpers for the detailed run logs of the anime sync hooks. Importers: every anime hook and lib/alerts.js.
// Pure helpers: no PocketBase globals and no clock. Hooks pass the logger and the elapsed time.
// PocketBase logs extra fields as key and value pairs after the message, they show up under the log's data.

const { readDate } = require("./records.js")

const MAX_ITEMS = 50

// Wraps an http client so the run can report how many requests it made.
function countingHttp(http) {
	const stats = { requests: 0 }
	return {
		stats: stats,
		http: {
			send: (request) => {
				stats.requests++
				return http.send(request)
			},
		},
	}
}

// Writes one log line. fields is a plain object, arrays longer than MAX_ITEMS are cut and counted in `truncated`.
// The pairs are built by hand because a Go logger takes them as plain arguments.
function logLine(log, level, message, fields) {
	const args = [message]
	const names = Object.keys(fields || {})
	let truncated = 0
	for (let i = 0; i < names.length; i++) {
		let value = fields[names[i]]
		if (Array.isArray(value) && value.length > MAX_ITEMS) {
			truncated += value.length - MAX_ITEMS
			value = value.slice(0, MAX_ITEMS)
		}
		args.push(names[i], value)
	}
	if (truncated > 0) args.push("truncated", truncated)
	log[level].apply(log, args)
}

// The common summary fields every run summary carries, followed by the hook's own fields and the shows.
// Hooks without per show results (favorites, history) pass null for shows.
function summaryFields(stats, durationMs, updated, failed, extra, shows) {
	const fields = {
		durationMs: durationMs,
		requests: stats.requests,
		updated: updated,
		failed: failed,
	}
	const more = extra || {}
	for (const name of Object.keys(more)) fields[name] = more[name]
	if (shows) fields.shows = shows
	return fields
}

// Shows whose timestamp field is still empty, counted from the series list the hook already loaded.
function countMissing(records, field) {
	let missing = 0
	for (let i = 0; i < records.length; i++) {
		if (readDate(records[i], field) === null) missing++
	}
	return missing
}

module.exports = { MAX_ITEMS, countingHttp, logLine, summaryFields, countMissing }
