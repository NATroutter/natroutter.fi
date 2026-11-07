// Keeps the favorite anime and characters from the public MAL profile page.
// The stored record keeps the { data: { anime, characters } } shape that lib/database.ts (getFavorites) reads.
cronAdd("Update Anime Favorites", "0 * * * *", () => {
	const { MAL_WEB_BASE, MAL_USERNAME } = require(`${__hooks}/lib/config.js`)
	const { parseProfileFavorites } = require(`${__hooks}/lib/malHtml.js`)
	const { requestText } = require(`${__hooks}/lib/request.js`)
	const { createAlerts } = require(`${__hooks}/lib/alerts.js`)
	const { readJson } = require(`${__hooks}/lib/records.js`)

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

	deps.log.info("[AnimeFavorites] Checking for anime favorites changes...")

	function fail(message, options) {
		deps.log.error("[AnimeFavorites] " + message + " - keeping cached data")
		alerts.failure("favorites", message, options)
	}

	const res = requestText(deps, MAL_WEB_BASE + "/profile/" + MAL_USERNAME, { timeout: 30 })
	if (!res.ok) {
		const blocked = res.status === 403 || res.status === 429
		fail(res.status === 0 ? "MAL profile request failed: " + res.error : "MAL profile status " + res.status, { immediate: blocked })
		return
	}

	const parsed = parseProfileFavorites(res.text)
	if (parsed === null) {
		fail("MAL profile page has no favorites sections, the page layout may have changed", { immediate: true })
		return
	}

	// A page that parses to nothing is a broken fetch, don't wipe the cached favorites with it
	if (parsed.anime.length === 0 && parsed.characters.length === 0) {
		fail("MAL profile page has no favorite entries")
		return
	}

	// Only one record is kept, it is updated in place when the data changes
	let record = deps.app.findRecordsByFilter("anime_favorites", "", "-updated", 1, 0)[0]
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
			deps.log.info("[AnimeFavorites] No changes found - database is up to date")
			alerts.success("favorites")
			return
		}
	} else {
		record = deps.newRecord("anime_favorites")
	}

	deps.log.info("[AnimeFavorites] Anime favorites changed - saving to database...")
	record.set("data", apiData)
	deps.app.save(record)
	deps.log.info("[AnimeFavorites] Anime favorites saved successfully!")
	alerts.success("favorites")
})
