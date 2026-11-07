const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { buildCharacterData, mergeVoices } =require("../../.pb_hooks/lib/characters.js");

const cast = JSON.parse(
	fs.readFileSync(path.join(__dirname, "..", "fixtures", "mal-api", "anime-61987-characters.json"), "utf8"),
);
const maomao = cast.data[0].node;

test("buildCharacterData maps a MAL cast node", () => {
	const data = buildCharacterData(maomao, null);
	assert.strictEqual(data.mal_id, 155904);
	assert.strictEqual(data.url, "https://myanimelist.net/character/155904");
	assert.strictEqual(data.name, "Maomao");
	assert.strictEqual(data.name_kanji, "猫猫");
	assert.deepStrictEqual(data.nicknames, ["Xiaomao"]);
	assert.strictEqual(data.favorites, 26978);
	assert.strictEqual(data.images.jpg.image_url, "https://cdn.myanimelist.net/images/characters/16/371204.jpg");
	assert.strictEqual(data.images.webp.image_url, data.images.jpg.image_url);
	assert.strictEqual(data.images.webp.small_image_url, data.images.jpg.image_url);
	assert.ok(data.about.startsWith("Age: 17"));
	assert.deepStrictEqual(data.voices, []);
});

test("buildCharacterData keeps previous voices", () => {
	const voices = [{ person: { mal_id: 1 }, language: "Japanese" }];
	const data = buildCharacterData(maomao, { voices });
	assert.deepStrictEqual(data.voices, voices);
});

test("buildCharacterData handles an empty biography", () => {
	const data = buildCharacterData({ ...maomao, biography: "" }, null);
	assert.strictEqual(data.about, null);
});

test("buildCharacterData joins first and last name and splits nicknames", () => {
	const data = buildCharacterData(
		{ id: 7, first_name: "Jinshi", last_name: "Lee", alternative_name: "A, B", main_picture: { medium: "m" } },
		null,
	);
	assert.strictEqual(data.name, "Jinshi Lee");
	assert.strictEqual(data.name_kanji, null);
	assert.deepStrictEqual(data.nicknames, ["A", "B"]);
	assert.strictEqual(data.favorites, 0);
});

test("mergeVoices dedupes and orders voice actors", () => {
	const jp = { mal_id: 1, name: "Ono, Daisuke", language: "Japanese", url: "https://myanimelist.net/people/1/x", image_url: "jp.jpg" };
	const en = { mal_id: 2, name: "Smith, Ann", language: "English", url: "https://myanimelist.net/people/2/x", image_url: "en.jpg" };
	const fr = { mal_id: 3, name: "Dupont, Luc", language: "French", url: "https://myanimelist.net/people/3/x", image_url: "fr.jpg" };
	const merged = mergeVoices({ 10: [fr, jp], 20: [jp, en] });
	assert.deepStrictEqual(
		merged.map((v) => v.language),
		["Japanese", "English", "French"],
	);
	assert.deepStrictEqual(merged[0], {
		person: { mal_id: 1, url: "https://myanimelist.net/people/1/x", images: { jpg: { image_url: "jp.jpg" } }, name: "Ono, Daisuke" },
		language: "Japanese",
	});
});
