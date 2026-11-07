// Keeps the favorite anime and characters from the public MAL profile page.
// The stored record keeps the { data: { anime, characters } } shape that lib/database.ts (getFavorites) reads.
// Every run that reached the profile writes one summary log line that names the added and removed favorites.
cronAdd("Update Anime Favorites", "0 * * * *", () => {
	const { MAL_WEB_BASE, MAL_USERNAME } = require(`${__hooks}/lib/config.js`)
	const { parseProfileFavorites } = require(`${__hooks}/lib/malHtml.js`)
	const { requestText } = require(`${__hooks}/lib/request.js`)
	const { createAlerts } = require(`${__hooks}/lib/alerts.js`)
	const { readJson } = require(`${__hooks}/lib/records.js`)
	const { countingHttp, logLine, summaryFields } = require(`${__hooks}/lib/runLog.js`)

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

	const now = new Date()
	const alerts = createAlerts(deps, now)

	function fail(message, status, options) {
		logLine(deps.log, "error", "[AnimeFavorites] " + message + " - keeping cached data", { status: status, error: message })
		alerts.failure("favorites", message, options)
	}

	// Ids and names that are in one list and not in the other, matched on mal_id
	const nameKey = { anime: "title", characters: "name" }
	const listOf = (data, kind) => (data && data.data && Array.isArray(data.data[kind]) ? data.data[kind] : [])
	const onlyIn = (list, other, kind) => {
		const known = {}
		for (const item of other) known[String(item && item.mal_id)] = true
		const result = []
		for (const item of list) {
			if (item && !known[String(item.mal_id)]) result.push({ id: item.mal_id, name: String(item[nameKey[kind]] || "") })
		}
		return result
	}

	const summarize = (message, saved, previous, current) => {
		logLine(
			deps.log,
			"info",
			message,
			summaryFields(
				counted.stats,
				Date.now() - startedAt,
				saved ? 1 : 0,
				0,
				{
					anime_added: onlyIn(listOf(current, "anime"), listOf(previous, "anime"), "anime"),
					anime_removed: onlyIn(listOf(previous, "anime"), listOf(current, "anime"), "anime"),
					characters_added: onlyIn(listOf(current, "characters"), listOf(previous, "characters"), "characters"),
					characters_removed: onlyIn(listOf(previous, "characters"), listOf(current, "characters"), "characters"),
				},
				null,
			),
		)
	}

	const res = requestText(deps, MAL_WEB_BASE + "/profile/" + MAL_USERNAME, { timeout: 30 })
	if (!res.ok) {
		const blocked = res.status === 403 || res.status === 429
		fail(res.status === 0 ? "MAL profile request failed: " + res.error : "MAL profile status " + res.status, res.status, {
			immediate: blocked,
		})
		return
	}

	const parsed = parseProfileFavorites(res.text)
	if (parsed === null) {
		fail("MAL profile page has no favorites sections, the page layout may have changed", res.status, { immediate: true })
		return
	}

	// A page that parses to nothing is a broken fetch, don't wipe the cached favorites with it
	if (parsed.anime.length === 0 && parsed.characters.length === 0) {
		fail("MAL profile page has no favorite entries", res.status)
		return
	}

	// Only one record is kept, it is updated in place when the data changes
	let record = deps.app.findRecordsByFilter("anime_favorites", "", "-updated", 1, 0)[0]
	let isNewRecord = false
	const apiData = { data: parsed }

	if (record !== undefined) {
		// Normalize both objects with sorted keys (recursively)
		const sortKeys = (obj) => {
			if (Array.isArray(obj)) {
				return obj.map(sortKeys)
			}
			if (obj !== null && typeof obj === "object") {
				return Object.keys(obj).sort().reduce((result, key) => {
					result[key] = sortKeys(obj[key])
					return result
				}, {})
			}
			return obj
		}

		const normalizedDbData = JSON.stringify(sortKeys(readJson(record, "data", null)))
		const normalizedNewData = JSON.stringify(sortKeys(apiData))

		if (normalizedDbData === normalizedNewData) {
			alerts.success("favorites")
			summarize("[AnimeFavorites] no changes", false, apiData, apiData)
			return
		}
	} else {
		record = deps.newRecord("anime_favorites")
		isNewRecord = true
	}

	const previous = isNewRecord ? null : readJson(record, "data", null)
	record.set("data", apiData)
	deps.app.save(record)
	alerts.success("favorites")
	summarize(
		`[AnimeFavorites] saved ${parsed.anime.length} anime and ${parsed.characters.length} characters`,
		true,
		previous,
		apiData,
	)
})
