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

function fetchMangaRelations(deps, animeId) {
	const res = requestJson(deps, ANILIST_URL, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify({ query: RELATIONS_QUERY, variables: { id: animeId } }),
	})
	if (!res.ok) return { ok: false, status: res.status, error: res.error, relations: [] }

	const media = res.json && res.json.data ? res.json.data.Media : null
	if (!media || !media.relations || !Array.isArray(media.relations.edges)) {
		return { ok: false, status: res.status, error: "AniList returned no media", relations: [] }
	}

	const relations = []
	for (const edge of media.relations.edges) {
		const node = edge && edge.node
		if (!node || node.type !== "MANGA" || node.idMal === null || node.idMal === undefined) continue
		relations.push({ mal_id: node.idMal, relation: relationName(edge.relationType) })
	}
	return { ok: true, status: res.status, error: "", relations: relations }
}

module.exports = { ANILIST_RELATION_NAMES, fetchMangaRelations }
