const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { decodeEntities, bbcodeToText } = require("../../.pb_hooks/lib/malText.js");

const maomaoBiography = JSON.parse(
	fs.readFileSync(path.join(__dirname, "../fixtures/mal-api/anime-61987-characters.json"), "utf8"),
).data[0].node.biography;

test("decodeEntities handles named and numeric entities", () => {
	assert.equal(
		decodeEntities("Emperor&#039;s &quot;harem&quot; &amp;lt; TV&middot;2019 &#x41;"),
		'Emperor\'s "harem" &lt; TV·2019 A',
	);
});
test("bbcodeToText turns MAL markup into plain text", () => {
	assert.equal(
		bbcodeToText(
			"Age: 17<br />\r\nHeight: 153 cm<br />\r\n<br />\r\nSkills[list][*]Herbal medicine[*]Poisons[/list][b]Bold[/b] [url=https://x.y]link[/url] [spoiler]secret[/spoiler][img]https://x.y/a.png[/img]",
		),
		"Age: 17\nHeight: 153 cm\n\nSkills\n- Herbal medicine\n- Poisons\nBold link secret",
	);
});
test("bbcodeToText returns null for empty input", () => {
	for (const value of [null, undefined, "", "  \r\n "]) assert.equal(bbcodeToText(value), null);
});
test("bbcodeToText cleans the Maomao fixture biography", () => {
	const text = bbcodeToText(maomaoBiography);
	assert.ok(text.startsWith("Age: 17\nBirth place: Rokushoukan\n"));
	assert.ok(text.includes("Emperor's harem"));
	assert.ok(text.includes("\n- Herbal medicine:"));
	assert.doesNotMatch(text, /\[\/?(list|\*|spoiler|b|i|url)\b|<br|&#0?39;/);
	assert.doesNotMatch(text, /\n{3,}/);
});
