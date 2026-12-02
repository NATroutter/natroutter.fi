const NAMED_ENTITIES = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: "\"",
	apos: "'",
	nbsp: " ",
	middot: "\u00b7",
	hellip: "\u2026",
}

function codePointToString(code) {
	if (!isFinite(code) || code < 0 || code > 0x10ffff) return ""
	return String.fromCodePoint(code)
}

// One pass over the text, so "&amp;lt;" becomes "&lt;" and is never decoded twice.
function decodeEntities(text) {
	return String(text).replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (match, hex, dec, name) => {
		if (hex !== undefined) return codePointToString(parseInt(hex, 16))
		if (dec !== undefined) return codePointToString(parseInt(dec, 10))
		if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name)) return NAMED_ENTITIES[name]
		return match
	})
}

const BBCODE_TAGS = "b|i|u|s|list|spoiler|color|size|center|right|quote|url"

function bbcodeToText(markup) {
	if (markup === null || markup === undefined) return null
	let text = String(markup).replace(/\r/g, "")
	text = text.replace(/<br\s*\/?>\n?/gi, "\n")
	text = text.replace(/<[^>]*>/g, "")
	text = text.replace(/\[\*\]/g, "\n- ")
	text = text.replace(/\[img\][\s\S]*?\[\/img\]/gi, "")
	text = text.replace(/\[\/list\]/gi, "\n")
	text = text.replace(new RegExp("\\[/?(?:" + BBCODE_TAGS + ")(?:=[^\\]]*)?\\]", "gi"), "")
	text = decodeEntities(text)
	text = text.replace(/\n{3,}/g, "\n\n")
	text = text.replace(/[ \t]+$/gm, "")
	text = text.trim()
	return text === "" ? null : text
}

module.exports = { decodeEntities, bbcodeToText }
