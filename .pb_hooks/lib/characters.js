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

module.exports = { buildCharacterData };
