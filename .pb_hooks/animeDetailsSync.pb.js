// Fills anime_series.details (trailer plus anime and manga relations) for a few due shows per run.
// Anime relations and the trailer come from MAL, manga relation ids from AniList, manga names and images from MAL.
cronAdd("Sync Anime Details", "* * * * *", () => {
	const { REQUEST_GAP_MS } = require(`${__hooks}/lib/config.js`)
	const { fetchAnimeDetails, fetchManga } = require(`${__hooks}/lib/malApi.js`)
	const { fetchMangaRelations } = require(`${__hooks}/lib/anilist.js`)
	const { buildDetails } = require(`${__hooks}/lib/details.js`)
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
		deps.log.error("[AnimeDetailsSync] details sync skipped because MAL_CLIENT_ID is not set")
		alerts.failure("details", "MAL_CLIENT_ID is not set")
		return
	}

	const due = pickDue(loadAllSeries(deps), "details", "details_fetched_at", now, SHOWS_PER_RUN)
	if (due.length === 0) return

	// REQUEST_GAP_MS between every two requests of the run, none before the first
	let requestCount = 0
	const gap = () => {
		if (requestCount > 0) deps.sleep(REQUEST_GAP_MS)
		requestCount++
	}

	let anilistOk = false
	let anilistFailure = ""

	for (const record of due) {
		const animeId = record.get("anime_id")

		gap()
		const mal = fetchAnimeDetails(deps, animeId)
		if (!mal.ok || !mal.details) {
			const message = !mal.ok
				? mal.status === 0
					? `MAL details request failed: ${mal.error} (anime ${animeId})`
					: `MAL details status ${mal.status} (anime ${animeId})`
				: `MAL details were empty (anime ${animeId})`
			deps.log.error("[AnimeDetailsSync] " + message)
			markKindFailed(record, "details", message, now)
			try {
				$app.save(record)
			} catch (err) {
				deps.log.error(`[AnimeDetailsSync] Failed to save anime ${animeId}: ${err}`)
			}
			alerts.failure("details", message)
			continue
		}

		gap()
		const relations = fetchMangaRelations(deps, animeId)
		let mangaRelations = null
		const mangaById = {}
		if (relations.ok) {
			anilistOk = true
			mangaRelations = relations.relations
			for (const entry of mangaRelations) {
				gap()
				const manga = fetchManga(deps, entry.mal_id)
				if (manga.ok && manga.manga) mangaById[entry.mal_id] = manga.manga
				else deps.log.warn(`[AnimeDetailsSync] MAL manga ${entry.mal_id} skipped (status ${manga.status})`)
			}
		} else {
			anilistFailure =
				relations.status === 0
					? `AniList request failed: ${relations.error} (anime ${animeId})`
					: `AniList relations status ${relations.status} (anime ${animeId})`
			deps.log.error("[AnimeDetailsSync] " + anilistFailure)
		}

		const details = buildDetails({
			malDetails: mal.details,
			mangaRelations: mangaRelations,
			mangaById: mangaById,
			previous: readJson(record, "details", null),
		})
		record.set("details", details)
		record.set("details_fetched_at", now.toISOString())
		markKindOk(record, "details")
		try {
			$app.save(record)
		} catch (err) {
			deps.log.error(`[AnimeDetailsSync] Failed to save anime ${animeId}: ${err}`)
			alerts.failure("details", `could not save anime ${animeId}`)
			continue
		}
		alerts.success("details")
	}

	if (anilistFailure) alerts.failure("manga_relations", anilistFailure)
	else if (anilistOk) alerts.success("manga_relations")
})
