const { USER_AGENT } = require("./config.js")

const DEFAULT_TIMEOUT_SECONDS = 30

function send(deps, url, options) {
	const opts = options || {}
	const headers = { "user-agent": USER_AGENT }
	const extra = opts.headers || {}
	for (const name of Object.keys(extra)) headers[name] = extra[name]

	const request = {
		url: url,
		method: opts.method || "GET",
		headers: headers,
		timeout: opts.timeout || DEFAULT_TIMEOUT_SECONDS,
	}
	if (opts.body !== undefined) request.body = opts.body

	let res
	try {
		res = deps.http.send(request)
	} catch (err) {
		return { ok: false, status: 0, json: null, text: "", error: String(err && err.message ? err.message : err) }
	}

	let text = ""
	try {
		text = deps.bodyText(res)
	} catch (err) {
		return { ok: false, status: res.statusCode, json: null, text: "", error: "unreadable response body" }
	}
	const status = res.statusCode
	return { ok: status === 200, status: status, json: null, text: text, error: status === 200 ? "" : "HTTP " + status }
}

// Never throws. A thrown send gives status 0 and the message in error.
function requestText(deps, url, options) {
	return send(deps, url, options)
}

// Same result as requestText, plus the parsed body. A 200 that is not JSON counts as failed.
function requestJson(deps, url, options) {
	const result = send(deps, url, options)
	if (result.status === 0) return result
	try {
		result.json = JSON.parse(result.text)
	} catch (err) {
		if (result.ok) {
			result.ok = false
			result.error = "response is not valid JSON"
		}
	}
	return result
}

module.exports = { requestJson, requestText }
