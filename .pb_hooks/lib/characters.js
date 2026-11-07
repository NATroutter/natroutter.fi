// Builds the anime_characters.data JSON from a MAL cast node. Importer: animeCastSync.pb.js.
// The property names match AnimeCharacterFull in types/animeData.ts, which the character dialog reads.
// Pure helper: no PocketBase globals and no clock.

const { bbcodeToText } = require("./malText.js");

function buildCharacterData(node, previousData) {
	const picture = node.main_picture && node.main_picture.medium ? node.main_picture.medium : "";
	const nicknames = node.alternative_name ? String(node.alternative_name).split(", ") : [];
	const first = node.first_name || "";
	const last = node.last_name || "";
	return {
		mal_id: node.id,
		url: "https://myanimelist.net/character/" + node.id,
		name: (first + " " + last).trim(),
		name_kanji: node.name_ja || null,
		nicknames: nicknames,
		favorites: node.num_favorites || 0,
		about: bbcodeToText(node.biography),
		images: {
			jpg: { image_url: picture },
			webp: { image_url: picture, small_image_url: picture },
		},
		voices: previousData && Array.isArray(previousData.voices) ? previousData.voices : [],
	};
}

// Merges the voice actors of every show a character appears in.
// Input is voices_by_anime (anime id to the page voice actors), output is the UI shape of AnimeVoiceActor.
// Deduplicated on mal_id plus language, Japanese first, English second, then by language and name.
function languageRank(language) {
	if (language === "Japanese") return 0;
	if (language === "English") return 1;
	return 2;
}

function compareText(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

function mergeVoices(voicesByAnime) {
	const seen = {};
	const merged = [];
	const animeIds = Object.keys(voicesByAnime || {});
	for (let i = 0; i < animeIds.length; i++) {
		const actors = voicesByAnime[animeIds[i]];
		if (!Array.isArray(actors)) continue;
		for (let j = 0; j < actors.length; j++) {
			const actor = actors[j];
			const key = actor.mal_id + "|" + actor.language;
			if (seen[key]) continue;
			seen[key] = true;
			merged.push({
				person: {
					mal_id: actor.mal_id,
					url: actor.url,
					images: { jpg: { image_url: actor.image_url } },
					name: actor.name,
				},
				language: actor.language,
			});
		}
	}
	merged.sort((a, b) => {
		const rank = languageRank(a.language) - languageRank(b.language);
		if (rank !== 0) return rank;
		const language = compareText(a.language, b.language);
		if (language !== 0) return language;
		return compareText(a.person.name, b.person.name);
	});
	return merged;
}

module.exports = { buildCharacterData, mergeVoices };
