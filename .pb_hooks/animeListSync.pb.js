// Syncs the MAL anime list into anime_series: title, data, list_status and list_status_synced_at per show.
// Details, cast and voices are filled by other hooks. New records only get dubbed: false on top.
// A run that fetched the list writes one summary log line, the changed and new shows are in its fields.
cronAdd("Sync Anime List", "* * * * *", () => {
	const { MAL_API_BASE, MAL_USERNAME, REQUEST_GAP_MS } = require(`${__hooks}/lib/config.js`)
	const { MAX_PAGES } = require(`${__hooks}/lib/malApi.js`)
	const { requestJson } = require(`${__hooks}/lib/request.js`)
	const { createAlerts } = require(`${__hooks}/lib/alerts.js`)
	const { readDate, readJson } = require(`${__hooks}/lib/records.js`)
	const { countingHttp, logLine, safeFields, failureFields, summaryFields, healthOf } = require(`${__hooks}/lib/runLog.js`)

	const startedAt = Date.now()
	const counted = countingHttp($http)
	const deps = {
		app: $app,
		http: counted.http,
		env: (name) => $os.getenv(name),
		log: $app.logger(),
		newRecord: (collectionName) => new Record($app.findCollectionByNameOrId(collectionName)),
		sleep: sleep,
		bodyText: (res) => toString(res.body),
	}

	const LIST_STATUS_SYNC_INTERVAL_MINUTES = 5
	const LIST_REQUEST_TIMEOUT_SECONDS = 120 // a 1000 entry page is the largest payload of the sync
	const FIELDS =
		"list_status,rank,rating,status,nsfw,average_episode_duration,popularity,num_episodes,num_scoring_users,media_type,start_date,end_date,mean,source,main_picture,genres,alternative_titles,synopsis,studios"

	const now = new Date()
	const alerts = createAlerts(deps, now)

	// The error line of a run that stops before its summary still carries the duration and the request count.
	// Call it after the alert call, so the health field shows the state this failure left behind.
	const errorFields = (fields) => {
		const withHealth = {}
		for (const name of Object.keys(fields)) withHealth[name] = fields[name]
		withHealth.health = healthOf(alerts, "list")
		return failureFields(counted.stats, Date.now() - startedAt, withHealth)
	}

	// Runs at most every LIST_STATUS_SYNC_INTERVAL_MINUTES, judged by the newest list_status_synced_at
	const newest = $app.findRecordsByFilter("anime_series", "", "-list_status_synced_at", 1, 0)
	if (newest.length > 0) {
		const lastSyncedAt = readDate(newest[0], "list_status_synced_at")
		if (lastSyncedAt !== null && now.getTime() - lastSyncedAt.getTime() < LIST_STATUS_SYNC_INTERVAL_MINUTES * 60000) {
			// Inside the skip window: a debug heartbeat shows the sync is alive
			logLine(
				deps.log,
				"debug",
				`[AnimeListSync] skipped, last sync ${Math.floor((now.getTime() - lastSyncedAt.getTime()) / 60000)} minutes ago`,
				{
					last_synced_at: lastSyncedAt.toISOString(),
					next_sync_after: new Date(lastSyncedAt.getTime() + LIST_STATUS_SYNC_INTERVAL_MINUTES * 60000).toISOString(),
					health: healthOf(alerts, "list"),
				},
			)
			return
		}
	}

	const clientId = $os.getenv("MAL_CLIENT_ID")
	if (!clientId) {
		alerts.failure("list", "MAL_CLIENT_ID is not set")
		logLine(
			deps.log,
			"error",
			"[AnimeListSync] MAL list sync skipped because MAL_CLIENT_ID is not set",
			errorFields({ error: "MAL_CLIENT_ID is not set" }),
		)
		return
	}

	// Logs and reports a failed list fetch, the run then writes nothing
	const failList = (message, status) => {
		alerts.failure("list", message)
		logLine(deps.log, "error", "[AnimeListSync] " + message, errorFields({ status: status, error: message }))
	}

	// Collect every page first so a failure on any page writes nothing.
	// paging.next is followed only to the MAL API and for at most MAX_PAGES pages.
	const entries = []
	let nextUrl = `${MAL_API_BASE}/users/${MAL_USERNAME}/animelist?fields=${FIELDS}&limit=1000&sort=list_updated_at&nsfw=1`
	let pages = 0
	while (nextUrl) {
		if (pages >= MAX_PAGES) {
			failList("MAL list paging went past " + MAX_PAGES + " pages", 200)
			return
		}
		if (nextUrl.indexOf(MAL_API_BASE + "/") !== 0) {
			failList("MAL list paging.next is not a MAL API URL", 200)
			return
		}
		if (pages > 0) deps.sleep(REQUEST_GAP_MS)
		pages++
		const res = requestJson(deps, nextUrl, { headers: { "X-MAL-CLIENT-ID": clientId }, timeout: LIST_REQUEST_TIMEOUT_SECONDS })
		if (!res.ok) {
			failList(res.status === 0 ? "MAL list request failed: " + res.error : "MAL list status " + res.status, res.status)
			return
		}
		if (!res.json || !Array.isArray(res.json.data)) {
			alerts.failure("list", "MAL list response was malformed")
			logLine(
				deps.log,
				"error",
				"[AnimeListSync] MAL anime list response was malformed",
				errorFields({ status: res.status, error: "MAL list response was malformed" }),
			)
			return
		}
		for (const item of res.json.data) entries.push(item)
		nextUrl = res.json.paging && res.json.paging.next ? String(res.json.paging.next) : ""
	}

	if (entries.length === 0) {
		alerts.failure("list", "MAL list was empty")
		logLine(deps.log, "error", "[AnimeListSync] MAL anime list was empty", errorFields({ status: 200, error: "MAL list was empty" }))
		return
	}

	// Old and new value of every list field that differs, a field that was missing counts as null
	const diffFields = (before, after) => {
		const changes = {}
		const names = Object.keys(before)
		for (const name of Object.keys(after)) {
			if (names.indexOf(name) === -1) names.push(name)
		}
		for (const name of names) {
			const oldValue = before[name] === undefined ? null : before[name]
			const newValue = after[name] === undefined ? null : after[name]
			if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) changes[name] = [oldValue, newValue]
		}
		return changes
	}

	// One cheap count per side of the saves for the totals field. countRecords is a PocketBase JSVM app method
	// ($app.countRecords(collection, ...expressions)). A failing count only costs that number.
	const countSeries = () => safeFields(() => Number($app.countRecords("anime_series")), null)
	const seriesBefore = countSeries()

	const syncedAt = now.toISOString()
	const shows = []
	let saveFailures = 0
	let changed = 0
	let added = 0
	for (const entry of entries) {
		if (!entry.node || !entry.node.id) continue

		const animeId = entry.node.id
		let record
		let isNew = false
		try {
			record = $app.findFirstRecordByFilter("anime_series", "anime_id = {:id}", { id: animeId })
		} catch (err) {
			record = deps.newRecord("anime_series")
			isNew = true
		}

		const title = entry.node.title || ""
		const listStatus = entry.list_status || {}
		// Built before the save because the save overwrites the old values. A throw only costs the log fields.
		const changes = safeFields(() => {
			const found = diffFields(isNew ? {} : readJson(record, "list_status", {}) || {}, listStatus)
			if (!isNew && record.getString("title") !== title) found.title = [record.getString("title"), title]
			return found
		}, {})

		record.set("anime_id", animeId)
		record.set("title", title)
		record.set("data", entry.node)
		record.set("list_status", listStatus)
		record.set("list_status_synced_at", syncedAt)
		if (isNew) record.set("dubbed", false)

		try {
			$app.save(record)
		} catch (err) {
			saveFailures++
			logLine(deps.log, "error", `[AnimeListSync] Failed to save anime ${animeId}: ${err}`, {
				anime_id: animeId,
				title: title,
				status: 0,
				error: String(err),
			})
			shows.push({ anime_id: animeId, title: title, result: "failed", error: String(err), status: 0 })
			continue
		}

		if (isNew) {
			added++
			shows.push({ anime_id: animeId, title: title, result: "updated", added: true, changes: changes })
		} else if (Object.keys(changes).length > 0) {
			changed++
			shows.push({ anime_id: animeId, title: title, result: "updated", changes: changes })
		}
	}

	if (saveFailures > 0) alerts.failure("list", saveFailures + " shows could not be saved")
	else alerts.success("list")

	logLine(
		deps.log,
		"info",
		`[AnimeListSync] ${entries.length} list entries, ${changed} changed, ${added} new`,
		summaryFields(
			counted.stats,
			Date.now() - startedAt,
			changed + added,
			saveFailures,
			{
				total: entries.length,
				changed: changed,
				added: added,
				totals: { list_entries: entries.length, series_before: seriesBefore, series_after: countSeries() },
				health: healthOf(alerts, "list"),
			},
			shows,
		),
	)
})
