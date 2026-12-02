const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

const { youtubeIdFromUrl, buildDetails } = require("../../.pb_hooks/lib/details.js");

function fixture(name) {
	return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "mal-api", name), "utf8"));
}

const malDetails = fixture("anime-61987-details.json");
const manga = fixture("manga-86769.json");
const mangaRelations = [
	{ mal_id: 86769, relation: "Adaptation" },
	{ mal_id: 107562, relation: "Alternative Version" },
];

const previousManga = {
	relation: "Alternative Version",
	type: "manga",
	mal_id: 107562,
	name: "Old Title",
	url: "https://myanimelist.net/manga/107562",
	image_url: "https://cdn.myanimelist.net/images/manga/1/1l.jpg",
};

test("youtubeIdFromUrl reads the common YouTube forms", () => {
	assert.equal(youtubeIdFromUrl("https://youtu.be/YvNvvUeCztE"), "YvNvvUeCztE");
	assert.equal(youtubeIdFromUrl("https://www.youtube.com/watch?v=YvNvvUeCztE"), "YvNvvUeCztE");
	assert.equal(youtubeIdFromUrl("https://www.youtube.com/embed/YvNvvUeCztE"), "YvNvvUeCztE");
	assert.equal(youtubeIdFromUrl("https://vimeo.com/1"), null);
});

test("buildDetails builds trailer and relations", () => {
	const details = buildDetails({
		malDetails,
		mangaRelations,
		mangaById: { 86769: manga, 107562: { id: 107562, title: "Other", main_picture: { medium: "https://x/m.jpg" } } },
		previous: null,
	});
	assert.equal(details.trailer_youtube_id, "YvNvvUeCztE");
	const anime = details.relations.filter((r) => r.type === "anime");
	assert.equal(anime.length, 5);
	assert.deepStrictEqual(anime[0], {
		relation: "Prequel",
		type: "anime",
		mal_id: 58514,
		name: "Kusuriya no Hitorigoto 2nd Season",
		url: "https://myanimelist.net/anime/58514",
		image_url: "https://cdn.myanimelist.net/images/anime/1025/147458l.webp",
	});
	assert.deepStrictEqual(
		details.relations.find((r) => r.mal_id === 86769),
		{
			relation: "Adaptation",
			type: "manga",
			mal_id: 86769,
			name: "Kusuriya no Hitorigoto",
			url: "https://myanimelist.net/manga/86769",
			image_url: "https://cdn.myanimelist.net/images/manga/2/176943l.jpg",
		},
	);
	assert.equal(details.relations.find((r) => r.mal_id === 107562).image_url, "https://x/m.jpg");
});

test("buildDetails skips a manga MAL could not load", () => {
	const details = buildDetails({ malDetails, mangaRelations, mangaById: { 86769: manga }, previous: null });
	assert.equal(
		details.relations.some((r) => r.mal_id === 107562),
		false,
	);
	assert.equal(
		details.relations.some((r) => r.mal_id === 86769),
		true,
	);
});

test("buildDetails keeps the previous entry for a manga MAL could not load", () => {
	const details = buildDetails({
		malDetails,
		mangaRelations,
		mangaById: { 86769: manga },
		previous: { trailer_youtube_id: null, relations: [previousManga] },
	});
	assert.deepStrictEqual(
		details.relations.find((r) => r.mal_id === 107562),
		previousManga,
	);
});

test("buildDetails keeps previous manga relations when AniList failed", () => {
	const other = { ...previousManga, mal_id: 5, url: "https://myanimelist.net/manga/5" };
	const previous = {
		trailer_youtube_id: null,
		relations: [
			{
				relation: "Sequel",
				type: "anime",
				mal_id: 1,
				name: "Gone",
				url: "https://myanimelist.net/anime/1",
				image_url: null,
			},
			previousManga,
			other,
		],
	};
	const details = buildDetails({ malDetails, mangaRelations: null, mangaById: {}, previous });
	assert.deepStrictEqual(
		details.relations.filter((r) => r.type === "manga"),
		[previousManga, other],
	);
	assert.equal(details.relations.filter((r) => r.type === "anime").length, 5);
	assert.equal(
		details.relations.some((r) => r.mal_id === 1),
		false,
	);
});

test("buildDetails has no trailer without YouTube videos", () => {
	const details = buildDetails({
		malDetails: { ...malDetails, videos: [] },
		mangaRelations: [],
		mangaById: {},
		previous: null,
	});
	assert.equal(details.trailer_youtube_id, null);
});

test("buildDetails tolerates missing related_anime, videos and pictures", () => {
	const details = buildDetails({
		malDetails: { id: 1, related_anime: [{ node: { id: 2, title: "No Pic" }, relation_type_formatted: "Other" }] },
		mangaRelations: [{ mal_id: 3, relation: "Adaptation" }],
		mangaById: { 3: { id: 3, title: "Bare" } },
		previous: null,
	});
	assert.equal(details.trailer_youtube_id, null);
	assert.equal(details.relations[0].image_url, null);
	assert.equal(details.relations[1].image_url, null);
	assert.deepStrictEqual(buildDetails({ malDetails: {}, mangaRelations: [], mangaById: {}, previous: null }), {
		trailer_youtube_id: null,
		relations: [],
	});
});

test("buildDetails skips null and id-less related_anime entries", () => {
	const good = { node: { id: 2, title: "Kept" }, relation_type_formatted: "Sequel" };
	const details = buildDetails({
		malDetails: {
			id: 1,
			related_anime: [null, { node: { title: "No id" } }, { relation_type_formatted: "Other" }, good],
		},
		mangaRelations: [],
		mangaById: {},
		previous: null,
	});
	assert.deepStrictEqual(
		details.relations.map((r) => r.mal_id),
		[2],
	);
});

test("buildDetails names a relation by relation_type and then Other when the formatted name is missing", () => {
	const details = buildDetails({
		malDetails: {
			id: 1,
			related_anime: [
				{ node: { id: 2, title: "A" }, relation_type: "side_story" },
				{ node: { id: 3, title: "B" } },
				{ node: { id: 4, title: "C" }, relation_type_formatted: "", relation_type: "" },
			],
		},
		mangaRelations: [],
		mangaById: {},
		previous: null,
	});
	assert.deepStrictEqual(
		details.relations.map((r) => r.relation),
		["side_story", "Other", "Other"],
	);
});
