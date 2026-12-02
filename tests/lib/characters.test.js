const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { buildCharacterData, mergeVoices } = require("../../.pb_hooks/lib/characters.js");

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
	const jp = {
		mal_id: 1,
		name: "Ono, Daisuke",
		language: "Japanese",
		url: "https://myanimelist.net/people/1/x",
		image_url: "jp.jpg",
	};
	const en = {
		mal_id: 2,
		name: "Smith, Ann",
		language: "English",
		url: "https://myanimelist.net/people/2/x",
		image_url: "en.jpg",
	};
	const fr = {
		mal_id: 3,
		name: "Dupont, Luc",
		language: "French",
		url: "https://myanimelist.net/people/3/x",
		image_url: "fr.jpg",
	};
	const merged = mergeVoices({ 10: [fr, jp], 20: [jp, en] });
	assert.deepStrictEqual(
		merged.map((v) => v.language),
		["Japanese", "English", "French"],
	);
	assert.deepStrictEqual(merged[0], {
		person: {
			mal_id: 1,
			url: "https://myanimelist.net/people/1/x",
			images: { jpg: { image_url: "jp.jpg" } },
			name: "Ono, Daisuke",
		},
		language: "Japanese",
	});
});

const QUESTION_MARK = "https://cdn.myanimelist.net/images/questionmark_23.gif";

test("buildCharacterData uses the MAL question mark image for a character without a picture", () => {
	for (const picture of [null, {}, { medium: "" }]) {
		const data = buildCharacterData({ id: 7, first_name: "No", main_picture: picture, biography: "" }, null);
		assert.strictEqual(data.images.jpg.image_url, QUESTION_MARK);
		assert.strictEqual(data.images.webp.image_url, QUESTION_MARK);
		assert.strictEqual(data.images.webp.small_image_url, QUESTION_MARK);
	}
	const fresh = buildCharacterData({ id: 7, first_name: "No" }, null);
	assert.strictEqual(fresh.images.jpg.image_url, QUESTION_MARK);
	assert.strictEqual(fresh.about, null);
});

test("buildCharacterData keeps the previous about and image when MAL leaves those keys out", () => {
	const previous = buildCharacterData(maomao, null);
	const bare = { id: maomao.id, first_name: "Maomao", num_favorites: 5 };
	const data = buildCharacterData(bare, previous);
	assert.strictEqual(data.about, previous.about);
	assert.deepStrictEqual(data.images, previous.images);
	assert.strictEqual(data.favorites, 5);
});

test("buildCharacterData replaces the previous about and image when MAL sends empty values", () => {
	const previous = buildCharacterData(maomao, null);
	const data = buildCharacterData({ id: maomao.id, first_name: "Maomao", biography: "", main_picture: null }, previous);
	assert.strictEqual(data.about, null);
	assert.strictEqual(data.images.jpg.image_url, QUESTION_MARK);
});

test("buildCharacterData does not keep an empty previous image", () => {
	const previous = { images: { jpg: { image_url: "" }, webp: { image_url: "", small_image_url: "" } } };
	const data = buildCharacterData({ id: 7, first_name: "No" }, previous);
	assert.strictEqual(data.images.jpg.image_url, QUESTION_MARK);
});
