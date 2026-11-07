// Saves a snapshot of recently watched anime episodes.
// The source is the MyAnimeList "recently watched episodes" RSS feed.
// The feed only holds the latest 50 episode updates, so the job runs every 6 hours to avoid gaps on binge days.
// The saved data keeps the { data: [{ entry, increment, date }] } shape, because lib/database.ts (getHistory) reads that shape
// and merges all snapshots by MAL id + episode number.
// Every run that got the feed writes one summary log line that lists the entries new since the latest snapshot.
cronAdd("Update Anime History", "0 */6 * * *", () => {
	const RSS_URL = "https://myanimelist.net/rss.php?type=rwe&u=NATroutter"
	const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 }
	const { requestText } = require(`${__hooks}/lib/request.js`)
	const { decodeEntities } = require(`${__hooks}/lib/malText.js`)
	const { createAlerts } = require(`${__hooks}/lib/alerts.js`)
	const { readJson } = require(`${__hooks}/lib/records.js`)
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
	const log = deps.log
	const alerts = createAlerts(deps, new Date())

	// The error line of a run that stops before its summary still carries the duration and the request count.
	// Call it after the alert call, so the health field shows the state this failure left behind.
	const errorFields = (fields) => {
		const withHealth = {}
		for (const name of Object.keys(fields)) withHealth[name] = fields[name]
		withHealth.health = healthOf(alerts, "history")
		return failureFields(counted.stats, Date.now() - startedAt, withHealth)
	}

	const res = requestText(deps, RSS_URL, { timeout: 30 })
	if (!res.ok) {
		if (res.status === 0) {
			alerts.failure("history", "MAL RSS request failed: " + res.error)
			logLine(
				log,
				"error",
				"[AnimeHistory] RSS request failed - keeping cached data: " + res.error,
				errorFields({ status: 0, error: res.error }),
			)
		} else {
			alerts.failure("history", "MAL RSS status " + res.status)
			logLine(
				log,
				"error",
				"[AnimeHistory] RSS request failed with status code: " + res.status + " - keeping cached data",
				errorFields({ status: res.status, error: "MAL RSS status " + res.status }),
			)
		}
		return
	}

	// decodeEntities decodes in one pass and drops out of range numeric entities instead of throwing
	const decode = (text) => decodeEntities(text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"))

	const readTag = (xml, name) => {
		const match = new RegExp("<" + name + ">([\\s\\S]*?)</" + name + ">").exec(xml)
		return match ? decode(match[1]).trim() : ""
	}

	// RFC 822 date with a numeric offset, for example "Fri, 06 Nov 2026 09:36:26 -0800".
	// Returns the time in UTC milliseconds, or null when the format is unknown.
	const parseDate = (text) => {
		const m = /(\d{1,2}) (\w{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})/.exec(text)
		if (!m || MONTHS[m[2]] === undefined) return null
		const offsetMinutes = (m[7] === "-" ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]))
		const localMs = Date.UTC(Number(m[3]), MONTHS[m[2]], Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]))
		return localMs - offsetMinutes * 60000
	}

	const body = res.text
	const now = Date.now()
	const entries = []
	let unreadable = 0

	const itemPattern = /<item>([\s\S]*?)<\/item>/g
	let itemMatch
	while ((itemMatch = itemPattern.exec(body)) !== null) {
		const item = itemMatch[1]
		const idMatch = /\/anime\/(\d+)/.exec(readTag(item, "link"))
		const episodeMatch = /(\d+) of /.exec(readTag(item, "description"))
		const watchedAt = parseDate(readTag(item, "pubDate"))

		if (!idMatch || !episodeMatch || watchedAt === null) {
			unreadable++
			continue
		}

		const episode = Number(episodeMatch[1])
		// Episode 0 is a list change without a watched episode (for example "Plan to Watch")
		if (episode < 1 || watchedAt > now) continue

		const malId = Number(idMatch[1])
		entries.push({
			entry: {
				mal_id: malId,
				type:   "anime",
				name:   readTag(item, "title"),
				url:    "https://myanimelist.net/anime/" + malId,
			},
			increment: episode,
			date:      new Date(watchedAt).toISOString().replace(/\.\d{3}Z$/, "+00:00"),
		})
	}

	if (unreadable > 0) {
		logLine(log, "warn", "[AnimeHistory] Skipped " + unreadable + " RSS item(s) with an unknown format", {
			status: res.status,
			skipped: unreadable,
		})
	}

	// MAL sometimes answers with an error page instead of the feed, don't save an empty snapshot from that
	if (entries.length === 0) {
		alerts.failure("history", "MAL RSS feed has no watched episodes")
		logLine(
			log,
			"warn",
			"[AnimeHistory] RSS feed has no watched episodes - keeping cached data",
			errorFields({ status: res.status, error: "MAL RSS feed has no watched episodes" }),
		)
		return
	}

	const apiData = { data: entries }

	// Entries of the feed that the given snapshot does not hold yet, in the shape the summary line shows
	const newSince = (snapshot) => {
		const known = {}
		const stored = snapshot && Array.isArray(snapshot.data) ? snapshot.data : []
		for (const item of stored) {
			if (item && item.entry) known[item.entry.mal_id + "|" + item.increment] = true
		}
		const fresh = []
		for (const item of entries) {
			if (known[item.entry.mal_id + "|" + item.increment]) continue
			fresh.push({ anime_id: item.entry.mal_id, title: item.entry.name, episode: item.increment, date: item.date })
		}
		return fresh
	}

	const summarize = (message, fresh) => {
		// The totals are the entries stored after the run, the health is read after the run's alert call
		const extra = { entries: fresh, totals: { entries: entries.length }, health: healthOf(alerts, "history") }
		logLine(log, "info", message, summaryFields(counted.stats, Date.now() - startedAt, fresh.length, 0, extra, null))
	}

	//Find the latest created record
	const latest = $app.findRecordsByFilter(
		"anime_history",                              // collection
		"",                                           // filter
		"-created",                                   // sort
		1,                                            // limit
		0,                                            // offset
	)[0]

	if (latest !== undefined) {
		// Normalize both objects with sorted keys (recursively)
		const sortKeys = (obj) => {
			if (Array.isArray(obj)) {
				return obj.map(sortKeys);
			}
			if (obj !== null && typeof obj === 'object') {
				return Object.keys(obj).sort().reduce((result, key) => {
					result[key] = sortKeys(obj[key]);
					return result;
				}, {});
			}
			return obj;
		};

		const normalizedDbData = JSON.stringify(sortKeys(readJson(latest, "data", null)));
		const normalizedApiData = JSON.stringify(sortKeys(apiData));

		if (normalizedDbData === normalizedApiData) {
			alerts.success("history")
			summarize("[AnimeHistory] no new entries", [])
			return
		}
	}

	const record = new Record($app.findCollectionByNameOrId("anime_history"))
	record.set("data", apiData)
	$app.save(record)

	alerts.success("history")

	// Built after the save and the alert, so a throw only costs the log fields.
	// A feed that only reordered or lost entries is still saved, but has nothing new to name.
	const fresh = safeFields(() => newSince(latest === undefined ? null : readJson(latest, "data", null)), [])
	summarize(fresh.length > 0 ? "[AnimeHistory] saved " + fresh.length + " new entries" : "[AnimeHistory] no new entries", fresh)
})
