// Temporary reachability probe for the MyAnimeList pages the anime sync will depend on.
// It logs the status code, body size and whether a known marker is present, so the owner can check
// from PocketBase Logs that the server can reach MAL and is not served a block page.
cronAdd("MAL Probe", "*/15 * * * *", () => {
	const config = require(`${__hooks}/lib/config.js`)
	const log = $app.logger()

	const targets = [
		{ name: "rss", url: config.MAL_WEB_BASE + "/rss.php?type=rwe&u=" + config.MAL_USERNAME, marker: "<item>" },
		{ name: "characters", url: config.MAL_WEB_BASE + "/anime/61987/x/characters", marker: "js-anime-character-table" },
		{ name: "profile", url: config.MAL_WEB_BASE + "/profile/" + config.MAL_USERNAME, marker: "id=\"anime_favorites\"" },
	]

	for (let i = 0; i < targets.length; i++) {
		const target = targets[i]
		if (i > 0) sleep(config.REQUEST_GAP_MS)

		let res
		try {
			res = $http.send({
				url:     target.url,
				method:  "GET",
				headers: {"user-agent": config.USER_AGENT},
				timeout: 30, // in seconds
			})
		} catch (err) {
			log.error("[MalProbe] " + target.name + " error=" + err)
			continue
		}

		const text = toString(res.body)
		const found = text.indexOf(target.marker) !== -1
		const line = "[MalProbe] " + target.name + " status=" + res.statusCode + " bytes=" + res.body.length + " marker=" + (found ? "found" : "missing")
		if (found) log.info(line)
		else log.warn(line)
	}
})
