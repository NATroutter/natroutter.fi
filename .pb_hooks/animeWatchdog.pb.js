// Alerts the owner through Gotify when a kind of anime data has not been refreshed within its threshold.
// Simple kinds (list, favorites, history, manga_relations) are judged by their last sync_status success.
// Per show kinds (details, cast, voices) are judged by the oldest {kind}_fetched_at across all shows.
cronAdd("Anime Watchdog", "*/10 * * * *", () => {
	const { createAlerts, STALE_THRESHOLDS_MS } = require(`${__hooks}/lib/alerts.js`)
	const { readDate } = require(`${__hooks}/lib/records.js`)
	const { loadAllSeries } = require(`${__hooks}/lib/schedule.js`)

	const deps = {
		app: $app,
		http: $http,
		env: (name) => $os.getenv(name),
		log: $app.logger(),
		newRecord: (collectionName) => new Record($app.findCollectionByNameOrId(collectionName)),
		sleep: sleep,
		bodyText: (res) => toString(res.body),
	}

	const now = new Date()
	const alerts = createAlerts(deps, now)

	const SIMPLE_KINDS = ["list", "favorites", "history", "manga_relations"]
	const SHOW_KINDS = ["details", "cast", "voices"]

	const describeAge = (thresholdMs) => {
		const minutes = Math.round(thresholdMs / 60000)
		return minutes % 60 === 0 ? (minutes / 60) + " hours" : minutes + " minutes"
	}

	// Returns the sync_status last success date, or null when there is no record or no success yet
	const readLastSuccess = (kind) => {
		let status
		try {
			status = $app.findFirstRecordByFilter("sync_status", "kind = {:kind}", { kind: kind })
		} catch (err) {
			return null
		}
		return readDate(status, "last_success_at")
	}

	const report = (kind, stale, message) => {
		if (stale) alerts.failure(kind + ".stale", message, { immediate: true })
		else alerts.success(kind + ".stale")
	}

	for (const kind of SIMPLE_KINDS) {
		const threshold = STALE_THRESHOLDS_MS[kind]
		const lastSuccess = readLastSuccess(kind)
		if (lastSuccess === null) continue // no success recorded yet, failure alerts cover it
		const stale = now.getTime() - lastSuccess.getTime() > threshold
		report(kind, stale, kind + " has not synced since " + lastSuccess.toISOString() + " (limit " + describeAge(threshold) + ")")
	}

	const series = loadAllSeries(deps)
	if (series.length === 0) return

	for (const kind of SHOW_KINDS) {
		const threshold = STALE_THRESHOLDS_MS[kind]
		let oldest = null
		let hasEmpty = false
		for (const record of series) {
			const fetchedAt = readDate(record, kind + "_fetched_at")
			if (fetchedAt === null) hasEmpty = true
			else if (oldest === null || fetchedAt.getTime() < oldest.getTime()) oldest = fetchedAt
		}

		let stale = false
		let message = ""
		if (oldest !== null && now.getTime() - oldest.getTime() > threshold) {
			stale = true
			message = "the oldest " + kind + " fetch is from " + oldest.toISOString() + " (limit " + describeAge(threshold) + ")"
		} else if (hasEmpty) {
			const lastSuccess = readLastSuccess(kind)
			if (lastSuccess !== null && now.getTime() - lastSuccess.getTime() > threshold) {
				stale = true
				message = "some shows never had " + kind + " fetched and the last success is from " + lastSuccess.toISOString() + " (limit " + describeAge(threshold) + ")"
			}
		}
		report(kind, stale, message)
	}
})
