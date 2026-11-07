// Fills voice actors and the dub flag of a few due shows per run from the MAL characters page.
// That page is the only source listing voice actors for every character. Importers: none, it is a cron hook.
// Only shows whose cast is already saved are handled, because voices attach to the local anime_characters records.
cronAdd("Sync Anime Voices", "* * * * *", () => {
	const { MAL_WEB_BASE, REQUEST_GAP_MS } = require(`${__hooks}/lib/config.js`)
	const { requestText } = require(`${__hooks}/lib/request.js`)
	const { parseCharactersPage } = require(`${__hooks}/lib/malHtml.js`)
	const { mergeVoices } = require(`${__hooks}/lib/characters.js`)
	const { createAlerts } = require(`${__hooks}/lib/alerts.js`)
	const { loadAllSeries, pickDue, markKindFailed, markKindOk } = require(`${__hooks}/lib/schedule.js`)
	const { readJson, readDate } = require(`${__hooks}/lib/records.js`)

	const deps = {
		app: $app,
		http: $http,
		env: (name) => $os.getenv(name),
		log: $app.logger(),
		newRecord: (collectionName) => new Record($app.findCollectionByNameOrId(collectionName)),
		sleep: sleep,
		bodyText: (res) => toString(res.body),
	}

	const SHOWS_PER_RUN = 2

	const now = new Date()
	const alerts = createAlerts(deps, now)

	const candidates = loadAllSeries(deps).filter((record) => readDate(record, "cast_fetched_at") !== null)
	const due = pickDue(candidates, "voices", "voices_fetched_at", now, SHOWS_PER_RUN)
	if (due.length === 0) return

	function failShow(record, animeId, message, immediate) {
		deps.log.error("[AnimeVoicesSync] " + message)
		markKindFailed(record, "voices", message, now)
		try {
			deps.app.save(record)
		} catch (err) {
			deps.log.error(`[AnimeVoicesSync] Failed to save anime ${animeId}: ${err}`)
		}
		if (immediate) alerts.failure("voices", message, { immediate: true })
		else alerts.failure("voices", message)
	}

	function findCharacter(characterId) {
		try {
			return deps.app.findFirstRecordByFilter("anime_characters", "character_id = {:id}", { id: characterId })
		} catch (err) {
			return null
		}
	}

	let first = true
	for (const record of due) {
		const animeId = record.get("anime_id")
		if (!first) deps.sleep(REQUEST_GAP_MS)
		first = false

		const result = requestText(deps, `${MAL_WEB_BASE}/anime/${animeId}/x/characters`)
		if (!result.ok) {
			if (result.status === 403 || result.status === 429) {
				failShow(record, animeId, `MAL characters page status ${result.status} (anime ${animeId})`, true)
				// MAL may be blocking or rate limiting us, so leave the other shows for later
				return
			}
			const message =
				result.status === 0
					? `MAL characters page request failed: ${result.error} (anime ${animeId})`
					: `MAL characters page status ${result.status} (anime ${animeId})`
			failShow(record, animeId, message, false)
			continue
		}

		const page = parseCharactersPage(result.text)
		const meta = readJson(record, "character_meta", {})
		if (page.characters.length === 0 && meta && Object.keys(meta).length > 0) {
			failShow(record, animeId, `MAL characters page layout may have changed (anime ${animeId})`, true)
			continue
		}

		let saveFailed = false
		for (const entry of page.characters) {
			const character = findCharacter(entry.mal_id)
			if (!character) continue
			const data = readJson(character, "data", null)
			if (data === null) continue
			try {
				const byAnime = readJson(character, "voices_by_anime", {}) || {}
				byAnime[String(animeId)] = entry.voice_actors
				data.voices = mergeVoices(byAnime)
				character.set("voices_by_anime", byAnime)
				character.set("data", data)
				deps.app.save(character)
			} catch (err) {
				deps.log.error(`[AnimeVoicesSync] Failed to save character ${entry.mal_id} of anime ${animeId}: ${err}`)
				saveFailed = true
			}
		}
		if (saveFailed) {
			failShow(record, animeId, `could not save character voices (anime ${animeId})`, false)
			continue
		}

		record.set("dubbed", page.dubbed)
		record.set("voices_fetched_at", now.toISOString())
		markKindOk(record, "voices")
		try {
			deps.app.save(record)
		} catch (err) {
			deps.log.error(`[AnimeVoicesSync] Failed to save anime ${animeId}: ${err}`)
			alerts.failure("voices", `could not save anime ${animeId}`)
			continue
		}
		alerts.success("voices")
	}
})
