# Jikan Removal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace every Jikan dependency of the natroutter.fi anime pages with MyAnimeList sources (official API, RSS, two small page parsers) plus AniList for manga relation ids, with Gotify alerts when anything goes stale.

**Architecture:** PocketBase cron hooks in `.pb_hooks/` fetch data and write the `anime_*` collections. Each data kind (list, details, cast, voices, favorites, history) gets its own hook, timestamp and backoff, so one failing source never blocks another. Shared logic lives in CommonJS modules under `.pb_hooks/lib/` that receive their dependencies as arguments, so Node's built-in test runner can test them with saved fixtures. The Next.js frontend switches from `jikan_data` to a normalized `details` field.

**Tech Stack:** PocketBase v0.40.4 JSVM (goja, CommonJS), PocketBase JS migrations, Next.js 16 + TypeScript, Node 22 `node:test`, pnpm.

**Spec:** `docs/superpowers/specs/2026-11-07-jikan-removal-design.md`

## Global Constraints

- No code may call or name `api.jikan.moe`. At the end, `jikan` appears in no file outside `docs/`, `.pb_migrations/` and `tests/pb_migrations/` (migrations name the old `jikan_data` fields they drop).
- Every show, character and voice actor link is a `https://myanimelist.net/...` URL. Nothing links to AniList or shows AniList images.
- Hook code runs in goja: CommonJS only, shared code loaded inside each handler with ``require(`${__hooks}/lib/<name>.js`)``. Banned syntax in `.pb_hooks/` and `.pb_migrations/`: `?.`, `??`, `.matchAll(`, `.at(`, `Object.hasOwn`, `structuredClone`, `async `, `await `, `import `, `export ` (enforced by `tests/pb_hooks/gojaSyntax.test.js`).
- Files under `.pb_hooks/` that are not hooks never end in `.pb.js`.
- `lib/` modules never touch PocketBase globals (`$app`, `$http`, `$os`, `Record`, `sleep`, `toString`) and never read the clock. They get a `deps` object and a `now: Date` argument.
- Every hook builds `deps` at the top of its handler, exactly like this:
  ```js
  const deps = {
  	app: $app,
  	http: $http,
  	env: (name) => $os.getenv(name),
  	log: $app.logger(),
  	newRecord: (collectionName) => new Record($app.findCollectionByNameOrId(collectionName)),
  	sleep: sleep,
  	bodyText: (res) => toString(res.body),
  }
  ```
- Record filters are only `""` or equality checks joined with ` && ` using `{:param}` placeholders and a params object, for example `findRecordsByFilter("anime_series", "anime_id = {:id}", "", 1, 0, { id: 61987 })`. No string-built filters.
- MAL requests: at least `REQUEST_GAP_MS = 1000` between calls in one run. Batch sizes per cron run: details 3 shows, cast 3 shows, voices 2 shows.
- User agent for every request to myanimelist.net and AniList: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36` (exported as `USER_AGENT` from `.pb_hooks/lib/config.js`).
- A failed or empty fetch never overwrites good data. A 200 response that parses to nothing counts as failed.
- The Gotify token only travels in the `X-Gotify-Key` header. Never in a URL, never in a log line.
- Owner's writing rule for everything a human reads (comments, log messages, alert text, commit messages): no em dashes and no semicolons in prose.
- No new npm dependencies. Tests run with `pnpm test`, which is `node --test "tests/**/*.test.js"`.
- Work on branch `jikan-removal`. Commit steps run only if the owner approved commits when choosing the execution method. Otherwise stage the files and leave the commit to the owner.
- Steps marked **Owner** are done by the site owner on the server or in the PocketBase dashboard. The executor prepares exact instructions, then waits for the owner's result before continuing.

## Review Focus

- MAL answers 200 with a captcha or "Too Many Requests" page instead of the real page: no data changes and an immediate Gotify alert (tests in Task 13 and Task 14).
- A show with more than 500 characters: the cast fetch follows `paging.next` until the end (test in Task 6).
- A character with an empty or null MAL biography (15 of 32 in the fixture): `about` is `null` and nothing crashes (tests in Task 3 and Task 12).
- AniList returns a manga relation with `idMal: null`, or MAL answers 404 for one manga: that relation is skipped and the rest are kept (tests in Task 6 and Task 7).
- Gotify is down or misconfigured: the sync still saves its data and only logs the alert failure (test in Task 9).

---

### Task 1: Test harness and history hook tests

**Files:**
- Create: `tests/helpers/fakeApp.js`, `tests/helpers/pbHarness.js`, `tests/pb_hooks/animeHistory.test.js`, `tests/pb_hooks/gojaSyntax.test.js`
- Modify: `package.json` (add `"test": "node --test \"tests/**/*.test.js\""` to `scripts`)
- Delete: `tests/fixtures/mal/animeHistory-harness.js` (its 8 cases move into `animeHistory.test.js`)
- Already changed, committed here: `.pb_hooks/animeHistory.pb.js`, `docs/superpowers/`, `tests/fixtures/`

**Interfaces:**
- Produces `tests/helpers/fakeApp.js`:
  - `createFakeApp({ collections?: Record<string, object[]> }) -> FakeApp`
  - `FakeApp.findCollectionByNameOrId(name) -> { name }`
  - `FakeApp.findRecordsByFilter(collection, filter, sort, limit, offset, params?) -> FakeRecord[]`. `filter` is `""` or `field = {:p}` parts joined by ` && `. `sort` is `""`, `"field"` or `"-field"`. `limit <= 0` means no limit.
  - `FakeApp.findFirstRecordByFilter(collection, filter, params?) -> FakeRecord`, throws `Error("sql: no rows in result set")` when nothing matches
  - `FakeApp.save(record)` assigns `id` (`"rec_1"`, `"rec_2"`, ...) when missing and stores the record in its collection
  - `FakeApp.logger() -> { debug, info, warn, error }`, each pushes `[level, message]` into `FakeApp.logs`
  - `FakeApp.records(collection) -> FakeRecord[]`
  - `createRecord(collectionName, fields?) -> FakeRecord` with `id`, `collectionName`, `get(field)`, `set(field, value)`, `getString(field)` (objects as JSON text, `null` and `undefined` as `""`)
- Produces `tests/helpers/pbHarness.js`:
  - `respond(statusCode, body)` builds a fake `$http.send` result: `{ statusCode, body: number[] (UTF-8 bytes), json }`, where `json` is the object when `body` is an object, or the parsed text when it is valid JSON
  - `loadHook(hookFile, { app, http, env?, now? }) -> { crons: Map<string, { schedule: string, run: () => void }>, runCron(name), httpCalls: object[], sleeps: number[] }`. It runs the hook in a `vm` context with globals `cronAdd`, `$app`, `$http` (`send` records the call and returns `http(opts)`), `$os.getenv` (from `env`, `""` when missing), `Record` (`new Record(collection)` returns `createRecord(collection.name)`), `toString` (UTF-8 bytes to text), `sleep` (records the ms), `__hooks` (absolute path of `.pb_hooks`), `require` (Node's), `console`, and a `Date` whose `Date.now()` and `new Date()` return `now` when given.

- [ ] **Step 1: Write the failing tests**

`tests/pb_hooks/animeHistory.test.js` ports the 8 cases of `tests/fixtures/mal/animeHistory-harness.js` to `node:test` using `loadHook` and `respond`, with `now` fixed at `2026-11-07T12:00:00Z`:
`fetches the MAL RSS feed` (one request, URL exactly `https://myanimelist.net/rss.php?type=rwe&u=NATroutter`), `saves a snapshot in the shape getHistory reads` (50 entries, first entry deep-equals `{ entry: { mal_id: 61987, type: "anime", name: "Kusuriya no Hitorigoto 3rd Season", url: "https://myanimelist.net/anime/61987" }, increment: 4, date: "2026-11-06T17:36:26+00:00" }`), `converts PDT offset to UTC` (entry 49 date `2026-10-15T21:25:21+00:00`), `decodes XML entities and skips episode 0 and future items`, `does not save when data matches the latest snapshot`, `logs and returns when the request throws`, `does not save on non-200 status`, `does not save an empty snapshot when RSS has no items`.

`tests/pb_hooks/gojaSyntax.test.js`: `hook and migration files avoid syntax goja cannot run` reads every `.js` file under `.pb_hooks/` and `.pb_migrations/` (skip missing folders) and asserts none contains the banned tokens listed in Global Constraints. Each failure names the file and token.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, `Cannot find module '../helpers/pbHarness'`

- [ ] **Step 3: Implement `tests/helpers/fakeApp.js` and `tests/helpers/pbHarness.js` per the Interfaces block, add the `test` script, delete the old harness file**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS, 9 tests

- [ ] **Step 5: Commit**

```bash
git checkout -b jikan-removal
git add package.json tests docs .pb_hooks/animeHistory.pb.js
git commit -m "feat: read anime history from MAL RSS and add hook test harness"
```

---

### Task 2: Quick unblock migration, MAL reachability probe and first deploy

**Files:**
- Create: `.pb_migrations/1794009600_anime_series_optional_fields.js`, `.pb_hooks/lib/config.js`, `.pb_hooks/malProbe.pb.js`, `tests/helpers/migrationHarness.js`, `tests/pb_migrations/migrations.test.js`, `tests/pb_hooks/malProbe.test.js`

**Interfaces:**
- Produces `.pb_hooks/lib/config.js` (CommonJS):
  ```js
  module.exports = {
  	MAL_USERNAME: "NATroutter",
  	MAL_WEB_BASE: "https://myanimelist.net",
  	MAL_API_BASE: "https://api.myanimelist.net/v2",
  	ANILIST_URL: "https://graphql.anilist.co",
  	USER_AGENT: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  	REQUEST_GAP_MS: 1000,
  }
  ```
- Produces `tests/helpers/migrationHarness.js`: `loadMigration(file) -> { up(app), down(app) }` (runs the file in `vm` with a `migrate(up, down)` global) and `createSchemaApp(collections: Record<string, object[]>) -> app` whose `findCollectionByNameOrId(name)` returns `{ name, fields: { getByName(n), add(field), removeByName(n), list }, indexes }`, `save(collection)` records the collection, `delete(collection)` removes it. Globals `Collection`, `JSONField`, `DateField`, `TextField`, `NumberField`, `BoolField` are constructors that return `{ type, ...options }`.

- [ ] **Step 1: Write the failing tests**

`tests/pb_migrations/migrations.test.js`: `1794009600 makes character_meta and fetched_at optional` (after `up`, both fields have `required: false`, after `down` both are `true` again).

`tests/pb_hooks/malProbe.test.js`, cron name `MAL Probe`, schedule `*/15 * * * *`:
- `logs found markers for all three pages`: with `http` returning the three fixtures (`rss-rwe.xml`, `anime-61987-characters.html`, `profile-favorites.html`) the logs contain three info lines matching `/^\[MalProbe\] (rss|characters|profile) status=200 bytes=\d+ marker=found$/`
- `logs status and missing marker on 403`: every line has `status=403` and `marker=missing`
- `logs thrown errors without crashing`: an `http` that throws `dial tcp timeout` gives error lines containing `error=` and `dial tcp timeout`
- `sends the browser user agent`: every request has header `user-agent` equal to `USER_AGENT`

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, migration file and hook not found

- [ ] **Step 3: Implement the migration, `lib/config.js` and `malProbe.pb.js`**

Migration up: `anime_series` fields `character_meta` and `fetched_at` get `required = false`, then `app.save(collection)`. Down sets both back to `true`. The probe fetches `https://myanimelist.net/rss.php?type=rwe&u=NATroutter` (marker `<item>`), `https://myanimelist.net/anime/61987/x/characters` (marker `js-anime-character-table`) and `https://myanimelist.net/profile/NATroutter` (marker `id="anime_favorites"`), timeout 30 seconds each.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_migrations .pb_hooks/lib/config.js .pb_hooks/malProbe.pb.js tests
git commit -m "feat: make anime_series character_meta optional and add MAL reachability probe"
```

- [ ] **Step 6: Owner: list the server migrations folder**

Owner runs `ls -la migrations/` in the server's compose folder and sends the listing. If any file there changes `anime_series`, `anime_characters`, `anime_favorites` or `anime_history`, stop and review it with the owner before going on.

- [ ] **Step 7: Owner: deploy**

1. Copy `.pb_migrations/1794009600_anime_series_optional_fields.js` into the server's `migrations/` folder.
2. Copy `.pb_hooks/animeHistory.pb.js`, `.pb_hooks/malProbe.pb.js` and `.pb_hooks/lib/config.js` into the server's `hooks/` folder (keep the folder structure, so `hooks/lib/config.js`).
3. Run `docker compose restart backend`.

- [ ] **Step 8: Owner: verify, then gate**

Within 20 minutes, in PocketBase Logs:
- filter `message ~ "MalProbe"`: three lines, all `status=200` and `marker=found`
- filter `message ~ "AnimeHistory"`: `New anime history saved successfully!` (or "up to date")
- Collections, `anime_series`, filter `anime_id = 61967`: one record (Black Clover 2nd Season), proving the list sync saves new shows again

**Gate:** if any probe line is not `status=200 marker=found`, stop the plan and bring the log lines to the owner. The page parsers in later tasks depend on this.

---

### Task 3: MAL text cleanup

**Files:**
- Create: `.pb_hooks/lib/malText.js`, `tests/lib/malText.test.js`

**Interfaces:**
- Produces `decodeEntities(text: string) -> string` (named entities `amp lt gt quot apos nbsp middot hellip`, decimal and hex numeric entities, `&amp;` decoded last) and `bbcodeToText(markup: string | null | undefined) -> string | null`.

- [ ] **Step 1: Write the failing tests**

```js
test("decodeEntities handles named and numeric entities", () => {
	assert.equal(decodeEntities("Emperor&#039;s &quot;harem&quot; &amp;lt; TV&middot;2019 &#x41;"), "Emperor's \"harem\" &lt; TV·2019 A")
})
test("bbcodeToText turns MAL markup into plain text", () => {
	assert.equal(
		bbcodeToText("Age: 17<br />\r\nHeight: 153 cm<br />\r\n<br />\r\nSkills[list][*]Herbal medicine[*]Poisons[/list][b]Bold[/b] [url=https://x.y]link[/url] [spoiler]secret[/spoiler][img]https://x.y/a.png[/img]"),
		"Age: 17\nHeight: 153 cm\n\nSkills\n- Herbal medicine\n- Poisons\nBold link secret",
	)
})
test("bbcodeToText returns null for empty input", () => {
	for (const value of [null, undefined, "", "  \r\n "]) assert.equal(bbcodeToText(value), null)
})
test("bbcodeToText cleans the Maomao fixture biography", () => {
	// tests/fixtures/mal-api/anime-61987-characters.json, data[0].node.biography
	const text = bbcodeToText(maomaoBiography)
	assert.ok(text.startsWith("Age: 17\nBirth place: Rokushoukan\n"))
	assert.ok(text.includes("Emperor's harem"))
	assert.ok(text.includes("\n- Herbal medicine:"))
	assert.doesNotMatch(text, /\[\/?(list|\*|spoiler|b|i|url)\b|<br|&#0?39;/)
	assert.doesNotMatch(text, /\n{3,}/)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, `Cannot find module '../../.pb_hooks/lib/malText.js'`

- [ ] **Step 3: Implement `decodeEntities` and `bbcodeToText` in `.pb_hooks/lib/malText.js`**

Order: drop `\r`, `<br>` variants to `\n`, strip other HTML tags, `[*]` to `\n- `, remove `[img]...[/img]` with its content, unwrap `[url=...]text[/url]`, strip remaining `[tag]`, `[tag=value]` and `[/tag]` for `b i u s list spoiler color size center right quote url`, decode entities, collapse 3 or more newlines to 2, trim each line end, trim the result, empty becomes `null`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks/lib/malText.js tests/lib/malText.test.js
git commit -m "feat: add MAL biography markup cleanup"
```

---

### Task 4: MAL page parsers

**Files:**
- Create: `.pb_hooks/lib/malHtml.js`, `tests/lib/malHtml.test.js`

**Interfaces:**
- Consumes: `decodeEntities` (Task 3)
- Produces:
  - `fullSizeImage(url: string | null | undefined) -> string | null`: removes a `/r/{w}x{h}` path segment and the query string
  - `parseCharactersPage(html: string) -> { characters: PageCharacter[], dubbed: boolean }` where `PageCharacter = { mal_id: number, role: "Main" | "Supporting", favorites: number, voice_actors: PageVoiceActor[] }` and `PageVoiceActor = { mal_id: number, name: string, language: string, url: string, image_url: string | null }`. One entry per `js-anime-character-table`. Role from the `js-chara-roll-and-name` text (`m_` prefix is Main, anything else Supporting), favorites from `js-anime-character-favorites` (commas removed), voice actors from each `js-anime-character-va-lang` row. `dubbed` is true when any voice actor language is `English`.
  - `parseProfileFavorites(html: string) -> FavoritesData | null`, `null` when neither `id="anime_favorites"` nor `id="character_favorites"` exists. `FavoritesData = { anime: FaveAnime[], characters: FaveCharacter[] }` in the shape of `AnimeFaveAnime` and `AnimeFaveCharacters` in `types/animeData.ts`. Every image field is the full size image. Relative character links get `https://myanimelist.net` prepended.

- [ ] **Step 1: Write the failing tests**

Using `tests/fixtures/mal/anime-61987-characters.html` and `tests/fixtures/mal/profile-favorites.html`:
- `fullSizeImage strips the resize segment and query`: `https://cdn.myanimelist.net/r/42x62/images/voiceactors/1/74450.jpg?s=8efe7c028c8547dd8019df63efcf542c` gives `https://cdn.myanimelist.net/images/voiceactors/1/74450.jpg`, and `null` gives `null`
- `parseCharactersPage reads every character`: 32 characters, 118 voice actors in total, `dubbed === true`
- `parseCharactersPage reads Jinshi`: character `156096` has `role: "Main"`, `favorites: 3371` and 5 voice actors whose first entry deep-equals `{ mal_id: 48047, name: "Ootsuka, Takeo", language: "Japanese", url: "https://myanimelist.net/people/48047/Takeo_Ootsuka", image_url: "https://cdn.myanimelist.net/images/voiceactors/1/74450.jpg" }`
- `parseCharactersPage keeps non-ASCII names and languages`: character `155904` has an actor with `mal_id: 55402`, `name: "Rault, Émilie"`, `language: "French"`, and an actor with `mal_id: 55935`, `language: "Portuguese (BR)"`. Character `178866` has `role: "Supporting"` and `favorites: 4`.
- `parseCharactersPage marks a show without English actors as not dubbed`: the fixture with every `>\s*English\s*<` language text replaced by `>Japanese<` gives `dubbed === false`
- `parseCharactersPage returns no characters for a captcha page`: `"<html><body>Too Many Requests</body></html>"` gives `{ characters: [], dubbed: false }`
- `parseProfileFavorites reads anime favorites`: 8 anime, first deep-equals `{ mal_id: 38000, url: "https://myanimelist.net/anime/38000/Kimetsu_no_Yaiba", title: "Kimetsu no Yaiba", type: "TV", start_year: 2019, images: { jpg: { image_url: F, small_image_url: F, large_image_url: F }, webp: { image_url: F, small_image_url: F, large_image_url: F } } }` with `F = "https://cdn.myanimelist.net/images/anime/1286/99889.jpg"`
- `parseProfileFavorites reads character favorites`: 4 characters, names `["Kamado, Nezuko", "Kagemori, Michiru", "Raphtalia", "Misaka, Mikoto"]`, first has `mal_id: 146157`, `url: "https://myanimelist.net/character/146157/Nezuko_Kamado"`, `images.jpg.image_url: "https://cdn.myanimelist.net/images/characters/2/378254.jpg"`
- `parseProfileFavorites returns null for a page without favorites sections`

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, module not found

- [ ] **Step 3: Implement the three functions in `.pb_hooks/lib/malHtml.js`**

Split the page on `js-anime-character-table` and parse each chunk with plain `RegExp.exec` loops (no `matchAll`). The anime favorite `type` and `start_year` come from the `span.users` text `TV&middot;2019` after `decodeEntities`, split on `·`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks/lib/malHtml.js tests/lib/malHtml.test.js
git commit -m "feat: add MAL characters page and profile favorites parsers"
```

---

### Task 5: Scheduling and per-show sync state

**Files:**
- Create: `.pb_hooks/lib/schedule.js`, `tests/lib/schedule.test.js`

**Interfaces:**
- Produces:
  - constants `HOT_MAX_AGE_MS = 6 * 3600000`, `COLD_MAX_AGE_MS = 24 * 3600000`, `RETRY_BASE_MS = 15 * 60000`, `RETRY_MAX_MS = 24 * 3600000`
  - `isHot(record) -> boolean`: list `status === "watching"` or `data.status === "currently_airing"`
  - `nextRetryAt(failures: number, now: Date) -> Date`: `now + min(RETRY_BASE_MS * 2^(failures - 1), RETRY_MAX_MS)`
  - `getKindState(record, kind) -> { failures: number, retry_after: string, last_error: string }` read from the `sync_state` JSON field (defaults `0`, `""`, `""`)
  - `markKindFailed(record, kind, message: string, now: Date)` and `markKindOk(record, kind)` update `sync_state[kind]` on the record (the caller saves)
  - `loadAllSeries(deps) -> Record[]`: every `anime_series` record, read in pages of 1000
  - `pickDue(records, kind, timestampField: string, now: Date, limit: number) -> Record[]`: skips records whose `retry_after` is in the future. Due when the timestamp is empty, or older than `HOT_MAX_AGE_MS` for hot shows, or older than `COLD_MAX_AGE_MS` for the rest. Order: empty timestamp first, then oldest first. At most `limit`.

- [ ] **Step 1: Write the failing tests**

With `now = 2026-11-07T12:00:00Z` and records from `createRecord("anime_series", ...)`:
- `pickDue puts never fetched shows first then oldest`: records with `details_fetched_at` `""`, `2026-11-05T00:00:00Z`, `2026-11-06T00:00:00Z` and limit 2 give the empty one, then the 2026-11-05 one
- `pickDue refreshes hot shows after 6 hours and others after 24 hours`: a watching show fetched 7 hours ago is due, a completed show fetched 7 hours ago is not, a completed show fetched 25 hours ago is due, an airing show (`data.status: "currently_airing"`) fetched 7 hours ago is due
- `pickDue skips shows in backoff`: `sync_state.details.retry_after` one hour ahead means not due even with an empty timestamp
- `nextRetryAt backs off exponentially up to a day`: failures 1, 2, 3 give +15, +30, +60 minutes, failures 20 gives +24 hours
- `markKindFailed counts failures and markKindOk clears them`: two `markKindFailed(record, "details", "boom", now)` calls give `failures: 2`, `last_error: "boom"` and `retry_after` equal to `nextRetryAt(2, now).toISOString()`. `markKindOk` resets to `failures: 0`, `retry_after: ""`, `last_error: ""`.
- `loadAllSeries reads past 1000 records`: a fake app with 1500 series returns 1500

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, module not found

- [ ] **Step 3: Implement `.pb_hooks/lib/schedule.js` per the Interfaces block**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks/lib/schedule.js tests/lib/schedule.test.js
git commit -m "feat: add anime sync scheduling and backoff helpers"
```

---

### Task 6: HTTP, MAL API and AniList clients

**Files:**
- Create: `.pb_hooks/lib/request.js`, `.pb_hooks/lib/malApi.js`, `.pb_hooks/lib/anilist.js`, `tests/lib/clients.test.js`

**Interfaces:**
- Consumes: `config` (Task 2)
- Produces:
  - `requestJson(deps, url, options?: { method?, headers?, body?, timeout? }) -> { ok, status, json, text, error }` and `requestText(deps, url, options?)` with the same result. Never throws. A thrown send gives `status: 0` and the message in `error`. `ok` is `status === 200` (and parseable JSON for `requestJson`). Every request carries `user-agent: USER_AGENT`.
  - `fetchAnimeDetails(deps, animeId) -> { ok, status, error, details }`: `GET {MAL_API_BASE}/anime/{id}?fields=related_anime,videos`
  - `fetchCast(deps, animeId) -> { ok, status, error, cast: CastEntry[] }`: `GET {MAL_API_BASE}/anime/{id}/characters?limit=500&fields=role,first_name,last_name,alternative_name,name_ja,main_picture,num_favorites,biography`, follows `paging.next` with `deps.sleep(REQUEST_GAP_MS)` between pages. `CastEntry = { node, role }` as MAL returns it.
  - `fetchManga(deps, mangaId) -> { ok, status, error, manga: { id, title, main_picture } | null }`: `GET {MAL_API_BASE}/manga/{id}?fields=main_picture`
  - All MAL API calls send `X-MAL-CLIENT-ID: deps.env("MAL_CLIENT_ID")`. When it is empty they return `{ ok: false, status: 0, error: "MAL_CLIENT_ID is not set" }` without a request.
  - `ANILIST_RELATION_NAMES`: `ADAPTATION` and `SOURCE` to `Adaptation`, `ALTERNATIVE` to `Alternative Version`, `SPIN_OFF` to `Spin-Off`, `SIDE_STORY` to `Side Story`, `CHARACTER` to `Character`, `SUMMARY` to `Summary`, `PARENT` to `Parent Story`, `PREQUEL` to `Prequel`, `SEQUEL` to `Sequel`, anything else to `Other`
  - `fetchMangaRelations(deps, animeId) -> { ok, status, error, relations: Array<{ mal_id: number, relation: string }> }`: POST to `ANILIST_URL` with the query from spec source 5, keeps only `MANGA` nodes with a non-null `idMal`

- [ ] **Step 1: Write the failing tests**

With `respond` from `pbHarness` and a fake `deps` (`http.send` stub, `env`, `sleep` recorder):
- `requestJson never throws`: a throwing send gives `{ ok: false, status: 0 }` with the message in `error`, 429 gives `ok: false, status: 429`, a 200 with body `not json` gives `ok: false`
- `fetchAnimeDetails sends the MAL key and the user agent`: the call URL is `https://api.myanimelist.net/v2/anime/61987?fields=related_anime,videos`, headers include `X-MAL-CLIENT-ID: test-key` and `user-agent: USER_AGENT`, and `details` deep-equals the fixture `tests/fixtures/mal-api/anime-61987-details.json`
- `fetchCast follows paging until the end`: page one (2 entries, `paging.next: "https://api.myanimelist.net/v2/anime/1/characters?offset=2"`) then page two (1 entry, empty `paging`) give 3 entries, 2 requests, one `sleep(1000)`
- `fetchCast returns the fixture cast`: `tests/fixtures/mal-api/anime-61987-characters.json` gives 32 entries
- `MAL calls fail fast without a client id`: empty `MAL_CLIENT_ID` gives `error: "MAL_CLIENT_ID is not set"` and no request
- `fetchMangaRelations keeps manga with MAL ids`: `tests/fixtures/anilist/anime-61987-relations.json` gives `[{ mal_id: 86769, relation: "Adaptation" }, { mal_id: 107562, relation: "Alternative Version" }]`
- `fetchMangaRelations skips manga without a MAL id`: the fixture plus an extra `{ relationType: "SOURCE", node: { type: "MANGA", idMal: null } }` edge gives the same 2 relations
- `fetchManga returns null manga on 404`

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, modules not found

- [ ] **Step 3: Implement `request.js`, `malApi.js` and `anilist.js` per the Interfaces block**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks/lib/request.js .pb_hooks/lib/malApi.js .pb_hooks/lib/anilist.js tests/lib/clients.test.js
git commit -m "feat: add MAL API and AniList clients for the anime sync"
```

---

### Task 7: Details builder

**Files:**
- Create: `.pb_hooks/lib/details.js`, `tests/lib/details.test.js`

**Interfaces:**
- Produces:
  - `youtubeIdFromUrl(url: string) -> string | null` for `https://youtu.be/{id}`, `https://www.youtube.com/watch?v={id}` and `https://www.youtube.com/embed/{id}`
  - `buildDetails({ malDetails, mangaRelations, mangaById, previous }) -> AnimeDetails` where `mangaRelations` is the AniList relation list or `null` when AniList failed, `mangaById` maps MAL manga id to the `fetchManga` result `manga`, and `previous` is the stored `details` or `null`
  - `AnimeDetails = { trailer_youtube_id: string | null, relations: AnimeRelation[] }`. The trailer is the first `malDetails.videos` entry with a YouTube id.
  - `AnimeRelation = { relation: string, type: "anime" | "manga", mal_id: number, name: string, url: string, image_url: string | null }`. Anime relations come from `malDetails.related_anime` in MAL's order (`relation` is `relation_type_formatted`), then manga relations. `image_url` prefers `main_picture.large`, then `medium`.

- [ ] **Step 1: Write the failing tests**

With the fixtures `anime-61987-details.json` and `manga-86769.json`, and `mangaRelations` written inline as `[{ mal_id: 86769, relation: "Adaptation" }, { mal_id: 107562, relation: "Alternative Version" }]`:
- `youtubeIdFromUrl reads the common YouTube forms`: all three forms give `YvNvvUeCztE`, `https://vimeo.com/1` gives `null`
- `buildDetails builds trailer and relations`: `trailer_youtube_id === "YvNvvUeCztE"`, 5 anime relations, first deep-equals `{ relation: "Prequel", type: "anime", mal_id: 58514, name: "Kusuriya no Hitorigoto 2nd Season", url: "https://myanimelist.net/anime/58514", image_url: "https://cdn.myanimelist.net/images/anime/1025/147458l.webp" }`, and a manga relation deep-equals `{ relation: "Adaptation", type: "manga", mal_id: 86769, name: "Kusuriya no Hitorigoto", url: "https://myanimelist.net/manga/86769", image_url: "https://cdn.myanimelist.net/images/manga/2/176943l.jpg" }`
- `buildDetails skips a manga MAL could not load`: with `mangaById` missing `107562` and no previous details, there is no relation with `mal_id: 107562`
- `buildDetails keeps the previous entry for a manga MAL could not load`: same, but `previous` holds a manga relation for `107562`, which is kept unchanged
- `buildDetails keeps previous manga relations when AniList failed`: `mangaRelations: null` and `previous` with two manga relations keep both, while anime relations come from the new `malDetails`
- `buildDetails has no trailer without YouTube videos`: `videos: []` gives `trailer_youtube_id: null`

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, module not found

- [ ] **Step 3: Implement `youtubeIdFromUrl` and `buildDetails` in `.pb_hooks/lib/details.js`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks/lib/details.js tests/lib/details.test.js
git commit -m "feat: build anime details with trailer and relations from MAL"
```

---

### Task 8: Schema migration for the new sync fields

**Files:**
- Create: `.pb_migrations/1794009700_anime_sync_fields.js`
- Modify: `tests/pb_migrations/migrations.test.js`

**Interfaces:**
- Produces in PocketBase:
  - `anime_series`: `details` JSON (`maxSize: 2000000`), `details_fetched_at`, `cast_fetched_at`, `voices_fetched_at` dates, `sync_state` JSON (`maxSize: 200000`), none required
  - `anime_characters`: `voices_by_anime` JSON (`maxSize: 2000000`), not required
  - new base collection `sync_status`: `kind` text required, `last_success_at` date, `last_failure_at` date, `last_error` text (`max: 2000`), `consecutive_failures` number, `alerting` bool, `last_alert_at` date. Index `CREATE UNIQUE INDEX idx_sync_status_kind ON sync_status (kind)`. All API rules `null` (superusers only).

- [ ] **Step 1: Write the failing test**

`1794009700 adds the sync fields and sync_status collection`: after `up`, the listed fields exist with the listed types and options, and `sync_status` was saved with its fields and index. After `down`, the added fields are removed and `sync_status` is deleted.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test`
Expected: FAIL, migration file not found

- [ ] **Step 3: Implement the migration**

Use `collection.fields.add(new JSONField({...}))` and `new DateField({...})` for new fields, `collection.fields.removeByName(name)` in `down`, `new Collection({ type: "base", name: "sync_status", fields: [...], indexes: [...] })` and `app.delete(collection)` in `down`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_migrations/1794009700_anime_sync_fields.js tests/pb_migrations/migrations.test.js
git commit -m "feat: add anime sync fields and sync_status collection"
```

---

### Task 9: Gotify alerts and watchdog

**Files:**
- Create: `.pb_hooks/lib/alerts.js`, `.pb_hooks/animeWatchdog.pb.js`, `tests/lib/alerts.test.js`, `tests/pb_hooks/animeWatchdog.test.js`

**Interfaces:**
- Consumes: `requestJson` (Task 6), `sync_status` collection (Task 8)
- Produces:
  - `sendGotify(deps, title: string, message: string, priority: number) -> boolean`: `POST {GOTIFY_URL without trailing slash}/message`, headers `X-Gotify-Key: GOTIFY_TOKEN` and `content-type: application/json`, body `{ title, message, priority }`. Returns `false` and logs a warning when either env value is missing or the send fails. Never throws.
  - `createAlerts(deps, now: Date) -> { success(kind: string): void, failure(kind: string, message: string, options?: { immediate?: boolean }): void }`, state in `sync_status` (one record per `kind`, created on first use)
  - rules: `failure` increments `consecutive_failures` and sets `last_failure_at` and `last_error`. When not `alerting` and (`immediate` or `consecutive_failures >= 3`): send priority 8, title `natroutter.fi: {kind} broken`, set `alerting` and `last_alert_at`. When `alerting` and `last_alert_at` is 24 hours old or more: send a reminder, priority 5, title `natroutter.fi: {kind} still broken`. `success` sets `last_success_at`, resets `consecutive_failures`, and when `alerting` sends priority 3, title `natroutter.fi: {kind} recovered`, then clears `alerting`.
  - message text names the kind, the error and the time the problem started, for example `details failed 3 times since 2026-11-07T12:00:00Z: MAL API status 500`
  - `STALE_THRESHOLDS_MS = { list: 30 * 60000, favorites: 3 * 3600000, history: 12 * 3600000, manga_relations: 2 * 86400000, details: 2 * 86400000, cast: 2 * 86400000, voices: 2 * 86400000 }`
- Produces hook `animeWatchdog.pb.js`, cron `Anime Watchdog`, schedule `*/10 * * * *`. For `list`, `favorites`, `history` and `manga_relations` it reads `sync_status.last_success_at` (no record yet means skip). For `details`, `cast` and `voices` it takes the oldest `{kind}_fetched_at` across `anime_series`, using the record's `created` when the timestamp is empty. Stale calls `failure("{kind}.stale", message, { immediate: true })`, fresh calls `success("{kind}.stale")`.

- [ ] **Step 1: Write the failing tests**

`tests/lib/alerts.test.js` (fake app, `GOTIFY_URL=https://gotify.example`, `GOTIFY_TOKEN=secret-token`):
- `alerts after the third failure only`: 2 failures send nothing, the 3rd sends one POST to `https://gotify.example/message` with header `X-Gotify-Key: secret-token`, the 4th sends nothing
- `immediate failures alert on the first call`
- `reminds once a day while broken`: an alerting kind with `last_alert_at` 25 hours ago sends one reminder, 23 hours ago sends nothing
- `recovery sends one message and resets state`
- `the token never appears in a URL or a log line`: across all calls, no request URL and no log message contains `secret-token`
- `missing Gotify config only warns`: empty `GOTIFY_URL` makes no request and logs a warning
- `Gotify failures never break the caller`: a throwing send inside `failure()` does not throw and the `sync_status` record is still saved

`tests/pb_hooks/animeWatchdog.test.js`:
- `alerts when the list sync is stale`: `list` last success 31 minutes ago sends a `list.stale broken` alert, 29 minutes ago sends nothing
- `alerts when the oldest show details are stale`: one series with `details_fetched_at` 3 days old sends a `details.stale broken` alert
- `uses created time for never fetched shows`: a series with empty `cast_fetched_at` and `created` 3 days ago alerts, `created` 1 hour ago does not

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, modules not found

- [ ] **Step 3: Implement `alerts.js` and `animeWatchdog.pb.js`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks/lib/alerts.js .pb_hooks/animeWatchdog.pb.js tests
git commit -m "feat: add Gotify alerts and anime sync watchdog"
```

---

### Task 10: List sync hook

**Files:**
- Create: `.pb_hooks/animeListSync.pb.js`, `tests/pb_hooks/animeListSync.test.js`
- Delete: `.pb_hooks/animeSync.pb.js`

**Interfaces:**
- Consumes: `requestJson` (Task 6), `createAlerts` (Task 9), `config` (Task 2)
- Produces: cron `Sync Anime List`, schedule `* * * * *`. Keeps today's list behavior from `animeSync.pb.js` lines 444-470 and 715-801: runs at most every 5 minutes (`LIST_STATUS_SYNC_INTERVAL_MINUTES`, gated on the newest `list_status_synced_at`), fetches `{MAL_API_BASE}/users/NATroutter/animelist?fields=list_status,rank,rating,status,nsfw,average_episode_duration,popularity,num_episodes,num_scoring_users,media_type,start_date,end_date,mean,source,main_picture,genres,alternative_titles,synopsis,studios&limit=1000&sort=list_updated_at&nsfw=1` following `paging.next`, and upserts `anime_id`, `title`, `data`, `list_status`, `list_status_synced_at` per show. New records set `dubbed: false` and nothing else. Reports `success("list")` or `failure("list", message)`.

- [ ] **Step 1: Write the failing tests**

- `creates new shows without character data`: a MAL page with show 61967 and an empty app creates one record with `anime_id: 61967`, `title`, `data`, `list_status`, `list_status_synced_at` and no `character_meta`
- `updates list status of existing shows`: an existing record keeps its `details` and gets the new `list_status`
- `waits 5 minutes between list syncs`: newest `list_status_synced_at` 2 minutes ago makes no request
- `a MAL failure changes nothing and is reported`: a 500 leaves records unchanged and `sync_status` `list` has `consecutive_failures: 1`
- `a missing MAL client id is reported`

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, hook not found

- [ ] **Step 3: Implement `animeListSync.pb.js` and delete `animeSync.pb.js`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add -A .pb_hooks tests/pb_hooks/animeListSync.test.js
git commit -m "feat: split MAL list sync into its own hook and drop the Jikan sync"
```

---

### Task 11: Details sync hook

**Files:**
- Create: `.pb_hooks/animeDetailsSync.pb.js`, `tests/pb_hooks/animeDetailsSync.test.js`

**Interfaces:**
- Consumes: `loadAllSeries`, `pickDue`, `markKindFailed`, `markKindOk` (Task 5), `fetchAnimeDetails`, `fetchManga`, `fetchMangaRelations` (Task 6), `buildDetails` (Task 7), `createAlerts` (Task 9)
- Produces: cron `Sync Anime Details`, schedule `* * * * *`, 3 due shows per run (`pickDue(..., "details", "details_fetched_at", now, 3)`). Per show: MAL details (failure: `markKindFailed`, alert `details`, next show), AniList manga relations (failure: alert `manga_relations`, pass `null`), MAL manga for each relation id (skip failures), `buildDetails`, save `details` and `details_fetched_at`, `markKindOk`, `success("details")`, and `success("manga_relations")` when AniList worked. `deps.sleep(REQUEST_GAP_MS)` between requests.

- [ ] **Step 1: Write the failing tests**

- `fills details for a new show`: fixtures for show 61987 produce `details.trailer_youtube_id === "YvNvvUeCztE"`, a manga relation for 86769, and `details_fetched_at` equal to `now`
- `a MAL details failure keeps old details and backs off`: a 500 leaves `details` unchanged, and `sync_state.details` has `failures: 1` and `retry_after` 15 minutes after `now`
- `an AniList failure keeps old manga relations`: AniList 500 with previous manga relations keeps them, saves the new anime relations, and `sync_status` `manga_relations` has `consecutive_failures: 1`
- `handles at most 3 shows per run, never fetched first`

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, hook not found

- [ ] **Step 3: Implement `animeDetailsSync.pb.js`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks/animeDetailsSync.pb.js tests/pb_hooks/animeDetailsSync.test.js
git commit -m "feat: sync anime details from MAL and manga relations from AniList ids"
```

---

### Task 12: Cast sync hook

**Files:**
- Create: `.pb_hooks/lib/characters.js`, `.pb_hooks/animeCastSync.pb.js`, `tests/lib/characters.test.js`, `tests/pb_hooks/animeCastSync.test.js`

**Interfaces:**
- Consumes: `bbcodeToText` (Task 3), Task 5 helpers, `fetchCast` (Task 6), `createAlerts` (Task 9)
- Produces:
  - `buildCharacterData(node, previousData) -> CharacterData` with `{ mal_id, url: "https://myanimelist.net/character/{id}", name: (first_name + " " + last_name).trim(), name_kanji: name_ja or null, nicknames: alternative_name split on ", " (empty means []), favorites: num_favorites or 0, about: bbcodeToText(biography), images: { jpg: { image_url: M }, webp: { image_url: M, small_image_url: M } }, voices: previousData.voices or [] }` where `M = main_picture.medium`. These are the property names `AnimeCharacterFull` in `types/animeData.ts` already uses, so the UI keeps working.
  - cron `Sync Anime Cast`, schedule `* * * * *`, 3 due shows per run (`kind "cast"`, field `cast_fetched_at`). Per show: `fetchCast`, upsert one `anime_characters` record per entry (`character_id`, `data`, `fetched_at`), then set series `characters` (record ids in MAL order), `character_meta` (`{ [characterId]: { role, favorites } }`) and `cast_fetched_at`. An empty cast when the series already has characters counts as a failure and changes nothing.

- [ ] **Step 1: Write the failing tests**

`tests/lib/characters.test.js`:
- `buildCharacterData maps a MAL cast node`: Maomao from the fixture gives `mal_id: 155904`, `url: "https://myanimelist.net/character/155904"`, `name: "Maomao"`, `name_kanji: "猫猫"`, `nicknames: ["Xiaomao"]`, `favorites: 26978`, `images.jpg.image_url: "https://cdn.myanimelist.net/images/characters/16/371204.jpg"`, `about` starting with `Age: 17`, `voices: []`
- `buildCharacterData keeps previous voices`
- `buildCharacterData handles an empty biography`: a node with `biography: ""` gives `about: null`

`tests/pb_hooks/animeCastSync.test.js`:
- `saves the whole cast for a show`: the 61987 fixture creates 32 `anime_characters` records, the series gets 32 `characters` ids and `character_meta["155904"]` deep-equal to `{ role: "Main", favorites: 26978 }`
- `keeps voices on existing character records`
- `an empty cast never wipes a known cast`: `{ data: [], paging: {} }` for a series with 32 characters changes nothing and records a `cast` failure

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, modules not found

- [ ] **Step 3: Implement `characters.js` (`buildCharacterData`) and `animeCastSync.pb.js`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks/lib/characters.js .pb_hooks/animeCastSync.pb.js tests
git commit -m "feat: sync anime casts from the official MAL API"
```

---

### Task 13: Voices sync hook

**Files:**
- Create: `.pb_hooks/animeVoicesSync.pb.js`, `tests/pb_hooks/animeVoicesSync.test.js`
- Modify: `.pb_hooks/lib/characters.js`, `tests/lib/characters.test.js`

**Interfaces:**
- Consumes: `parseCharactersPage`, `fullSizeImage` (Task 4), Task 5 helpers, `requestText` (Task 6), `createAlerts` (Task 9)
- Produces:
  - `mergeVoices(voicesByAnime: Record<string, PageVoiceActor[]>) -> AnimeVoiceActor[]` in the UI shape `{ person: { mal_id, url, images: { jpg: { image_url } }, name }, language }`, deduplicated on `mal_id` + `language`, sorted Japanese first, English second, then by language name, then by name
  - cron `Sync Anime Voices`, schedule `* * * * *`, 2 due shows per run (`kind "voices"`, field `voices_fetched_at`), only shows with a non-empty `cast_fetched_at`. Per show: `requestText` on `https://myanimelist.net/anime/{id}/x/characters`. Status 403 or 429: `failure("voices", ..., { immediate: true })`. Parsed zero characters while `character_meta` is not empty: `failure("voices", "MAL characters page layout may have changed (anime {id})", { immediate: true })`, no writes. Otherwise for each parsed character with a local `anime_characters` record: `voices_by_anime[animeId] = voice_actors`, `data.voices = mergeVoices(voices_by_anime)`, save. Characters without a local record are skipped. Then series `dubbed` and `voices_fetched_at`, `success("voices")`.

- [ ] **Step 1: Write the failing tests**

`tests/lib/characters.test.js`:
- `mergeVoices dedupes and orders voice actors`: two shows listing the same Japanese actor give one entry, Japanese before English before French

`tests/pb_hooks/animeVoicesSync.test.js` (series 61987 with the 32 characters from the cast fixture already saved):
- `saves voice actors and the dub flag`: character 156096 `data.voices[0]` deep-equals `{ person: { mal_id: 48047, url: "https://myanimelist.net/people/48047/Takeo_Ootsuka", images: { jpg: { image_url: "https://cdn.myanimelist.net/images/voiceactors/1/74450.jpg" } }, name: "Ootsuka, Takeo" }, language: "Japanese" }`, series `dubbed === true`, `voices_fetched_at` equals `now`
- `a captcha page changes nothing and alerts at once`: a 200 `Too Many Requests` page leaves every record unchanged and sends one Gotify alert for `voices`
- `a 403 alerts at once`
- `skips characters MAL lists but the cast does not have`: with character 178866 removed from the app, the others are saved and nothing throws
- `merges voice actors from two shows for a shared character`

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, hook not found

- [ ] **Step 3: Implement `mergeVoices` and `animeVoicesSync.pb.js`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks tests
git commit -m "feat: sync voice actors and dub flag from the MAL characters page"
```

---

### Task 14: Favorites hook and history alerts

**Files:**
- Modify: `.pb_hooks/animeFavorites.pb.js`, `.pb_hooks/animeHistory.pb.js`, `tests/pb_hooks/animeHistory.test.js`
- Create: `tests/pb_hooks/animeFavorites.test.js`

**Interfaces:**
- Consumes: `parseProfileFavorites` (Task 4), `requestText` (Task 6), `createAlerts` (Task 9), `config` (Task 2)
- Produces:
  - `animeFavorites.pb.js`: cron `Update Anime Favorites`, schedule `0 * * * *`, reads `https://myanimelist.net/profile/NATroutter`. 403 or 429, or `parseProfileFavorites` returning `null`: `failure("favorites", ..., { immediate: true })` and no write. Otherwise keep the one-record update-in-place logic (compare with sorted keys, save only on change) and `success("favorites")`.
  - `animeHistory.pb.js`: same behavior as now, plus `success("history")` after every successful fetch and parse (changed or not) and `failure("history", message)` on request errors, non-200 and empty feeds. Uses `USER_AGENT` from `lib/config.js`.

- [ ] **Step 1: Write the failing tests**

`tests/pb_hooks/animeFavorites.test.js`:
- `saves favorites parsed from the MAL profile`: the fixture saves `data.anime` with 8 entries and `data.characters` with 4
- `does not save when favorites did not change`
- `a page without favorites sections changes nothing and alerts at once`
- `only calls myanimelist.net`: every request URL starts with `https://myanimelist.net/`

`tests/pb_hooks/animeHistory.test.js` additions:
- `reports history success even when nothing changed`: `sync_status` `history` gets `last_success_at`
- `reports history failures`: a 503 gives `consecutive_failures: 1`

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL

- [ ] **Step 3: Rewrite `animeFavorites.pb.js` and add alert reporting to `animeHistory.pb.js`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .pb_hooks tests
git commit -m "feat: read favorites from the MAL profile and alert on history failures"
```

---

### Task 15: Backend deploy and backfill

No code. The executor writes these instructions out for the owner and waits for each result.

- [ ] **Step 1: Owner: Gotify config**

Add `GOTIFY_URL` and `GOTIFY_TOKEN` (an application token) to the server's `.env`. Check them on the server with
`curl -s -X POST "$GOTIFY_URL/message" -H "X-Gotify-Key: $GOTIFY_TOKEN" -F "title=natroutter.fi test" -F "message=Gotify works"`
Expected: the test message shows up in Gotify.

- [ ] **Step 2: Owner: deploy**

1. Copy `.pb_migrations/1794009700_anime_sync_fields.js` into the server's `migrations/` folder.
2. Replace the contents of the server's `hooks/` folder with the repo's `.pb_hooks/` contents. The old `animeSync.pb.js` must be gone afterwards.
3. Run `docker compose up -d backend` (reloads `.env`).

- [ ] **Step 3: Owner: verify within 15 minutes**

- Logs show no `[cronAdd] failed to execute cron job` lines for `Sync Anime List`, `Sync Anime Details`, `Sync Anime Cast`, `Sync Anime Voices`, `Update Anime Favorites`, `Update Anime History` or `Anime Watchdog`.
- Collection `sync_status` has records for `list`, `favorites` and `history` with `last_success_at` set.
- Series 61987 has `details.relations` with a manga entry 86769, and `dubbed` is true once its voices ran.

- [ ] **Step 4: Owner: backfill gate**

The backfill takes about 6 hours (632 shows at 2 to 3 per minute per kind). Done when the dashboard filters `details_fetched_at = ""`, `cast_fetched_at = ""` and `voices_fetched_at = ""` on `anime_series` each return 0 records. Gotify alerts during the backfill for `*.stale` kinds are expected for older records and must clear by the end. Do not start Task 17 before this gate passes.

---

### Task 16: Frontend switch to details

**Files:**
- Modify: `types/animeData.ts`, `lib/database.ts:207-233,279-291`, `components/anime-dialog/AnimeDialog.tsx:13-24,75-79,91-95,103-134,142-144,254-306,402-423`, `components/anime-dialog/AnimeDialogTop.tsx:13-41,56`, `components/anime-dialog/AnimeDialogRelations.tsx`, `components/anime-dialog/types.ts`, `components/anime-dialog/utils.ts:1-13`
- Delete: `app/api/anime/relation-images/route.ts`

**Interfaces:**
- Consumes: the stored `details` shape from Task 7
- Produces in `types/animeData.ts`:
  - `AnimeRelation` and `AnimeDetails` exactly as in Task 7
  - `AnimeEntry.details?: AnimeDetails` and `AnimeEntry.details_fetched_at?: string` replace `jikan_data` and `jikan_data_fetched_at`, same in `AnimeSeriesRecord`
  - removed: `JikanAnimeFull`, `JikanImages`, `JikanImageSet`, `JikanTrailer`, `JikanTitle`, `JikanAired`, `JikanDateParts`, `JikanBroadcast`, `JikanMalResource`, `JikanAnimeRelation`, `JikanAnimeTheme`, `JikanExternalLink`, `AnimeRelationImage`, `AnimeRelationImagesResponse`, and the unused `anime` and `manga` arrays of `AnimeCharacterFull`
- `getYoutubeEmbedUrl(videoId: string | null | undefined, autoplay = false) -> string | undefined` in `components/anime-dialog/utils.ts` returns `https://www.youtube-nocookie.com/embed/{id}?autoplay=0` (or `1`). It replaces `getTrailerEmbedUrl`.
- `components/anime-dialog/types.ts` exports `type AnimeRelationEntry = AnimeRelation`.
- `AnimeDialogRelations` props become `{ entries: AnimeRelation[], onAnimeRelationClick }`. The card image is `entry.image_url`, the badge is `entry.type`, the title is `entry.relation`, the name is `entry.name`, the link is `entry.url`. Prequel and sequel anime still open in the internal dialog.
- `AnimeDialogTop` takes `airing: boolean` instead of `jikanData`. `AnimeDialog` passes `anime.status === "currently_airing"`.
- `AnimeDialog` reads `data.details`: trailer from `getYoutubeEmbedUrl(details.trailer_youtube_id)`, relations from `details.relations`, `animeUrl` is always `https://myanimelist.net/anime/{id}`. The relation image state, its effect and the `/api/anime/relation-images` fetch are removed.
- `lib/database.ts`: `ANIME_SERIES_ENTRY_FIELDS = "anime_id,data,list_status,list_status_synced_at,dubbed,details,details_fetched_at"`, `buildAnimeEntry` copies `details` and `details_fetched_at`, and the `getAnimeSeriesCharacters` field list drops the series `fetched_at` (removed in Task 18).

- [ ] **Step 1: Make the type changes in `types/animeData.ts`**

- [ ] **Step 2: Run the type check to list every breakage**

Run: `npx tsc --noEmit`
Expected: FAIL, errors only in `lib/database.ts`, `components/anime-dialog/*` and `app/api/anime/relation-images/route.ts`

- [ ] **Step 3: Update `lib/database.ts` and the anime dialog components, delete the relation images route**

- [ ] **Step 4: Run type check, lint and tests**

Run: `npx tsc --noEmit && npx biome check app components lib types && pnpm test`
Expected: all pass with no errors

- [ ] **Step 5: Check in the browser**

Run `pnpm dev` (uses `.env.development`), open `http://localhost:3000/anime/list?anime=61987`.
Expected: the dialog shows the Airing and DUB badges, a trailer preview that plays, relation cards with covers for both anime and manga (`Prequel`, `Adaptation`), MAL links on every card, and a character list where Jinshi's dialog shows 5 voice actors with MAL links. The browser network tab shows no request to `/api/anime/relation-images` and none to `jikan`.

- [ ] **Step 6: Commit**

```bash
git add -A types lib components app
git commit -m "feat: read anime details from the new MAL based fields"
```

---

### Task 17: Frontend deploy

- [ ] **Step 1: Owner: deploy the frontend the usual way** (the `natroutter-fi-frontend` image), only after the Task 15 backfill gate passed.

- [ ] **Step 2: Owner: verify on the live site**

`https://natroutter.fi/anime/list?anime=61987` looks like the Task 16 browser check. `https://natroutter.fi/anime/favorites` shows 8 anime and 4 characters. The timeline on `https://natroutter.fi/anime` shows October and November 2026 activity.

---

### Task 18: Cleanup

**Files:**
- Create: `.pb_migrations/1794009800_drop_jikan_fields.js`
- Modify: `tests/pb_migrations/migrations.test.js`, `.pb_hooks/animeHistory.pb.js` (header comment), and any other file the `jikan` search in Step 4 finds
- Delete: `.pb_hooks/malProbe.pb.js`, `tests/pb_hooks/malProbe.test.js`

**Interfaces:**
- Produces: migration up removes `jikan_data`, `jikan_data_fetched_at` and `fetched_at` from `anime_series`. Down adds them back as not required (`JSONField` for `jikan_data`, `DateField` for the two dates).

- [ ] **Step 1: Write the failing test**

`1794009800 drops the Jikan era fields`: after `up` the three fields are gone, after `down` they exist and are not required.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test`
Expected: FAIL, migration file not found

- [ ] **Step 3: Implement the migration, delete the probe and its test, reword the history hook header so it no longer names Jikan**

- [ ] **Step 4: Verify nothing names Jikan anymore**

Run: `git grep -n -i jikan -- . ":!docs" ":!.pb_migrations" ":!tests/pb_migrations"`
Expected: no output. The migrations folder is excluded because migration files that already ran must stay unchanged, and they name the old `jikan_data` fields.

Run: `pnpm test && npx tsc --noEmit`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add -A .pb_migrations .pb_hooks tests
git commit -m "chore: drop Jikan era fields and the MAL probe"
```

- [ ] **Step 6: Owner: deploy and verify**

1. Copy `.pb_migrations/1794009800_drop_jikan_fields.js` into the server's `migrations/` folder.
2. Delete `hooks/malProbe.pb.js` on the server and copy `.pb_hooks/animeHistory.pb.js` again.
3. Run `docker compose restart backend`.
4. Check: `anime_series` no longer has `jikan_data`, `jikan_data_fetched_at` or `fetched_at`, the live anime pages still work, and Gotify stays quiet.
