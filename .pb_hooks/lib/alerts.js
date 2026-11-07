// Gotify alerts for the anime sync. Importers: the anime sync hooks and animeWatchdog.pb.js.
// State lives in the sync_status collection, one record per kind. Pure helpers: callers pass deps and now.
// The Gotify token only travels in the X-Gotify-Key header and is never logged.

const { requestJson } = require("./request.js");
const { readDate } = require("./records.js");

const FAILURES_BEFORE_ALERT = 3;
const REMINDER_MS = 24 * 3600000;
const MAX_ERROR_LENGTH = 2000;

const STALE_THRESHOLDS_MS = {
	list: 30 * 60000,
	favorites: 3 * 3600000,
	history: 12 * 3600000,
	manga_relations: 2 * 86400000,
	details: 2 * 86400000,
	cast: 2 * 86400000,
	voices: 2 * 86400000,
};

function warn(deps, message) {
	try {
		deps.log.warn(message);
	} catch (err) {
		// Logging must never break the caller
	}
}

// Returns true when Gotify accepted the message. Never throws.
function sendGotify(deps, title, message, priority) {
	try {
		const baseUrl = String(deps.env("GOTIFY_URL") || "").replace(/\/+$/, "");
		const token = String(deps.env("GOTIFY_TOKEN") || "");
		if (!baseUrl || !token) {
			warn(deps, "[Alerts] Gotify is not configured (GOTIFY_URL or GOTIFY_TOKEN is empty), alert not sent: " + title);
			return false;
		}
		const res = requestJson(deps, baseUrl + "/message", {
			method: "POST",
			headers: { "X-Gotify-Key": token, "content-type": "application/json" },
			body: JSON.stringify({ title: title, message: message, priority: priority }),
		});
		if (!res.ok) {
			warn(deps, "[Alerts] Gotify send failed (" + res.error + "), alert not sent: " + title);
			return false;
		}
		return true;
	} catch (err) {
		warn(deps, "[Alerts] Gotify send failed, alert not sent: " + title);
		return false;
	}
}

function loadStatus(deps, kind) {
	try {
		return deps.app.findFirstRecordByFilter("sync_status", "kind = {:kind}", { kind: kind });
	} catch (err) {
		const message = String(err && err.message ? err.message : err);
		if (message.indexOf("no rows in result set") === -1) {
			warn(deps, "[Alerts] Could not load the sync_status record for " + kind + ", status not updated: " + message);
			return null;
		}
		const record = deps.newRecord("sync_status");
		record.set("kind", kind);
		record.set("consecutive_failures", 0);
		record.set("alerting", false);
		return record;
	}
}

function lastSuccessText(record) {
	const lastSuccess = readDate(record, "last_success_at");
	return lastSuccess === null ? "no success recorded yet" : "last success " + lastSuccess.toISOString();
}

function failureText(count) {
	return count + (count === 1 ? " time" : " times");
}

function createAlerts(deps, now) {
	const nowIso = now.toISOString();

	function failure(kind, message, options) {
		const immediate = !!(options && options.immediate);
		const record = loadStatus(deps, kind);
		if (record === null) return;
		const failures = (Number(record.get("consecutive_failures")) || 0) + 1;
		const error = String(message).slice(0, MAX_ERROR_LENGTH);
		record.set("consecutive_failures", failures);
		record.set("last_failure_at", nowIso);
		record.set("last_error", error);

		const text = kind + " failed " + failureText(failures) + ", " + lastSuccessText(record) + ": " + error;
		const alerting = record.get("alerting") === true;
		if (!alerting) {
			if (immediate || failures >= FAILURES_BEFORE_ALERT) {
				if (sendGotify(deps, "natroutter.fi: " + kind + " broken", text, 8)) {
					record.set("alerting", true);
					record.set("last_alert_at", nowIso);
				}
			}
		} else {
			const lastAlert = readDate(record, "last_alert_at");
			if (lastAlert === null || now.getTime() - lastAlert.getTime() >= REMINDER_MS) {
				if (sendGotify(deps, "natroutter.fi: " + kind + " still broken", "still failing, " + text, 5)) {
					record.set("last_alert_at", nowIso);
				}
			}
		}
		deps.app.save(record);
	}

	function success(kind) {
		const record = loadStatus(deps, kind);
		if (record === null) return;
		const failures = Number(record.get("consecutive_failures")) || 0;
		const wasAlerting = record.get("alerting") === true;
		if (wasAlerting) {
			const text = kind + " recovered after " + failureText(failures) + ", " + lastSuccessText(record);
			sendGotify(deps, "natroutter.fi: " + kind + " recovered", text, 3);
		}
		record.set("last_success_at", nowIso);
		record.set("consecutive_failures", 0);
		record.set("alerting", false);
		deps.app.save(record);
	}

	return { success: success, failure: failure };
}

module.exports = { STALE_THRESHOLDS_MS, sendGotify, createAlerts };
