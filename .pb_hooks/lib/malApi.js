const { MAL_API_BASE, REQUEST_GAP_MS } = require("./config.js")
const { requestJson } = require("./request.js")

const NO_CLIENT_ID = "MAL_CLIENT_ID is not set"
const CAST_FIELDS = "role,first_name,last_name,alternative_name,name_ja,main_picture,num_favorites,biography"

// The client id only travels in this header, never in a URL or a log line.
function malRequest(deps, url) {
	const clientId = deps.env("MAL_CLIENT_ID")
	if (!clientId) return { ok: false, status: 0, json: null, text: "", error: NO_CLIENT_ID }
	return requestJson(deps, url, { headers: { "X-MAL-CLIENT-ID": clientId } })
}

function fetchAnimeDetails(deps, animeId) {
	const res = malRequest(deps, MAL_API_BASE + "/anime/" + animeId + "?fields=related_anime,videos")
	return { ok: res.ok, status: res.status, error: res.error, details: res.ok ? res.json : null }
}

function fetchCast(deps, animeId) {
	let url = MAL_API_BASE + "/anime/" + animeId + "/characters?limit=500&fields=" + CAST_FIELDS
	const cast = []
	let first = true
	while (url) {
		if (!first) deps.sleep(REQUEST_GAP_MS)
		first = false
		const res = malRequest(deps, url)
		if (!res.ok) return { ok: false, status: res.status, error: res.error, cast: [] }
		const entries = res.json && Array.isArray(res.json.data) ? res.json.data : []
		for (const entry of entries) cast.push(entry)
		url = res.json && res.json.paging && res.json.paging.next ? res.json.paging.next : ""
	}
	return { ok: true, status: 200, error: "", cast: cast }
}

function fetchManga(deps, mangaId) {
	const res = malRequest(deps, MAL_API_BASE + "/manga/" + mangaId + "?fields=main_picture")
	if (!res.ok) return { ok: false, status: res.status, error: res.error, manga: null }
	const body = res.json || {}
	return {
		ok: true,
		status: res.status,
		error: "",
		manga: { id: body.id, title: body.title, main_picture: body.main_picture || null },
	}
}

module.exports = { fetchAnimeDetails, fetchCast, fetchManga }
