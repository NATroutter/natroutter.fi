const { decodeEntities } = require("./malText.js")

const MAL_ORIGIN = "https://myanimelist.net"

// Removes the "/r/42x62" resize segment and the "?s=..." signature, which gives the original image.
function fullSizeImage(url) {
	if (url === null || url === undefined || url === "") return null
	return String(url).replace(/\/r\/\d+x\d+\//, "/").replace(/[?][\s\S]*$/, "")
}

function firstMatch(text, regex) {
	const match = regex.exec(text)
	return match ? match[1] : null
}

function cleanText(raw) {
	return decodeEntities(String(raw)).replace(/\s+/g, " ").trim()
}

function parseVoiceActor(row) {
	const link = /<a[^>]*href="(https:\/\/myanimelist\.net\/people\/(\d+)\/[^"]*)"[^>]*>([^<]*)<\/a>/.exec(row)
	if (!link) return null
	const language = firstMatch(row, /js-anime-character-language[^>]*>([^<]*)</)
	return {
		mal_id: parseInt(link[2], 10),
		name: cleanText(link[3]),
		language: language === null ? "" : cleanText(language),
		url: link[1],
		image_url: fullSizeImage(firstMatch(row, /data-src="([^"]*)"/)),
	}
}

function parseCharacter(chunk) {
	const link = /href="https:\/\/myanimelist\.net\/character\/(\d+)\//.exec(chunk)
	if (!link) return null
	const roleText = cleanText(firstMatch(chunk, /js-chara-roll-and-name[^>]*>([^<]*)</) || "")
	const favoritesText = cleanText(firstMatch(chunk, /js-anime-character-favorites[^>]*>([^<]*)</) || "")
	const favorites = parseInt(favoritesText.replace(/,/g, ""), 10)
	const voiceActors = []
	const rows = chunk.split("js-anime-character-va-lang").slice(1)
	for (let i = 0; i < rows.length; i++) {
		const actor = parseVoiceActor(rows[i])
		if (actor) voiceActors.push(actor)
	}
	return {
		mal_id: parseInt(link[1], 10),
		role: roleText.indexOf("m_") === 0 ? "Main" : "Supporting",
		favorites: isNaN(favorites) ? 0 : favorites,
		voice_actors: voiceActors,
	}
}

function parseCharactersPage(html) {
	const chunks = String(html).split("js-anime-character-table").slice(1)
	const characters = []
	let dubbed = false
	for (let i = 0; i < chunks.length; i++) {
		const character = parseCharacter(chunks[i])
		if (!character) continue
		characters.push(character)
		for (let j = 0; j < character.voice_actors.length; j++) {
			if (character.voice_actors[j].language === "English") dubbed = true
		}
	}
	return { characters: characters, dubbed: dubbed }
}

// The part of the page that belongs to one favorites section, up to the next section.
function sectionHtml(html, id, otherId) {
	const start = html.indexOf('id="' + id + '"')
	if (start === -1) return ""
	const rest = html.slice(start + 1)
	const next = rest.indexOf('id="' + otherId + '"')
	return next === -1 ? rest : rest.slice(0, next)
}

function eachFavorite(section, callback) {
	const regex = /<li\b([^>]*class="[^"]*\bbtn-fav\b[^"]*"[^>]*)>([\s\S]*?)<\/li>/g
	let match = regex.exec(section)
	while (match !== null) {
		callback(match[1], match[2])
		match = regex.exec(section)
	}
}

function favoriteBase(liAttributes, body, kind) {
	const link = new RegExp('href="((?:' + MAL_ORIGIN + ")?/" + kind + '/(\\d+)/[^"]*)"').exec(body)
	if (!link) return null
	const title = firstMatch(liAttributes, /title="([^"]*)"/)
	const url = link[1].indexOf("/") === 0 ? MAL_ORIGIN + link[1] : link[1]
	return {
		mal_id: parseInt(link[2], 10),
		url: url,
		name: title === null ? "" : cleanText(title),
		image: fullSizeImage(firstMatch(body, /data-src="([^"]*)"/)) || "",
	}
}

function parseAnimeFavorites(section) {
	const anime = []
	eachFavorite(section, (liAttributes, body) => {
		const base = favoriteBase(liAttributes, body, "anime")
		if (!base) return
		const users = cleanText(firstMatch(body, /<span class="users">([^<]*)<\/span>/) || "")
		const parts = users.split("·")
		const year = parseInt(parts[1], 10)
		anime.push({
			mal_id: base.mal_id,
			url: base.url,
			images: {
				jpg: { image_url: base.image, small_image_url: base.image, large_image_url: base.image },
				webp: { image_url: base.image, small_image_url: base.image, large_image_url: base.image },
			},
			title: base.name,
			type: parts[0].trim(),
			start_year: isNaN(year) ? 0 : year,
		})
	})
	return anime
}

function parseCharacterFavorites(section) {
	const characters = []
	eachFavorite(section, (liAttributes, body) => {
		const base = favoriteBase(liAttributes, body, "character")
		if (!base) return
		characters.push({
			mal_id: base.mal_id,
			url: base.url,
			images: {
				jpg: { image_url: base.image },
				webp: { image_url: base.image, small_image_url: base.image },
			},
			name: base.name,
		})
	})
	return characters
}

// Each list is null when its section marker is missing, so the caller can tell a changed layout from an empty list.
// Returns null when both markers are missing.
function parseProfileFavorites(html) {
	const page = String(html)
	const hasAnime = page.indexOf('id="anime_favorites"') !== -1
	const hasCharacters = page.indexOf('id="character_favorites"') !== -1
	if (!hasAnime && !hasCharacters) return null
	return {
		anime: hasAnime ? parseAnimeFavorites(sectionHtml(page, "anime_favorites", "character_favorites")) : null,
		characters: hasCharacters
			? parseCharacterFavorites(sectionHtml(page, "character_favorites", "anime_favorites"))
			: null,
	}
}

module.exports = { fullSizeImage, parseCharactersPage, parseProfileFavorites }
