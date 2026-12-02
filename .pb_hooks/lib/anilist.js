const { ANILIST_URL } = require("./config.js")
const { requestJson } = require("./request.js")

const ANILIST_RELATION_NAMES = {
	ADAPTATION: "Adaptation",
	SOURCE: "Adaptation",
	ALTERNATIVE: "Alternative Version",
	SPIN_OFF: "Spin-Off",
	SIDE_STORY: "Side Story",
	CHARACTER: "Character",
	SUMMARY: "Summary",
	PARENT: "Parent Story",
	PREQUEL: "Prequel",
	SEQUEL: "Sequel",
}

const RELATIONS_QUERY = `query ($id: Int) {
  Media(idMal: $id, type: ANIME) {
    relations { edges { relationType node { type idMal } } }
  }
}`

function relationName(relationType) {
	return Object.prototype.hasOwnProperty.call(ANILIST_RELATION_NAMES, relationType) ? ANILIST_RELATION_NAMES[relationType] : "Other"
}

// missing is true when AniList has no entry for the show (a 404 or a null Media). That is not a source failure.
// Network errors, other error statuses and malformed bodies are failures with missing false.
function fetchMangaRelations(deps, animeId) {
	const res = requestJson(deps, ANILIST_URL, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify({ query: RELATIONS_QUERY, variables: { id: animeId } }),
	})
	const failed = (error) => ({ ok: false, missing: false, status: res.status, error: error, relations: [] })
	const missing = { ok: false, missing: true, status: res.status, error: "AniList has no entry for this show", relations: [] }
	if (res.status === 404) return missing
	if (!res.ok) return failed(res.error)

	const data = res.json && typeof res.json === "object" ? res.json.data : undefined
	if (!data || data.Media === undefined) return failed("AniList response has no Media")
	if (data.Media === null) return missing
	const media = data.Media
	if (!media.relations || !Array.isArray(media.relations.edges)) return failed("AniList response has no relation list")

	const relations = []
	for (const edge of media.relations.edges) {
		const node = edge && edge.node
		if (!node || node.type !== "MANGA" || node.idMal === null || node.idMal === undefined) continue
		relations.push({ mal_id: node.idMal, relation: relationName(edge.relationType) })
	}
	return { ok: true, missing: false, status: res.status, error: "", relations: relations }
}

module.exports = { ANILIST_RELATION_NAMES, fetchMangaRelations }
