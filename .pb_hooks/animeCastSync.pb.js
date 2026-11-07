// Fills the cast of a few due shows per run from the official MAL API.
// Each cast entry becomes one anime_characters record, the series keeps the ids in MAL order plus role and favorites.
// A run that did work writes one summary log line, the per show details are in its fields.
cronAdd("Sync Anime Cast", "* * * * *", () => {
	const { REQUEST_GAP_MS } = require(`${__hooks}/lib/config.js`)
	const { fetchCast } = require(`${__hooks}/lib/malApi.js`)
	const { buildCharacterData } = require(`${__hooks}/lib/characters.js`)
	const { createAlerts } = require(`${__hooks}/lib/alerts.js`)
	const { loadAllSeries, pickDue, nextDueAt, markKindFailed, markKindOk } = require(`${__hooks}/lib/schedule.js`)
	const { readJson } = require(`${__hooks}/lib/records.js`)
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

	const SHOWS_PER_RUN = 3

	const now = new Date()
	const alerts = createAlerts(deps, now)

	if (!deps.env("MAL_CLIENT_ID")) {
		// The alert call comes first so the health field shows the state after this failure
		alerts.failure("cast", "MAL_CLIENT_ID is not set")
		logLine(deps.log, "error", "[AnimeCastSync] cast sync skipped because MAL_CLIENT_ID is not set", {
			error: "MAL_CLIENT_ID is not set",
			health: healthOf(alerts, "cast"),
		})
		return
	}

	const allSeries = loadAllSeries(deps)
	const due = pickDue(allSeries, "cast", "cast_fetched_at", now, SHOWS_PER_RUN)
	if (due.length === 0) {
		// Nothing due: a debug heartbeat shows the sync is alive and when it wakes up again
		const missing = countMissing(allSeries, "cast_fetched_at")
		logLine(deps.log, "debug", `[AnimeCastSync] nothing due, ${missing} still missing cast`, {
			durationMs: Date.now() - startedAt,
			remaining: missing,
			totals: safeFields(() => seriesTotals(allSeries, "cast", {}, {}), null),
			health: healthOf(alerts, "cast"),
			next_due_at: safeFields(() => {
				const next = nextDueAt(allSeries, "cast", "cast_fetched_at")
				return next === null ? null : next.toISOString()
			}, null),
		})
		return
	}

	const shows = []
	const updatedIds = {}
	// Failures of the run, reported in one alert call at the end so the streak counts runs
	const runFailures = []
	let updated = 0
	let failed = 0

	// The loaded list only picks the due shows. Cron jobs run at the same time and a save writes every column,
	// so every write goes to a copy read right before it, with only this hook's fields and sync_state entry changed.
	// Throws when the record is gone, for example deleted during the run.
	const reload = (record) => deps.app.findRecordById("anime_series", record.id)

	function failShow(record, animeId, message, status) {
		const title = record.getString("title")
		logLine(deps.log, "error", "[AnimeCastSync] " + message, {
			anime_id: animeId,
			title: title,
			status: status,
			error: message,
		})
		failed++
		shows.push({ anime_id: animeId, title: title, result: "failed", error: message, status: status })
		try {
			const fresh = reload(record)
			markKindFailed(fresh, "cast", message, now)
			deps.app.save(fresh)
		} catch (err) {
			logLine(deps.log, "error", `[AnimeCastSync] Failed to save anime ${animeId}: ${err}`, {
				anime_id: animeId,
				title: title,
				status: 0,
				error: String(err),
			})
		}
		runFailures.push({ message: message })
	}

	// Set while a show is handled: how many of its characters had no record yet
	let newCharacters = 0

	// Runs right before the character's save and after the network call, so it is the fresh copy that keeps
	// what the voices sync saved for this character in the meantime
	function findOrCreateCharacter(characterId) {
		try {
			return deps.app.findFirstRecordByFilter("anime_characters", "character_id = {:id}", { id: characterId })
		} catch (err) {
			const created = deps.newRecord("anime_characters")
			created.set("character_id", characterId)
			newCharacters++
			return created
		}
	}

	function syncShow(record, animeId, title) {
		const result = fetchCast(deps, animeId)
		if (!result.ok) {
			// A 200 that still failed is a paging problem, the error says which
			const message =
				result.status === 0
					? `MAL cast request failed: ${result.error} (anime ${animeId})`
					: result.status === 200
						? `${result.error} (anime ${animeId})`
						: `MAL cast status ${result.status} (anime ${animeId})`
			failShow(record, animeId, message, result.status)
			return
		}

		// Entries without a node id cannot become a character record, they are skipped
		const cast = result.cast.filter((entry) => entry && entry.node && entry.node.id !== undefined && entry.node.id !== null)
		if (cast.length === 0 && record.getStringSlice("characters").length > 0) {
			failShow(record, animeId, `MAL cast was empty for a show with a known cast (anime ${animeId})`, result.status)
			return
		}

		const ids = []
		const meta = {}
		let mainCharacters = 0
		let saveFailed = false
		newCharacters = 0
		for (const entry of cast) {
			const node = entry.node
			try {
				const character = findOrCreateCharacter(node.id)
				character.set("data", buildCharacterData(node, readJson(character, "data", null)))
				character.set("fetched_at", now.toISOString())
				deps.app.save(character)
				ids.push(character.id)
				meta[String(node.id)] = { role: entry.role, favorites: node.num_favorites || 0 }
				if (entry.role === "Main") mainCharacters++
			} catch (err) {
				logLine(deps.log, "error", `[AnimeCastSync] Failed to save character ${node.id} of anime ${animeId}: ${err}`, {
					anime_id: animeId,
					title: title,
					character_id: node.id,
					status: 0,
					error: String(err),
				})
				saveFailed = true
				break
			}
		}
		if (saveFailed) {
			failShow(record, animeId, `could not save the cast of anime ${animeId}`, 0)
			return
		}

		try {
			const fresh = reload(record)
			fresh.set("characters", ids)
			fresh.set("character_meta", meta)
			fresh.set("cast_fetched_at", now.toISOString())
			markKindOk(fresh, "cast")
			deps.app.save(fresh)
		} catch (err) {
			logLine(deps.log, "error", `[AnimeCastSync] Failed to save anime ${animeId}: ${err}`, {
				anime_id: animeId,
				title: title,
				status: 0,
				error: String(err),
			})
			failed++
			shows.push({ anime_id: animeId, title: title, result: "failed", error: `could not save anime ${animeId}`, status: 0 })
			runFailures.push({ message: `could not save anime ${animeId}` })
			return
		}
		updated++
		updatedIds[record.id] = true
		shows.push({
			anime_id: animeId,
			title: title,
			result: "updated",
			characters: ids.length,
			new_characters: newCharacters,
			main_characters: mainCharacters,
		})
	}

	let first = true
	for (const record of due) {
		const animeId = record.get("anime_id")
		if (!first) deps.sleep(REQUEST_GAP_MS)
		first = false
		try {
			syncShow(record, animeId, record.getString("title"))
		} catch (err) {
			// Bad data of one show must never stall the kind: the show is marked failed and backs off
			failShow(record, animeId, `unexpected error for anime ${animeId}: ${err}`, 0)
		}
	}

	alerts.runResult("cast", runFailures)

	// The loaded copies are not updated by the saves, so the shows saved in this run are left out
	const remaining = countMissing(
		allSeries.filter((record) => !updatedIds[record.id]),
		"cast_fetched_at",
	)
	logLine(
		deps.log,
		"info",
		`[AnimeCastSync] updated ${updated} shows, ${failed} failed, ${remaining} still missing cast`,
		summaryFields(
			counted.stats,
			Date.now() - startedAt,
			updated,
			failed,
			{
				remaining: remaining,
				totals: safeFields(() => seriesTotals(allSeries, "cast", updatedIds, {}), null),
				health: healthOf(alerts, "cast"),
			},
			shows,
		),
	)
})
