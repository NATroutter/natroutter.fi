// Helpers for the detailed run logs of the anime sync hooks. Importers: every anime hook and lib/alerts.js.
// Pure helpers: no PocketBase globals and no clock. Hooks pass the logger and the elapsed time.
// PocketBase logs extra fields as key and value pairs after the message, they show up under the log's data.
// A log call must never change what a run does, so nothing here throws at the caller.

const { readDate } = require("./records.js")

const MAX_ITEMS = 50

// Wraps an http client so the run can report how many requests it made.
// requests counts every HTTP call in the run, Gotify alerts included, and a call that threw counts too.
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

// A JSON copy, so only strings, numbers, booleans, null, arrays and plain objects reach the Go logger.
// undefined and functions become null. Throws on a value JSON cannot copy, for example a circular one.
function plain(value) {
	const text = JSON.stringify(value)
	return text === undefined ? null : JSON.parse(text)
}

// The logger arguments: the message, then name and value pairs. Arrays longer than MAX_ITEMS are cut and
// each one gets a truncated_<name> field with the number of items left out.
function logArgs(message, fields) {
	const args = [message]
	const counts = []
	const names = Object.keys(fields || {})
	for (let i = 0; i < names.length; i++) {
		let value = fields[names[i]]
		if (Array.isArray(value) && value.length > MAX_ITEMS) {
			counts.push("truncated_" + names[i], value.length - MAX_ITEMS)
			value = value.slice(0, MAX_ITEMS)
		}
		args.push(names[i], plain(value))
	}
	for (let i = 0; i < counts.length; i++) args.push(counts[i])
	return args
}

// Writes one log line. fields is a plain object. The pairs are built by hand because a Go logger takes them
// as plain arguments. When the line cannot be built or written it is tried once more with the message only,
// and when that fails too the line is dropped without an error.
function logLine(log, level, message, fields) {
	try {
		const args = logArgs(message, fields)
		log[level](...args)
	} catch (err) {
		try {
			log[level](message)
		} catch (again) {
			// Nothing left to try, the run goes on without this line
		}
	}
}

// The fields that build() returns, or fallback when building them throws. Hooks build log fields with it,
// so a broken helper only costs the fields and never a save, a sync_state change or an alert.
function safeFields(build, fallback) {
	try {
		return build()
	} catch (err) {
		return fallback
	}
}

// The error line fields of a run that fails before its summary: the duration and the request count so far,
// followed by the error fields
function failureFields(stats, durationMs, fields) {
	const result = { durationMs: durationMs, requests: stats.requests }
	const more = fields || {}
	for (const name of Object.keys(more)) result[name] = more[name]
	return result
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

// The health field of a kind: its sync_status as alerts.status reports it, or null when it cannot be read.
// Read it after the run's success, failure or runResult call so it shows the state that call left behind.
function healthOf(alerts, kind) {
	return safeFields(() => alerts.status(kind), null)
}

// The totals field of the show kinds, counted from the series list the hook already loaded.
// updatedIds holds the record ids this run saved for kind, they count as done although the loaded copies are old.
// dubbedById holds the dub flag the voices run saved for those ids.
function seriesTotals(records, kind, updatedIds, dubbedById) {
	const totals = { series: records.length, with_details: 0, with_cast: 0, with_voices: 0, dubbed: 0 }
	const kinds = ["details", "cast", "voices"]
	for (let i = 0; i < records.length; i++) {
		const record = records[i]
		const doneNow = !!(updatedIds && updatedIds[record.id])
		for (let k = 0; k < kinds.length; k++) {
			if ((kinds[k] === kind && doneNow) || readDate(record, kinds[k] + "_fetched_at") !== null) totals["with_" + kinds[k]]++
		}
		let dubbed = record.get("dubbed") === true
		if (kind === "voices" && doneNow && dubbedById && dubbedById[record.id] !== undefined) dubbed = dubbedById[record.id] === true
		if (dubbed) totals.dubbed++
	}
	return totals
}

module.exports = {
	MAX_ITEMS,
	countingHttp,
	logLine,
	safeFields,
	failureFields,
	summaryFields,
	countMissing,
	healthOf,
	seriesTotals,
}
