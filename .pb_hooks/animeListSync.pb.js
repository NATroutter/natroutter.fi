// Syncs the MAL anime list into anime_series: title, data, list_status and list_status_synced_at per show.
// Details, cast and voices are filled by other hooks. New records only get dubbed: false on top.
cronAdd("Sync Anime List", "* * * * *", () => {
	const { MAL_API_BASE, MAL_USERNAME } = require(`${__hooks}/lib/config.js`)
	const { requestJson } = require(`${__hooks}/lib/request.js`)
	const { createAlerts } = require(`${__hooks}/lib/alerts.js`)
	const { readDate } = require(`${__hooks}/lib/records.js`)

	const deps = {
		app: $app,
		http: $http,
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

	// Runs at most every LIST_STATUS_SYNC_INTERVAL_MINUTES, judged by the newest list_status_synced_at
	const newest = $app.findRecordsByFilter("anime_series", "", "-list_status_synced_at", 1, 0)
	if (newest.length > 0) {
		const lastSyncedAt = readDate(newest[0], "list_status_synced_at")
		if (lastSyncedAt !== null && now.getTime() - lastSyncedAt.getTime() < LIST_STATUS_SYNC_INTERVAL_MINUTES * 60000) {
			return
		}
	}

	const clientId = $os.getenv("MAL_CLIENT_ID")
	if (!clientId) {
		deps.log.error("[AnimeListSync] MAL list sync skipped because MAL_CLIENT_ID is not set")
		alerts.failure("list", "MAL_CLIENT_ID is not set")
		return
	}

	// Collect every page first so a failure on any page writes nothing
	const entries = []
	let nextUrl = `${MAL_API_BASE}/users/${MAL_USERNAME}/animelist?fields=${FIELDS}&limit=1000&sort=list_updated_at&nsfw=1`
	while (nextUrl) {
		const res = requestJson(deps, nextUrl, { headers: { "X-MAL-CLIENT-ID": clientId }, timeout: LIST_REQUEST_TIMEOUT_SECONDS })
		if (!res.ok) {
			const message = res.status === 0 ? "MAL list request failed: " + res.error : "MAL list status " + res.status
			deps.log.error("[AnimeListSync] " + message)
			alerts.failure("list", message)
			return
		}
		if (!res.json || !Array.isArray(res.json.data)) {
			deps.log.error("[AnimeListSync] MAL anime list response was malformed")
			alerts.failure("list", "MAL list response was malformed")
			return
		}
		for (const item of res.json.data) entries.push(item)
		nextUrl = res.json.paging && res.json.paging.next ? res.json.paging.next : ""
	}

	if (entries.length === 0) {
		deps.log.error("[AnimeListSync] MAL anime list was empty")
		alerts.failure("list", "MAL list was empty")
		return
	}

	const syncedAt = now.toISOString()
	let saveFailures = 0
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

		record.set("anime_id", animeId)
		record.set("title", entry.node.title || "")
		record.set("data", entry.node)
		record.set("list_status", entry.list_status || {})
		record.set("list_status_synced_at", syncedAt)
		if (isNew) record.set("dubbed", false)

		try {
			$app.save(record)
		} catch (err) {
			saveFailures++
			deps.log.error(`[AnimeListSync] Failed to save anime ${animeId}: ${err}`)
		}
	}

	if (saveFailures > 0) alerts.failure("list", saveFailures + " shows could not be saved")
	else alerts.success("list")
})
