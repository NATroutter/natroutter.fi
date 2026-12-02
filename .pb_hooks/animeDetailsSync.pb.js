// Fills anime_series.details (trailer plus anime and manga relations) for a few due shows per run.
// Anime relations and the trailer come from MAL, manga relation ids from AniList, manga names and images from MAL.
// A run that did work writes one summary log line, the per show details are in its fields.
cronAdd("Sync Anime Details", "* * * * *", () => {
	const { REQUEST_GAP_MS } = require(`${__hooks}/lib/config.js`)
	const { fetchAnimeDetails, fetchManga } = require(`${__hooks}/lib/malApi.js`)
	const { fetchMangaRelations } = require(`${__hooks}/lib/anilist.js`)
	const { buildDetails } = require(`${__hooks}/lib/details.js`)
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

	// Counts for the run summary: relations by type and how many manga came with a cover.
	// anilist is "ok", "failed" or "missing" when AniList has no entry for the show.
	const describeShow = (animeId, title, details, anilist) => {
		let animeRelations = 0
		let mangaRelations = 0
		let mangaCovers = 0
		for (const relation of details.relations) {
			if (relation.type === "anime") animeRelations++
			if (relation.type === "manga") {
				mangaRelations++
				if (relation.image_url) mangaCovers++
			}
		}
		return {
			anime_id: animeId,
			title: title,
			result: "updated",
			trailer: !!details.trailer_youtube_id,
			anime_relations: animeRelations,
			manga_relations: mangaRelations,
			manga_covers: mangaCovers,
			anilist: anilist,
		}
	}

	const now = new Date()
	const alerts = createAlerts(deps, now)

	if (!deps.env("MAL_CLIENT_ID")) {
		// The alert call comes first so the health field shows the state after this failure
		alerts.failure("details", "MAL_CLIENT_ID is not set")
		logLine(deps.log, "error", "[AnimeDetailsSync] details sync skipped because MAL_CLIENT_ID is not set", {
			error: "MAL_CLIENT_ID is not set",
			health: healthOf(alerts, "details"),
		})
		return
	}

	const allSeries = loadAllSeries(deps)
	const due = pickDue(allSeries, "details", "details_fetched_at", now, SHOWS_PER_RUN)
	if (due.length === 0) {
		// Nothing due: a debug heartbeat shows the sync is alive and when it wakes up again
		const missing = countMissing(allSeries, "details_fetched_at")
		logLine(deps.log, "debug", `[AnimeDetailsSync] nothing due, ${missing} still missing details`, {
			durationMs: Date.now() - startedAt,
			remaining: missing,
			totals: safeFields(() => seriesTotals(allSeries, "details", {}, {}), null),
			health: healthOf(alerts, "details"),
			next_due_at: safeFields(() => {
				const next = nextDueAt(allSeries, "details", "details_fetched_at")
				return next === null ? null : next.toISOString()
			}, null),
		})
		return
	}

	// REQUEST_GAP_MS between every two requests of the run, none before the first
	let requestCount = 0
	const gap = () => {
		if (requestCount > 0) deps.sleep(REQUEST_GAP_MS)
		requestCount++
	}

	// Failures of the run, reported in one alert call per kind at the end so the streak counts runs
	const runFailures = []
	const anilistFailures = []
	let anilistOk = false
	const shows = []
	const updatedIds = {}
	let updated = 0
	let failed = 0

	// The loaded list only picks the due shows. Cron jobs run at the same time and a save writes every column,
	// so every write goes to a copy read right before it, with only this hook's fields and sync_state entry changed.
	// Throws when the record is gone, for example deleted during the run.
	const reload = (record) => deps.app.findRecordById("anime_series", record.id)

	function failShow(record, animeId, title, message, status) {
		logLine(deps.log, "error", "[AnimeDetailsSync] " + message, {
			anime_id: animeId,
			title: title,
			status: status,
			error: message,
		})
		failed++
		shows.push({ anime_id: animeId, title: title, result: "failed", error: message, status: status })
		try {
			const fresh = reload(record)
			markKindFailed(fresh, "details", message, now)
			deps.app.save(fresh)
		} catch (err) {
			logLine(deps.log, "error", `[AnimeDetailsSync] Failed to save anime ${animeId}: ${err}`, {
				anime_id: animeId,
				title: title,
				status: 0,
				error: String(err),
			})
		}
		runFailures.push({ message: message })
	}

	// A body without the id, or without the related_anime key at all, is not a usable answer
	const incomplete = (body) =>
		body.id === undefined || body.id === null || !Object.prototype.hasOwnProperty.call(body, "related_anime")

	function syncShow(record, animeId, title) {
		gap()
		const mal = fetchAnimeDetails(deps, animeId)
		if (!mal.ok || !mal.details) {
			const message = !mal.ok
				? mal.status === 0
					? `MAL details request failed: ${mal.error} (anime ${animeId})`
					: `MAL details status ${mal.status} (anime ${animeId})`
				: `MAL details were empty (anime ${animeId})`
			failShow(record, animeId, title, message, mal.status)
			return
		}
		if (incomplete(mal.details)) {
			failShow(record, animeId, title, `MAL details were incomplete, id or related_anime is missing (anime ${animeId})`, mal.status)
			return
		}

		gap()
		const relations = fetchMangaRelations(deps, animeId)
		let mangaRelations = null
		const mangaById = {}
		let anilist = "failed"
		if (relations.missing) {
			// AniList has no entry for this show: keep its manga relations, no failure and no success
			anilist = "missing"
		} else if (relations.ok) {
			anilist = "ok"
			anilistOk = true
			mangaRelations = relations.relations
			for (const entry of mangaRelations) {
				gap()
				const manga = fetchManga(deps, entry.mal_id)
				if (manga.ok && manga.manga) {
					mangaById[entry.mal_id] = manga.manga
				} else {
					logLine(deps.log, "warn", `[AnimeDetailsSync] MAL manga ${entry.mal_id} skipped (status ${manga.status})`, {
						anime_id: animeId,
						title: title,
						manga_id: entry.mal_id,
						status: manga.status,
						error: manga.error,
					})
				}
			}
		} else {
			const anilistFailure =
				relations.status === 0
					? `AniList request failed: ${relations.error} (anime ${animeId})`
					: relations.status === 200
						? `AniList relations response was malformed: ${relations.error} (anime ${animeId})`
						: `AniList relations status ${relations.status} (anime ${animeId})`
			logLine(deps.log, "error", "[AnimeDetailsSync] " + anilistFailure, {
				anime_id: animeId,
				title: title,
				status: relations.status,
				error: anilistFailure,
			})
			anilistFailures.push({ message: anilistFailure })
		}

		const details = buildDetails({
			malDetails: mal.details,
			mangaRelations: mangaRelations,
			mangaById: mangaById,
			previous: readJson(record, "details", null),
		})
		try {
			const fresh = reload(record)
			fresh.set("details", details)
			fresh.set("details_fetched_at", now.toISOString())
			markKindOk(fresh, "details")
			deps.app.save(fresh)
		} catch (err) {
			logLine(deps.log, "error", `[AnimeDetailsSync] Failed to save anime ${animeId}: ${err}`, {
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
		// The show is saved by now, so a throw here only costs the counts and never marks the show failed
		shows.push(
			safeFields(() => describeShow(animeId, title, details, anilist), {
				anime_id: animeId,
				title: title,
				result: "updated",
			}),
		)
	}

	for (const record of due) {
		const animeId = record.get("anime_id")
		const title = record.getString("title")
		try {
			syncShow(record, animeId, title)
		} catch (err) {
			// Bad data of one show must never stall the kind: the show is marked failed and backs off
			failShow(record, animeId, title, `unexpected error for anime ${animeId}: ${err}`, 0)
		}
	}

	alerts.runResult("details", runFailures)
	if (anilistOk || anilistFailures.length > 0) alerts.runResult("manga_relations", anilistFailures)

	// The loaded copies are not updated by the saves, so the shows saved in this run are left out
	const remaining = countMissing(
		allSeries.filter((record) => !updatedIds[record.id]),
		"details_fetched_at",
	)
	logLine(
		deps.log,
		"info",
		`[AnimeDetailsSync] updated ${updated} shows, ${failed} failed, ${remaining} still missing details`,
		summaryFields(
			counted.stats,
			Date.now() - startedAt,
			updated,
			failed,
			{
				remaining: remaining,
				totals: safeFields(() => seriesTotals(allSeries, "details", updatedIds, {}), null),
				health: healthOf(alerts, "details"),
				health_manga_relations: healthOf(alerts, "manga_relations"),
			},
			shows,
		),
	)
})
