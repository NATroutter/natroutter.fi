const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { fullSizeImage, parseCharactersPage, parseProfileFavorites } = require("../../.pb_hooks/lib/malHtml.js");

const FIXTURES = path.join(__dirname, "..", "fixtures", "mal");
const charactersHtml = fs.readFileSync(path.join(FIXTURES, "anime-61987-characters.html"), "utf8");
const profileHtml = fs.readFileSync(path.join(FIXTURES, "profile-favorites.html"), "utf8");

function findCharacter(parsed, id) {
	return parsed.characters.find((c) => c.mal_id === id);
}

test("fullSizeImage strips the resize segment and query", () => {
	assert.equal(
		fullSizeImage(
			"https://cdn.myanimelist.net/r/42x62/images/voiceactors/1/74450.jpg?s=8efe7c028c8547dd8019df63efcf542c",
		),
		"https://cdn.myanimelist.net/images/voiceactors/1/74450.jpg",
	);
	assert.equal(fullSizeImage(null), null);
	assert.equal(fullSizeImage(undefined), null);
});

test("parseCharactersPage reads every character", () => {
	const parsed = parseCharactersPage(charactersHtml);
	assert.equal(parsed.characters.length, 32);
	const actors = parsed.characters.reduce((sum, c) => sum + c.voice_actors.length, 0);
	assert.equal(actors, 118);
	assert.equal(parsed.dubbed, true);
});

test("parseCharactersPage reads Jinshi", () => {
	const jinshi = findCharacter(parseCharactersPage(charactersHtml), 156096);
	assert.equal(jinshi.role, "Main");
	assert.equal(jinshi.favorites, 3371);
	assert.equal(jinshi.voice_actors.length, 5);
	assert.deepStrictEqual(jinshi.voice_actors[0], {
		mal_id: 48047,
		name: "Ootsuka, Takeo",
		language: "Japanese",
		url: "https://myanimelist.net/people/48047/Takeo_Ootsuka",
		image_url: "https://cdn.myanimelist.net/images/voiceactors/1/74450.jpg",
	});
});

test("parseCharactersPage keeps non-ASCII names and languages", () => {
	const parsed = parseCharactersPage(charactersHtml);
	const character = findCharacter(parsed, 155904);
	const emilie = character.voice_actors.find((v) => v.mal_id === 55402);
	assert.equal(emilie.name, "Rault, Émilie");
	assert.equal(emilie.language, "French");
	const portuguese = character.voice_actors.find((v) => v.mal_id === 55935);
	assert.equal(portuguese.language, "Portuguese (BR)");

	const minor = findCharacter(parsed, 178866);
	assert.equal(minor.role, "Supporting");
	assert.equal(minor.favorites, 4);
});

test("parseCharactersPage marks a show without English actors as not dubbed", () => {
	const noEnglish = charactersHtml.replace(/>\s*English\s*</g, ">Japanese<");
	assert.equal(parseCharactersPage(noEnglish).dubbed, false);
	assert.equal(parseCharactersPage(noEnglish).characters.length, 32);
});

test("parseCharactersPage returns no characters for a captcha page", () => {
	assert.deepStrictEqual(parseCharactersPage("<html><body>Too Many Requests</body></html>"), {
		characters: [],
		dubbed: false,
	});
});

test("parseProfileFavorites reads anime favorites", () => {
	const favorites = parseProfileFavorites(profileHtml);
	assert.equal(favorites.anime.length, 8);
	const F = "https://cdn.myanimelist.net/images/anime/1286/99889.jpg";
	assert.deepStrictEqual(favorites.anime[0], {
		mal_id: 38000,
		url: "https://myanimelist.net/anime/38000/Kimetsu_no_Yaiba",
		title: "Kimetsu no Yaiba",
		type: "TV",
		start_year: 2019,
		images: {
			jpg: { image_url: F, small_image_url: F, large_image_url: F },
			webp: { image_url: F, small_image_url: F, large_image_url: F },
		},
	});
});

test("parseProfileFavorites reads character favorites", () => {
	const favorites = parseProfileFavorites(profileHtml);
	assert.equal(favorites.characters.length, 4);
	assert.deepStrictEqual(
		favorites.characters.map((c) => c.name),
		["Kamado, Nezuko", "Kagemori, Michiru", "Raphtalia", "Misaka, Mikoto"],
	);
	const first = favorites.characters[0];
	assert.equal(first.mal_id, 146157);
	assert.equal(first.url, "https://myanimelist.net/character/146157/Nezuko_Kamado");
	assert.equal(first.images.jpg.image_url, "https://cdn.myanimelist.net/images/characters/2/378254.jpg");
	assert.equal(first.images.webp.image_url, "https://cdn.myanimelist.net/images/characters/2/378254.jpg");
	assert.equal(first.images.webp.small_image_url, "https://cdn.myanimelist.net/images/characters/2/378254.jpg");
});

test("parseProfileFavorites returns null for a page without favorites sections", () => {
	assert.equal(parseProfileFavorites("<html><body>Too Many Requests</body></html>"), null);
});

test("parseProfileFavorites reports a missing section as null and still reads the other one", () => {
	const full = parseProfileFavorites(profileHtml);
	const noAnime = parseProfileFavorites(profileHtml.replace('id="anime_favorites"', 'id="anime_favs"'));
	assert.equal(noAnime.anime, null);
	assert.deepStrictEqual(noAnime.characters, full.characters);
	const noCharacters = parseProfileFavorites(profileHtml.replace('id="character_favorites"', 'id="character_favs"'));
	assert.equal(noCharacters.characters, null);
	assert.deepStrictEqual(noCharacters.anime, full.anime);
});
