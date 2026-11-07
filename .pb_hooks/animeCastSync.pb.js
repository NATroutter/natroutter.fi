// Fills the cast of a few due shows per run from the official MAL API.
// Each cast entry becomes one anime_characters record, the series keeps the ids in MAL order plus role and favorites.
cronAdd("Sync Anime Cast", "* * * * *", () => {
	const { REQUEST_GAP_MS } = require(`${__hooks}/lib/config.js`)
	const { fetchCast } = require(`${__hooks}/lib/malApi.js`)
	const { buildCharacterData } = require(`${__hooks}/lib/characters.js`)
	const { createAlerts } = require(`${__hooks}/lib/alerts.js`)
	const { loadAllSeries, pickDue, markKindFailed, markKindOk } = require(`${__hooks}/lib/schedule.js`)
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

	const SHOWS_PER_RUN = 3

	const now = new Date()
	const alerts = createAlerts(deps, now)

	if (!deps.env("MAL_CLIENT_ID")) {
		deps.log.error("[AnimeCastSync] cast sync skipped because MAL_CLIENT_ID is not set")
		alerts.failure("cast", "MAL_CLIENT_ID is not set")
		return
	}

	const due = pickDue(loadAllSeries(deps), "cast", "cast_fetched_at", now, SHOWS_PER_RUN)
	if (due.length === 0) return

	function failShow(record, animeId, message) {
		deps.log.error("[AnimeCastSync] " + message)
		markKindFailed(record, "cast", message, now)
		try {
			deps.app.save(record)
		} catch (err) {
			deps.log.error(`[AnimeCastSync] Failed to save anime ${animeId}: ${err}`)
		}
		alerts.failure("cast", message)
	}

	function findOrCreateCharacter(characterId) {
		try {
			return deps.app.findFirstRecordByFilter("anime_characters", "character_id = {:id}", { id: characterId })
		} catch (err) {
			const created = deps.newRecord("anime_characters")
			created.set("character_id", characterId)
			return created
		}
	}

	let first = true
	for (const record of due) {
		const animeId = record.get("anime_id")
		if (!first) deps.sleep(REQUEST_GAP_MS)
		first = false

		const result = fetchCast(deps, animeId)
		if (!result.ok) {
			const message =
				result.status === 0
					? `MAL cast request failed: ${result.error} (anime ${animeId})`
					: `MAL cast status ${result.status} (anime ${animeId})`
			failShow(record, animeId, message)
			continue
		}

		if (result.cast.length === 0 && record.getStringSlice("characters").length > 0) {
			failShow(record, animeId, `MAL cast was empty for a show with a known cast (anime ${animeId})`)
			continue
		}

		const ids = []
		const meta = {}
		let saveFailed = false
		for (const entry of result.cast) {
			const node = entry.node
			try {
				const character = findOrCreateCharacter(node.id)
				character.set("data", buildCharacterData(node, readJson(character, "data", null)))
				character.set("fetched_at", now.toISOString())
				deps.app.save(character)
				ids.push(character.id)
				meta[String(node.id)] = { role: entry.role, favorites: node.num_favorites || 0 }
			} catch (err) {
				deps.log.error(`[AnimeCastSync] Failed to save character ${node.id} of anime ${animeId}: ${err}`)
				saveFailed = true
				break
			}
		}
		if (saveFailed) {
			failShow(record, animeId, `could not save the cast of anime ${animeId}`)
			continue
		}

		record.set("characters", ids)
		record.set("character_meta", meta)
		record.set("cast_fetched_at", now.toISOString())
		markKindOk(record, "cast")
		try {
			deps.app.save(record)
		} catch (err) {
			deps.log.error(`[AnimeCastSync] Failed to save anime ${animeId}: ${err}`)
			alerts.failure("cast", `could not save anime ${animeId}`)
			continue
		}
		alerts.success("cast")
	}
})
