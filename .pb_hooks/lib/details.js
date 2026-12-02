// Builds the normalized `details` object (trailer and relation cards) from MAL data.

function youtubeIdFromUrl(url) {
	const text = String(url || "")
	const patterns = [
		/^https?:\/\/youtu\.be\/([A-Za-z0-9_-]+)/,
		/^https?:\/\/(?:www\.|m\.)?youtube\.com\/watch\?(?:[^#]*&)?v=([A-Za-z0-9_-]+)/,
		/^https?:\/\/(?:www\.)?youtube\.com\/embed\/([A-Za-z0-9_-]+)/,
	]
	for (let i = 0; i < patterns.length; i++) {
		const match = patterns[i].exec(text)
		if (match) return match[1]
	}
	return null
}

function imageOf(item) {
	const picture = item && item.main_picture
	if (!picture) return null
	return picture.large || picture.medium || null
}

function findPreviousManga(previous, malId) {
	const list = previous && Array.isArray(previous.relations) ? previous.relations : []
	for (let i = 0; i < list.length; i++) {
		if (list[i].type === "manga" && list[i].mal_id === malId) return list[i]
	}
	return null
}

function buildDetails(input) {
	const malDetails = input.malDetails || {}
	const mangaById = input.mangaById || {}
	const previous = input.previous || null

	let trailer = null
	const videos = Array.isArray(malDetails.videos) ? malDetails.videos : []
	for (let i = 0; i < videos.length && !trailer; i++) {
		trailer = youtubeIdFromUrl(videos[i] && videos[i].url)
	}

	const relations = []
	const related = Array.isArray(malDetails.related_anime) ? malDetails.related_anime : []
	for (let i = 0; i < related.length; i++) {
		const node = related[i] && related[i].node
		if (!node || node.id === null || node.id === undefined) continue
		relations.push({
			relation: related[i].relation_type_formatted || related[i].relation_type || "Other",
			type: "anime",
			mal_id: node.id,
			name: node.title,
			url: "https://myanimelist.net/anime/" + node.id,
			image_url: imageOf(node),
		})
	}

	if (input.mangaRelations === null || input.mangaRelations === undefined) {
		const old = previous && Array.isArray(previous.relations) ? previous.relations : []
		for (let i = 0; i < old.length; i++) {
			if (old[i].type === "manga") relations.push(old[i])
		}
	} else {
		for (let i = 0; i < input.mangaRelations.length; i++) {
			const entry = input.mangaRelations[i]
			const manga = mangaById[entry.mal_id]
			if (manga) {
				relations.push({
					relation: entry.relation,
					type: "manga",
					mal_id: entry.mal_id,
					name: manga.title,
					url: "https://myanimelist.net/manga/" + entry.mal_id,
					image_url: imageOf(manga),
				})
				continue
			}
			const kept = findPreviousManga(previous, entry.mal_id)
			if (kept) relations.push(kept)
		}
	}

	return { trailer_youtube_id: trailer, relations: relations }
}

module.exports = { youtubeIdFromUrl, buildDetails }
