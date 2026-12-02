const { test } = require("node:test");
const assert = require("node:assert");
const { respond } = require("../helpers/pbHarness");
const { USER_AGENT } = require("../../.pb_hooks/lib/config.js");
const { requestJson, requestText } = require("../../.pb_hooks/lib/request.js");
const { fetchAnimeDetails, fetchCast, fetchManga } = require("../../.pb_hooks/lib/malApi.js");
const { fetchMangaRelations } = require("../../.pb_hooks/lib/anilist.js");
const detailsFixture = require("../fixtures/mal-api/anime-61987-details.json");
const castFixture = require("../fixtures/mal-api/anime-61987-characters.json");
const mangaFixture = require("../fixtures/mal-api/manga-86769.json");
const relationsFixture = require("../fixtures/anilist/anime-61987-relations.json");

function makeDeps(responses, envValues) {
	const calls = [];
	const sleeps = [];
	const queue = Array.isArray(responses) ? responses.slice() : [responses];
	const environment = envValues || { MAL_CLIENT_ID: "test-key" };
	const deps = {
		http: {
			send(opts) {
				calls.push(JSON.parse(JSON.stringify(opts)));
				const next = queue.length > 1 ? queue.shift() : queue[0];
				if (next instanceof Error) throw next;
				return next;
			},
		},
		env: (name) => (name in environment ? environment[name] : ""),
		sleep: (ms) => sleeps.push(ms),
		bodyText: (res) => Buffer.from(res.body).toString("utf8"),
	};
	return { deps, calls, sleeps };
}

test("requestJson never throws", () => {
	const thrown = makeDeps(new Error("connection refused"));
	const a = requestJson(thrown.deps, "https://example.test/a");
	assert.strictEqual(a.ok, false);
	assert.strictEqual(a.status, 0);
	assert.strictEqual(a.error, "connection refused");

	const limited = makeDeps(respond(429, { message: "slow down" }));
	const b = requestJson(limited.deps, "https://example.test/b");
	assert.strictEqual(b.ok, false);
	assert.strictEqual(b.status, 429);

	const garbage = makeDeps(respond(200, "not json"));
	const c = requestJson(garbage.deps, "https://example.test/c");
	assert.strictEqual(c.ok, false);
	assert.strictEqual(c.status, 200);
	assert.strictEqual(c.text, "not json");
});

test("requestText returns the body and sends the user agent", () => {
	const { deps, calls } = makeDeps(respond(200, "hello"));
	const result = requestText(deps, "https://example.test/t", { headers: { accept: "text/plain" } });
	assert.strictEqual(result.ok, true);
	assert.strictEqual(result.text, "hello");
	assert.strictEqual(calls[0].headers["user-agent"], USER_AGENT);
	assert.strictEqual(calls[0].headers.accept, "text/plain");
});

test("fetchAnimeDetails sends the MAL key and the user agent", () => {
	const { deps, calls } = makeDeps(respond(200, detailsFixture));
	const result = fetchAnimeDetails(deps, 61987);
	assert.strictEqual(result.ok, true);
	assert.strictEqual(calls.length, 1);
	assert.strictEqual(calls[0].url, "https://api.myanimelist.net/v2/anime/61987?fields=related_anime,videos");
	assert.strictEqual(calls[0].headers["X-MAL-CLIENT-ID"], "test-key");
	assert.strictEqual(calls[0].headers["user-agent"], USER_AGENT);
	assert.deepStrictEqual(result.details, detailsFixture);
});

test("fetchCast follows paging until the end", () => {
	const pageOne = {
		data: [
			{ node: { id: 1 }, role: "Main" },
			{ node: { id: 2 }, role: "Supporting" },
		],
		paging: { next: "https://api.myanimelist.net/v2/anime/1/characters?offset=2" },
	};
	const pageTwo = { data: [{ node: { id: 3 }, role: "Supporting" }], paging: {} };
	const { deps, calls, sleeps } = makeDeps([respond(200, pageOne), respond(200, pageTwo)]);
	const result = fetchCast(deps, 1);
	assert.strictEqual(result.ok, true);
	assert.strictEqual(result.cast.length, 3);
	assert.strictEqual(calls.length, 2);
	assert.strictEqual(calls[1].url, "https://api.myanimelist.net/v2/anime/1/characters?offset=2");
	assert.deepStrictEqual(sleeps, [1000]);
	assert.ok(calls[0].url.startsWith("https://api.myanimelist.net/v2/anime/1/characters?limit=500&fields=role,"));
});

test("fetchCast returns the fixture cast", () => {
	const { deps } = makeDeps(respond(200, castFixture));
	const result = fetchCast(deps, 61987);
	assert.strictEqual(result.ok, true);
	assert.strictEqual(result.cast.length, 32);
});

test("fetchCast reports a failed page without a partial cast", () => {
	const pageOne = {
		data: [{ node: { id: 1 }, role: "Main" }],
		paging: { next: "https://api.myanimelist.net/v2/next" },
	};
	const { deps } = makeDeps([respond(200, pageOne), respond(500, "boom")]);
	const result = fetchCast(deps, 1);
	assert.strictEqual(result.ok, false);
	assert.strictEqual(result.status, 500);
	assert.deepStrictEqual(result.cast, []);
});

test("MAL calls fail fast without a client id", () => {
	const { deps, calls } = makeDeps(respond(200, {}), { MAL_CLIENT_ID: "" });
	for (const result of [fetchAnimeDetails(deps, 1), fetchCast(deps, 1), fetchManga(deps, 1)]) {
		assert.strictEqual(result.ok, false);
		assert.strictEqual(result.status, 0);
		assert.strictEqual(result.error, "MAL_CLIENT_ID is not set");
	}
	assert.strictEqual(calls.length, 0);
});

test("fetchManga returns the manga summary", () => {
	const { deps, calls } = makeDeps(respond(200, mangaFixture));
	const result = fetchManga(deps, 86769);
	assert.strictEqual(calls[0].url, "https://api.myanimelist.net/v2/manga/86769?fields=main_picture");
	assert.strictEqual(result.ok, true);
	assert.deepStrictEqual(result.manga, {
		id: 86769,
		title: "Kusuriya no Hitorigoto",
		main_picture: mangaFixture.main_picture,
	});
});

test("fetchManga returns null manga on 404", () => {
	const { deps } = makeDeps(respond(404, { message: "not_found" }));
	const result = fetchManga(deps, 1);
	assert.strictEqual(result.ok, false);
	assert.strictEqual(result.status, 404);
	assert.strictEqual(result.manga, null);
});

test("fetchMangaRelations keeps manga with MAL ids", () => {
	const { deps, calls } = makeDeps(respond(200, relationsFixture));
	const result = fetchMangaRelations(deps, 61987);
	assert.strictEqual(result.ok, true);
	assert.deepStrictEqual(result.relations, [
		{ mal_id: 86769, relation: "Adaptation" },
		{ mal_id: 107562, relation: "Alternative Version" },
	]);
	assert.strictEqual(calls[0].url, "https://graphql.anilist.co");
	assert.strictEqual(calls[0].method, "POST");
	assert.strictEqual(calls[0].headers["content-type"], "application/json");
	assert.strictEqual(calls[0].headers["user-agent"], USER_AGENT);
	const sent = JSON.parse(calls[0].body);
	assert.deepStrictEqual(sent.variables, { id: 61987 });
	assert.ok(sent.query.includes("Media(idMal: $id, type: ANIME)"));
});

test("fetchMangaRelations skips manga without a MAL id", () => {
	const body = JSON.parse(JSON.stringify(relationsFixture));
	body.data.Media.relations.edges.push({ relationType: "SOURCE", node: { type: "MANGA", idMal: null } });
	const { deps } = makeDeps(respond(200, body));
	const result = fetchMangaRelations(deps, 61987);
	assert.deepStrictEqual(result.relations, [
		{ mal_id: 86769, relation: "Adaptation" },
		{ mal_id: 107562, relation: "Alternative Version" },
	]);
});

test("fetchMangaRelations maps unknown relation types to Other", () => {
	const body = {
		data: { Media: { relations: { edges: [{ relationType: "COMPILATION", node: { type: "MANGA", idMal: 5 } }] } } },
	};
	const { deps } = makeDeps(respond(200, body));
	assert.deepStrictEqual(fetchMangaRelations(deps, 1).relations, [{ mal_id: 5, relation: "Other" }]);
});

test("fetchMangaRelations fails when AniList has no such media", () => {
	const { deps } = makeDeps(respond(404, { data: { Media: null }, errors: [{ message: "Not Found." }] }));
	const result = fetchMangaRelations(deps, 1);
	assert.strictEqual(result.ok, false);
	assert.deepStrictEqual(result.relations, []);
});

test("fetchMangaRelations reports a 404 or a null Media as missing, not as a failure", () => {
	const cases = [
		respond(404, { data: { Media: null }, errors: [{ message: "Not Found.", status: 404 }] }),
		respond(404, "not found"),
		respond(200, { data: { Media: null } }),
	];
	for (const response of cases) {
		const result = fetchMangaRelations(makeDeps(response).deps, 1);
		assert.strictEqual(result.ok, false);
		assert.strictEqual(result.missing, true);
		assert.deepStrictEqual(result.relations, []);
	}
});

test("fetchMangaRelations reports network errors, other statuses and malformed bodies as failures", () => {
	const cases = [
		[new Error("dial tcp timeout"), 0, "dial tcp timeout"],
		[respond(500, "boom"), 500, "HTTP 500"],
		[respond(200, "not json"), 200, "response is not valid JSON"],
		[respond(200, {}), 200, "AniList response has no Media"],
		[respond(200, { data: { Media: { relations: null } } }), 200, "AniList response has no relation list"],
	];
	for (const [response, status, error] of cases) {
		const result = fetchMangaRelations(makeDeps(response).deps, 1);
		assert.strictEqual(result.ok, false);
		assert.strictEqual(result.missing, false);
		assert.strictEqual(result.status, status);
		assert.strictEqual(result.error, error);
	}
});

const castPage = (next) => ({ data: [{ node: { id: 1 }, role: "Main" }], paging: next ? { next } : {} });

test("fetchCast stops after 20 pages and reports a failure without a partial cast", () => {
	const more = "https://api.myanimelist.net/v2/anime/1/characters?offset=1";
	const { deps, calls } = makeDeps(respond(200, castPage(more)));
	const result = fetchCast(deps, 1);
	assert.strictEqual(calls.length, 20);
	assert.strictEqual(result.ok, false);
	assert.strictEqual(result.status, 200);
	assert.strictEqual(result.error, "MAL cast paging went past 20 pages");
	assert.deepStrictEqual(result.cast, []);
});

test("fetchCast follows paging.next only to the MAL API", () => {
	for (const next of ["https://evil.example/v2/anime/1/characters?offset=1", "http://api.myanimelist.net/v2/x"]) {
		const { deps, calls } = makeDeps([respond(200, castPage(next)), respond(200, castPage(""))]);
		const result = fetchCast(deps, 1);
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(result.ok, false);
		assert.strictEqual(result.status, 200);
		assert.strictEqual(result.error, "MAL cast paging.next is not a MAL API URL");
		assert.deepStrictEqual(result.cast, []);
	}
});
