# Jikan removal: design

Date: 2026-11-07
Status: draft, waiting for owner approval

## Why

The site's anime pages (`/anime`, `/anime/list`, `/anime/favorites`) are fed by PocketBase cron hooks in `.pb_hooks/`. Most of the data comes from the public Jikan API (`api.jikan.moe`), an unofficial MyAnimeList scraper. It is slow and often down:

- Every Jikan call from PocketBase fails with `dial tcp 135.181.39.91:443` timeouts (seen in the PocketBase logs from 2026-11-02 to 2026-11-07, older logs are rotated away).
- The `anime_history` collection got its last snapshot on 2026-07-05, so the timeline froze.
- New shows never reach the list. The list sync in `animeSync.pb.js` creates `anime_series` records without `character_meta`, that field is `required`, and only the Jikan step fills it. Every new show fails with `character_meta: cannot be blank` (for example MAL 61967 Black Clover 2nd Season and MAL 61987 Kusuriya no Hitorigoto 3rd Season are missing from `anime_series`).

The owner relies on the anime pages always being up to date and wants to never touch this again.

## Goals

- Every piece of anime data on the site stays current. Nothing is allowed to lag behind.
- Zero dependency on Jikan, public or self-hosted.
- Every link on the site for shows, characters and voice actors points to MyAnimeList.
- Set and forget: no routine manual work, and a failure in one source never blocks or wipes another kind of data.
- Minor characters keep their voice actors (full parity with what Jikan gave).

## Non-goals

- No new UI features. MAL fields we could now get but do not show today (character `animeography`, `pictures`, people bios) stay unused.
- No backfill of the history gap from 2026-07-05 to about 2026-10-14. MAL only keeps about 30 days of history, so that data no longer exists anywhere.

## Anti-goals (failure even if it technically works)

- Any character or voice actor link that points to AniList or another non-MAL site.
- Any data from sources the owner does not trust. Shikimori (Russian community mirror of MAL) and Kitsu were considered and rejected. Kitsu also had no characters for new shows.
- Self-hosting Jikan.
- A parser break or API outage that empties data on the site. Old data must stay visible until new data arrives.
- Something that needs regular babysitting.

## Decisions made with the owner

| Data | Source | Notes |
|---|---|---|
| List and list status | Official MAL API v2 | Already in use, unchanged |
| Show details: airing status, broadcast, trailers, relations with covers, themes | Official MAL API v2 anime details | Replaces Jikan `/anime/{id}/full` |
| Cast: MAL character ids, names, kanji name, nickname, image, role, favorites, bio | Official MAL API v2 `anime/{id}/characters` (undocumented, verified working) | Replaces Jikan `/anime/{id}/characters` and `/characters/{id}/full` |
| Voice actors per character with language, and the dub flag | Own parser for the MAL website characters page | Owner chose this (option "A") over AniList, which lacks most minor characters |
| Favorites | Own parser for the MAL profile page | Owner chose this over a manually kept list |
| Watch history | MAL RSS feed | Already done, see below |
| Manga relations | AniList relation list (MAL manga ids), covers from the official MAL API | MAL API `related_manga` is always empty. Links stay on MAL. |
| Breakage alerts | The owner's Gotify instance | Logs alone failed: history froze for 4 months unnoticed |

AniList was tested for characters and rejected for them: its characters have no MAL id (`Cannot query field "idMal" on type "Character"`) and it is missing many minor characters (13 of 32 for MAL 61987). AniList is used only to list a show's related manga by MAL id. Nothing on the site links to AniList or shows AniList images.

## Sources (all verified on 2026-11-07)

### 1. Official MAL API v2

Base `https://api.myanimelist.net/v2`, header `X-MAL-CLIENT-ID` from the `MAL_CLIENT_ID` env variable that PocketBase already has. No published rate limit. Keep a short delay between calls, as the current code does.

**Anime details.** `GET /anime/{id}?fields=status,broadcast,related_anime,related_manga,videos,opening_themes,ending_themes,pictures,background,main_picture` returned all of these for MAL 61987. Relevant shapes:

```json
{
  "status": "currently_airing",
  "videos": [{ "id": 19834, "title": "PV 2", "url": "https://youtu.be/YvNvvUeCztE", "thumbnail": "https://i.ytimg.com/vi/YvNvvUeCztE/mqdefault.jpg" }],
  "related_anime": [{
    "node": { "id": 58514, "title": "Kusuriya no Hitorigoto 2nd Season", "main_picture": { "medium": "https://cdn.myanimelist.net/images/anime/1025/147458.jpg", "large": "https://cdn.myanimelist.net/images/anime/1025/147458l.jpg" } },
    "relation_type": "prequel",
    "relation_type_formatted": "Prequel"
  }]
}
```

**Cast (undocumented route).** `GET /anime/{id}/characters?limit=500&fields=role,first_name,last_name,alternative_name,name_ja,main_picture,num_favorites,biography` returned the whole cast in one call (32 characters for MAL 61987, 2 Main and 30 Supporting):

```json
{
  "data": [{
    "node": {
      "id": 155904,
      "first_name": "Maomao",
      "last_name": "",
      "alternative_name": "Xiaomao",
      "name_ja": "猫猫",
      "main_picture": { "medium": "https://cdn.myanimelist.net/images/characters/16/371204.jpg" },
      "num_favorites": 26976,
      "biography": "Age: 17<br />\r\nBirth place: Rokushoukan<br />\r\n...[list][*]Herbal medicine: ..."
    },
    "role": "Main"
  }],
  "paging": {}
}
```

`biography` is raw MAL markup (`<br />`, BBCode such as `[list][*]`, `[b]`, `[url=...]`, `[spoiler]`, and HTML entities like `&#039;`). It must be turned into plain text with line breaks before it is shown, because the UI renders `about` as plain text with `whitespace-pre-line`.

`GET /characters/{id}` also works (adds `animeography` and `pictures`) but is not needed.

MAL API has no voice actor data at all. Many field names and routes were probed and all came back empty or `404`.

`related_manga` on anime details came back empty for all 4 shows tested (61987, 38000, 5114, 54492) while `related_anime` had 2 to 5 entries each. Treat it as always empty.

**Manga covers.** `GET /manga/{id}?fields=main_picture` works (documented route), for example manga 86769 returned `main_picture.medium` `https://cdn.myanimelist.net/images/manga/2/176943.jpg` and `large`.

### 2. MAL website characters page (voice actors and dub flag)

`GET https://myanimelist.net/anime/{id}/x/characters` (follow redirects, browser-like `User-Agent`). About 330 KB, answered in about 1 second. Structure seen for MAL 61987 (32 characters):

- One `<table class="js-anime-character-table">` per character.
- Character link `https://myanimelist.net/character/{characterId}/{slug}`.
- Hidden data fields MAL's own page script uses: `<div class="js-chara-roll-and-name">m_Jinshi</div>` (`m_` main, `s_` supporting) and `<div class="js-anime-character-favorites">3371</div>`.
- Voice actors inside `<table class="js-anime-character-va">`, one `<tr class="js-anime-character-va-lang">` per actor:
  - person link `https://myanimelist.net/people/{personId}/{slug}` with the name as text, written `Last, First` (for example `Ootsuka, Takeo`)
  - `<div class="spaceit_pad js-anime-character-language">Japanese</div>`
  - image `data-src="https://cdn.myanimelist.net/r/42x62/images/voiceactors/1/74450.jpg?s=..."`. Removing the `/r/42x62` part and the `?s=` query gives the full size image.
- Languages seen: Japanese, English, Italian, Portuguese, French.

The VA list on this page is per series. The dub flag for a series is true when any voice actor on that series' page has the language `English`.

### 3. MAL profile page (favorites)

`GET https://myanimelist.net/profile/NATroutter` (about 70 KB).

- `id="anime_favorites"` section: `<li class="btn-fav" title="Kimetsu no Yaiba">` with `<a href="https://myanimelist.net/anime/38000/Kimetsu_no_Yaiba">`, `<span class="users">TV&middot;2019</span>` (type and start year) and `<img data-src="https://cdn.myanimelist.net/r/140x220/images/anime/1286/99889.jpg?s=...">`. 8 anime today.
- `id="character_favorites"` section: same `li.btn-fav` pattern, but the link is relative (`/character/146157/Nezuko_Kamado`), the name is `Kamado, Nezuko` and `span.users` holds the show title. 4 characters today.

### 4. MAL RSS (watch history)

Already implemented and in the working tree (not committed yet). `.pb_hooks/animeHistory.pb.js` now reads `https://myanimelist.net/rss.php?type=rwe&u=NATroutter` every 6 hours and saves Jikan-shaped snapshots that `getHistory()` in `lib/database.ts` already reads. Its test harness (8 passing cases) is saved at `tests/fixtures/mal/animeHistory-harness.js` and runs with `node tests/fixtures/mal/animeHistory-harness.js .pb_hooks/animeHistory.pb.js tests/fixtures/mal/rss-rwe.xml`. It should be turned into a proper `node:test` file (see Testing).

### 5. AniList GraphQL (manga relation ids only)

`POST https://graphql.anilist.co`, no key. Rate limit header showed 30 requests per minute on 2026-11-07. Query by the series MAL id, keep only `MANGA` nodes, and use their `idMal`:

```graphql
query ($id: Int) {
  Media(idMal: $id, type: ANIME) {
    relations { edges { relationType node { type idMal } } }
  }
}
```

For MAL 61987 this returned `ADAPTATION` manga 86769 and `ALTERNATIVE` manga 107562. Map `relationType` to MAL's wording (`ADAPTATION` to "Adaptation", `ALTERNATIVE` to "Alternative Version", and so on). Skip nodes with a null `idMal`. Titles and covers come from MAL (`/manga/{id}`), and links go to `https://myanimelist.net/manga/{id}`.

### Saved fixtures

Real pages saved on 2026-11-07 are in `tests/fixtures/mal/`: `anime-61987-characters.html` (full characters page), `profile-favorites.html` (profile page trimmed to the two favorites sections) and `rss-rwe.xml` (history feed).

## Current state the builder needs

PocketBase (v0.40.4) collections, read from the live admin API:

- `anime_series`: `anime_id` number required, `title` text required, `list_status` json, `data` json, `jikan_data` json, `dubbed` bool, `character_meta` json **required**, `characters` relation to `anime_characters` (max 10000), `list_status_synced_at` date, `fetched_at` date required, `jikan_data_fetched_at` date. No indexes.
- `anime_characters`: `character_id` number required, `data` json required (Jikan `/characters/{id}/full` shape today), `fetched_at` date required.
- `anime_favorites`: `data` json required (Jikan favorites shape). One record, updated in place.
- `anime_history`: `data` json required. One snapshot record per change.

Code that touches Jikan or its data shapes:

- `.pb_hooks/animeSync.pb.js` (cron every minute: MAL list sync, then Jikan details, characters and character pages)
- `.pb_hooks/animeFavorites.pb.js` (Jikan favorites, hourly)
- `app/api/anime/relation-images/route.ts` (Jikan `/pictures` fallback for relation images)
- `lib/database.ts`, `types/animeData.ts` (`JikanAnimeFull` and related types, `AnimeCharacterFull`, `AnimeVoiceActor`, `AnimeFave*`)
- `components/anime-dialog/AnimeDialog.tsx`, `AnimeDialogTop.tsx` (uses `jikan_data.airing`), `AnimeDialogRelations.tsx`, `types.ts`, `AnimeDialogCharacters.tsx`
- `components/CharacterDialog.tsx`, `components/AnimeCharacterCarousel.tsx`
- `app/anime/favorites/AnimeFavorites.tsx`, `app/api/anime/characters/[animeId]/route.ts`

In the UI today the character dialog shows image, MAL link, name, kanji name, nicknames, role, favorites, about, and voice actors (image, name, language, link to MAL people page). The anime dialog uses the MAL URL, trailer embed, airing badge and relations with images.

Nothing besides this website reads these collections (confirmed by the owner). The server runs the repo's `compose.yaml`, which mounts `./migrations` as `/pb_migrations` and `./hooks` as `/pb_hooks`.

PocketBase hook deployment: the owner copies `.pb_hooks` into the server's `hooks/` folder by hand. The server folder holds nothing that is not in the repo, so a deploy replaces its contents with the repo's `.pb_hooks`. Each JSVM handler runs in its own isolated context, so shared code must be loaded inside the handler with ``require(`${__hooks}/<file>.js`)`` (CommonJS only). Files that are not hooks must not end in `.pb.js`. Use `toString(res.body)` for non-JSON response bodies (`readerToString` is deprecated).

Pages revalidate every 120 seconds (`app/anime/*/page.tsx`), so fresh data in PocketBase shows on the site within about 2 minutes.

## Design

### Separate data kinds, separate failure

Each kind of data has its own fetch step, its own timestamp field and its own retry backoff:

| Kind | Stored on | Timestamp |
|---|---|---|
| List status | `anime_series.list_status`, `data` | `list_status_synced_at` (existing) |
| Details | `anime_series.details` (new, replaces `jikan_data`) | `details_fetched_at` (new) |
| Cast and bios | `anime_characters` records plus `anime_series.characters` and `character_meta` | `cast_fetched_at` (new, on `anime_series`) |
| Voice actors and dub flag | VA data (see below), `anime_series.dubbed` | `voices_fetched_at` (new, on `anime_series`) |
| Favorites | `anime_favorites.data` | record `updated` |
| History | `anime_history` | record `created` |

Rules:

- The list sync saves a show even when nothing else is known about it yet. `character_meta` stops being required (and `fetched_at` must not block a save either).
- A failed or empty fetch never overwrites good data. "Empty" includes a 200 response that parses to nothing.
- A step that fails keeps its old timestamp and gets a backoff, so it is retried later without hammering the source.
- One source being down never stops the other steps in the same cron run.

### Voice actor storage (builder's choice within these limits)

VAs come per series, but `anime_characters` records are shared across series. Store them so that refreshing one series replaces only that series' VAs for a character, and the character dialog can show the merged, deduplicated list (as Jikan's `voices` did). One option is a per-series map on the character record, for example `voices_by_anime: { "61987": [ ... ] }`.

Watch the PocketBase JSON field size limit. Long-running shows can have hundreds of characters, so do not put every bio or every VA of a show into one `anime_series` JSON field. Check the JSON `maxSize` setting of every field you write to.

### Parsers

- MAL HTML parsers (characters page, profile page) live in shared CommonJS modules under `.pb_hooks/lib/` so they can be unit tested with Node.
- Prefer MAL's hidden data fields (`js-*` classes) over visible layout.
- Health check: if a characters page returns 200 but the parser finds no character tables while the MAL API cast for that show is not empty, log a clear error naming the page type and the show ("MAL characters page layout may have changed"), and keep old data. Same idea for the profile page when both favorites sections are missing.
- Biography markup cleanup is a pure function with tests.

### Freshness (Claude's call, owner can override)

- List status: every 5 minutes (unchanged).
- New show: list entry right away, then details, cast and VAs in the next runs. Complete within minutes, not days.
- Shows with list status `watching` or MAL status `currently_airing`: details, cast and VAs every 6 hours.
- All other shows: details, cast and VAs once a day, spread over the day.
- Favorites: every hour.
- History: every 6 hours (already done).

Rough load at about 632 shows: up to about 1,300 MAL API calls and 650 MAL page loads a day, plus extra for watching and airing shows. Keep about 1 request per second or slower toward MAL.

### Trailers, airing and relations

- Airing badge: `details.status === "currently_airing"` (or the existing list `data.status`).
- Trailer: first YouTube entry in `details.videos`. Build the embed URL from the video id in `https://youtu.be/{id}`.
- Anime relations: `details.related_anime`, using `relation_type_formatted`, `node.id`, `node.title` and `node.main_picture`.
- Manga relations: from AniList by series MAL id (see source 5), enriched with title and cover from MAL `/manga/{id}`. Store them with the show's details so the dialog reads one place. Refresh them with the details. If AniList fails, keep the last manga relations.
- The relation images route must not call Jikan anymore. Covers now arrive with the relations, so the route may become much simpler or unnecessary.
- MAL URL for a show: `https://myanimelist.net/anime/{id}`, for a manga `https://myanimelist.net/manga/{id}`.

### Breakage alerts (Gotify)

The owner runs a Gotify server. Alerts go there.

- Config from env on the PocketBase server: `GOTIFY_URL` (base URL) and `GOTIFY_TOKEN` (an application token). If either is missing, log a warning once per run and continue.
- Send with `POST {GOTIFY_URL}/message`, header `X-Gotify-Key: {GOTIFY_TOKEN}`, JSON body `{ "title", "message", "priority" }`. Never put the token in the URL or in logs.
- Alert when a data kind goes stale or keeps failing: list sync, details, cast, voice actors, manga relations, favorites, history. Also alert on parser health check failures (a MAL page layout change) and on HTTP 403 or 429 from MAL (possible block or rate limit).
- A watchdog cron checks the last successful run of each data kind against a threshold (Claude's call: list 30 minutes, favorites 3 hours, history 12 hours, details, cast and voice actors 2 days for the oldest show). History only saves a snapshot when something changed, so its health needs its own "last successful check" time.
- Throttle: one alert when a problem starts, a reminder at most once a day while it lasts, and one "recovered" message when it clears. The last alert state must be stored somewhere that survives restarts (for example a small `sync_status` collection, builder's choice).
- Alerts are short and say what broke, since when, and which source.

### Naming

Remove "jikan" from every name the project owns: PocketBase fields (`jikan_data`, `jikan_data_fetched_at`), TypeScript types (`JikanAnimeFull` and friends), the `source` union in `AnimeRelationImage`, functions and log tags.

### Switch-over

- First step: prove the PocketBase server can load the `myanimelist.net` pages (RSS feed, a characters page, the profile page), not just `api.myanimelist.net`. Everything so far was fetched from the owner's desktop. Deploying the new history hook is part of this check, since it reads the RSS feed. If the server gets blocked or challenged, stop and come back to the owner before building the parsers. (The Jikan timeouts are not a sign of a server block: the same timeout happened from the owner's desktop.)
- No broken pages during the switch. Either backfill the new fields for all shows before the frontend switches to them, or make the frontend accept both old and new shapes until the backfill is done.
- Quick unblock that can ship first, alone: make `anime_series.character_meta` not required, so new shows reach the list today.
- PocketBase schema changes ship as JS migration files (repo folder of the builder's choice, copied into the server's `migrations/` folder). Before writing the first one, the owner lists what is already in the server's `migrations/` folder, since PocketBase may have auto-generated files there from dashboard edits.
- Remove the Jikan code paths and the old fields only after the new data is in place. Deploy steps say exactly which old hook files disappear.

### Testing

- Turn the history hook harness into a `node:test` file and add tests for each MAL HTML parser, the biography cleanup, the AniList relation mapping and the alert throttling, using the saved fixtures in `tests/fixtures/mal/`. Use Node's built-in `node:test`, no new dependencies, and add a `test` script to `package.json`. Keep tests and fixtures out of `.pb_hooks` so they are never deployed.
- Hooks are tested by loading them in a Node `vm` context with stubbed PocketBase globals (`cronAdd`, `$http`, `$app`, `Record`, `toString`), as the existing harness does.

## Left to the builder

- Exact PocketBase field layout for VAs and the shape stored in `anime_characters.data`, within the limits above. Keeping the UI-facing property names close to today's (`mal_id`, `url`, `name`, `name_kanji`, `nicknames`, `images`, `about`, `voices`) keeps UI changes small.
- How work is split between cron jobs and how many shows each run handles.
- Whether `app/api/anime/relation-images/route.ts` stays or goes.
- Whether to split `animeSync.pb.js` into smaller hooks.
