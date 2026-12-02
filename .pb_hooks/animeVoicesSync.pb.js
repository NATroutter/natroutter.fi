// Fills voice actors and the dub flag of a few due shows per run from the MAL characters page.
// That page is the only source listing voice actors for every character. Importers: none, it is a cron hook.
// Only shows whose cast is already saved are handled, because voices attach to the local anime_characters records.
// A run that did work writes one summary log line, the per show details are in its fields.
cronAdd("Sync Anime Voices", "* * * * *", () => {
	const { MAL_WEB_BASE, REQUEST_GAP_MS } = require(`${__hooks}/lib/config.js`)
	const { requestText } = require(`${__hooks}/lib/request.js`)
	const { parseCharactersPage } = require(`${__hooks}/lib/malHtml.js`)
	const { mergeVoices } = require(`${__hooks}/lib/characters.js`)
	const { createAlerts } = require(`${__hooks}/lib/alerts.js`)
	const { loadAllSeries, pickDue, nextDueAt, markKindFailed, markKindOk } = require(`${__hooks}/lib/schedule.js`)
	const { readJson, readDate } = require(`${__hooks}/lib/records.js`)
	const { countingHttp, logLine, safeFields, summaryFields, countMissing, healthOf, seriesTotals } = require(`${__hooks}/lib/runLog.js`)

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

	const SHOWS_PER_RUN = 2

	const now = new Date()
	const alerts = createAlerts(deps, now)

	const allSeries = loadAllSeries(deps)
	const candidates = allSeries.filter((record) => readDate(record, "cast_fetched_at") !== null)
	const due = pickDue(candidates, "voices", "voices_fetched_at", now, SHOWS_PER_RUN)
	if (due.length === 0) {
		// Nothing due: a debug heartbeat shows the sync is alive and when it wakes up again.
		// Only shows with a saved cast can be due, so only they set next_due_at.
		const missing = countMissing(allSeries, "voices_fetched_at")
		logLine(deps.log, "debug", `[AnimeVoicesSync] nothing due, ${missing} still missing voices`, {
			durationMs: Date.now() - startedAt,
			remaining: missing,
			totals: safeFields(() => seriesTotals(allSeries, "voices", {}, {}), null),
			health: healthOf(alerts, "voices"),
			next_due_at: safeFields(() => {
				const next = nextDueAt(candidates, "voices", "voices_fetched_at")
				return next === null ? null : next.toISOString()
			}, null),
		})
		return
	}

	const shows = []
	const dubbedIds = []
	const dubbedById = {}
	const updatedIds = {}
	// Failures of the run, reported in one alert call at the end so the streak counts runs
	const runFailures = []
	let updated = 0
	let failed = 0

	// The loaded list only picks the due shows. Cron jobs run at the same time and a save writes every column,
	// so every write goes to a copy read right before it, with only this hook's fields and sync_state entry changed.
	// Throws when the record is gone, for example deleted during the run.
	const reload = (record) => deps.app.findRecordById("anime_series", record.id)

	function failShow(record, animeId, message, immediate, status) {
		const title = record.getString("title")
		logLine(deps.log, "error", "[AnimeVoicesSync] " + message, {
			anime_id: animeId,
			title: title,
			status: status,
			error: message,
		})
		failed++
		shows.push({ anime_id: animeId, title: title, result: "failed", error: message, status: status })
		try {
			const fresh = reload(record)
			markKindFailed(fresh, "voices", message, now)
			deps.app.save(fresh)
		} catch (err) {
			logLine(deps.log, "error", `[AnimeVoicesSync] Failed to save anime ${animeId}: ${err}`, {
				anime_id: animeId,
				title: title,
				status: 0,
				error: String(err),
			})
		}
		runFailures.push({ message: message, immediate: immediate })
	}

	// Runs right before the character's save and after the network call, so it is the fresh copy that keeps
	// what the cast sync saved for this character in the meantime
	function findCharacter(characterId) {
		try {
			return deps.app.findFirstRecordByFilter("anime_characters", "character_id = {:id}", { id: characterId })
		} catch (err) {
			return null
		}
	}

	// True when the show already has voices: the dub flag, or stored voices of this show on one of the page's characters
	function hadVoices(record, animeId, page) {
		if (record.get("dubbed") === true) return true
		for (const entry of page.characters) {
			const character = findCharacter(entry.mal_id)
			if (!character) continue
			const byAnime = readJson(character, "voices_by_anime", {}) || {}
			const stored = byAnime[String(animeId)]
			if (Array.isArray(stored) && stored.length > 0) return true
		}
		return false
	}

	// A page that lost its voice actors, or whose actors all lost their language, most likely means MAL changed
	// the markup. Saving it would wipe the voices and the dub flag, so it is a failure instead.
	// Returns the error message, or "" when the page looks fine.
	function layoutError(record, animeId, page) {
		let actors = 0
		let withLanguage = 0
		for (const character of page.characters) {
			for (const actor of character.voice_actors) {
				actors++
				if (actor.language) withLanguage++
			}
		}
		if (actors > 0 && withLanguage === 0) {
			return `MAL characters page has no voice actor languages, the layout may have changed (anime ${animeId})`
		}
		if (page.characters.length > 0 && actors === 0 && hadVoices(record, animeId, page)) {
			return `MAL characters page has no voice actors, the layout may have changed (anime ${animeId})`
		}
		return ""
	}

	// Counts for the run summary: characters with voices, distinct voice actors and the languages they speak.
	// An actor without an id or a language adds no "undefined" or empty key.
	function describePage(animeId, title, page) {
		let withVoices = 0
		const actorIds = {}
		const languageSet = {}
		for (const character of page.characters) {
			if (character.voice_actors.length > 0) withVoices++
			for (const actor of character.voice_actors) {
				if (!actor) continue
				if (actor.mal_id !== undefined && actor.mal_id !== null) actorIds[String(actor.mal_id)] = true
				if (actor.language) languageSet[actor.language] = true
			}
		}
		return {
			anime_id: animeId,
			title: title,
			result: "updated",
			characters_with_voices: withVoices,
			voice_actors: Object.keys(actorIds).length,
			languages: Object.keys(languageSet).sort(),
			dubbed: page.dubbed,
		}
	}

	// Returns true when the run should stop, because MAL may be blocking or rate limiting us
	function syncShow(record, animeId, title) {
		const result = requestText(deps, `${MAL_WEB_BASE}/anime/${animeId}/x/characters`)
		if (!result.ok) {
			if (result.status === 403 || result.status === 429) {
				failShow(record, animeId, `MAL characters page status ${result.status} (anime ${animeId})`, true, result.status)
				return true
			}
			const message =
				result.status === 0
					? `MAL characters page request failed: ${result.error} (anime ${animeId})`
					: `MAL characters page status ${result.status} (anime ${animeId})`
			failShow(record, animeId, message, false, result.status)
			return false
		}

		const page = parseCharactersPage(result.text)
		const meta = readJson(record, "character_meta", {})
		if (page.characters.length === 0 && meta && Object.keys(meta).length > 0) {
			failShow(record, animeId, `MAL characters page layout may have changed (anime ${animeId})`, true, result.status)
			return false
		}
		const pageError = layoutError(record, animeId, page)
		if (pageError) {
			failShow(record, animeId, pageError, true, result.status)
			return false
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
				logLine(deps.log, "error", `[AnimeVoicesSync] Failed to save character ${entry.mal_id} of anime ${animeId}: ${err}`, {
					anime_id: animeId,
					title: title,
					character_id: entry.mal_id,
					status: 0,
					error: String(err),
				})
				saveFailed = true
			}
		}
		if (saveFailed) {
			failShow(record, animeId, `could not save character voices (anime ${animeId})`, false, 0)
			return false
		}

		try {
			const fresh = reload(record)
			fresh.set("dubbed", page.dubbed)
			fresh.set("voices_fetched_at", now.toISOString())
			markKindOk(fresh, "voices")
			deps.app.save(fresh)
		} catch (err) {
			logLine(deps.log, "error", `[AnimeVoicesSync] Failed to save anime ${animeId}: ${err}`, {
				anime_id: animeId,
				title: title,
				status: 0,
				error: String(err),
			})
			failed++
			shows.push({ anime_id: animeId, title: title, result: "failed", error: `could not save anime ${animeId}`, status: 0 })
			runFailures.push({ message: `could not save anime ${animeId}` })
			return false
		}
		updated++
		updatedIds[record.id] = true
		dubbedById[record.id] = page.dubbed === true
		// The show is saved by now, so a throw here only costs the counts and never marks the show failed
		shows.push(safeFields(() => describePage(animeId, title, page), { anime_id: animeId, title: title, result: "updated" }))
		if (page.dubbed) dubbedIds.push(animeId)
		return false
	}

	let first = true
	for (const record of due) {
		const animeId = record.get("anime_id")
		if (!first) deps.sleep(REQUEST_GAP_MS)
		first = false
		let stop = false
		try {
			stop = syncShow(record, animeId, record.getString("title"))
		} catch (err) {
			// Bad data of one show must never stall the kind: the show is marked failed and backs off
			failShow(record, animeId, `unexpected error for anime ${animeId}: ${err}`, false, 0)
		}
		// MAL may be blocking or rate limiting us, so leave the other shows for later
		if (stop) break
	}

	alerts.runResult("voices", runFailures)

	// The loaded copies are not updated by the saves, so the shows saved in this run are left out
	const remaining = countMissing(
		allSeries.filter((record) => !updatedIds[record.id]),
		"voices_fetched_at",
	)
	logLine(
		deps.log,
		"info",
		`[AnimeVoicesSync] updated ${updated} shows, ${failed} failed, ${remaining} still missing voices`,
		summaryFields(
			counted.stats,
			Date.now() - startedAt,
			updated,
			failed,
			{
				remaining: remaining,
				dubbed: dubbedIds,
				totals: safeFields(() => seriesTotals(allSeries, "voices", updatedIds, dubbedById), null),
				health: healthOf(alerts, "voices"),
			},
			shows,
		),
	)
})
