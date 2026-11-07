// Gotify alerts for the anime sync. Importers: the anime sync hooks and animeWatchdog.pb.js.
// State lives in the sync_status collection, one record per kind. Pure helpers: callers pass deps and now.
// The Gotify token only travels in the X-Gotify-Key header and is never logged.

const { requestJson } = require("./request.js");
const { readDate } = require("./records.js");
const { logLine } = require("./runLog.js");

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

// Fields for the log line, never the token, the Gotify URL or a header.
function alertFields(kind, failures, alerting, immediate, lastError) {
	return {
		kind: kind,
		consecutive_failures: failures,
		alerting: alerting,
		immediate: immediate,
		last_error: lastError,
	};
}

function writeLog(deps, level, message, fields) {
	try {
		logLine(deps.log, level, message, fields);
	} catch (err) {
		// Logging must never break the caller
	}
}

function warn(deps, message, fields) {
	writeLog(deps, "warn", message, fields);
}

function info(deps, message, fields) {
	writeLog(deps, "info", message, fields);
}

// Returns true when Gotify accepted the message. Never throws.
// context is optional alert state (see alertFields) that is added to the warning fields.
function sendGotify(deps, title, message, priority, context) {
	const fields = (extra) => {
		const merged = {};
		const base = context || {};
		for (const name of Object.keys(base)) merged[name] = base[name];
		for (const name of Object.keys(extra)) merged[name] = extra[name];
		merged.sent = false;
		return merged;
	};
	try {
		const baseUrl = String(deps.env("GOTIFY_URL") || "").replace(/\/+$/, "");
		const token = String(deps.env("GOTIFY_TOKEN") || "");
		if (!baseUrl || !token) {
			warn(deps, "[Alerts] Gotify is not configured (GOTIFY_URL or GOTIFY_TOKEN is empty), alert not sent: " + title, fields({}));
			return false;
		}
		const res = requestJson(deps, baseUrl + "/message", {
			method: "POST",
			headers: { "X-Gotify-Key": token, "content-type": "application/json" },
			body: JSON.stringify({ title: title, message: message, priority: priority }),
		});
		if (!res.ok) {
			// A network error text can contain the request URL, so it never reaches a log
			const error = String(res.error).split(baseUrl).join("[gotify url]");
			warn(deps, "[Alerts] Gotify send failed (" + error + "), alert not sent: " + title, fields({ status: res.status, error: error }));
			return false;
		}
		return true;
	} catch (err) {
		warn(deps, "[Alerts] Gotify send failed, alert not sent: " + title, fields({}));
		return false;
	}
}

function loadStatus(deps, kind) {
	try {
		return deps.app.findFirstRecordByFilter("sync_status", "kind = {:kind}", { kind: kind });
	} catch (err) {
		const message = String(err && err.message ? err.message : err);
		if (message.indexOf("no rows in result set") === -1) {
			warn(deps, "[Alerts] Could not load the sync_status record for " + kind + ", status not updated: " + message, { kind: kind, error: message });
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

function withSent(fields, sent) {
	const copy = {};
	for (const name of Object.keys(fields)) copy[name] = fields[name];
	copy.sent = sent;
	return copy;
}

function createAlerts(deps, now) {
	const nowIso = now.toISOString();

	function failure(kind, message, options) {
		const immediate = !!(options && options.immediate);
		const error = String(message).slice(0, MAX_ERROR_LENGTH);
		const record = loadStatus(deps, kind);
		if (record === null) {
			// Without the alert state there is no throttle, so only an immediate failure goes out, straight to Gotify
			if (immediate) {
				const text = kind + " failed, the alert state could not be read: " + error;
				sendGotify(deps, "natroutter.fi: " + kind + " broken", text, 8, alertFields(kind, 0, false, true, error));
			}
			return;
		}
		const failures = (Number(record.get("consecutive_failures")) || 0) + 1;
		record.set("consecutive_failures", failures);
		record.set("last_failure_at", nowIso);
		record.set("last_error", error);

		const text = kind + " failed " + failureText(failures) + ", " + lastSuccessText(record) + ": " + error;
		const alerting = record.get("alerting") === true;
		if (!alerting) {
			if (immediate || failures >= FAILURES_BEFORE_ALERT) {
				const context = alertFields(kind, failures, false, immediate, error);
				if (sendGotify(deps, "natroutter.fi: " + kind + " broken", text, 8, context)) {
					record.set("alerting", true);
					record.set("last_alert_at", nowIso);
					info(deps, "[Alerts] " + kind + " alert sent", withSent(alertFields(kind, failures, true, immediate, error), true));
				}
			}
		} else {
			const lastAlert = readDate(record, "last_alert_at");
			if (lastAlert === null || now.getTime() - lastAlert.getTime() >= REMINDER_MS) {
				const context = alertFields(kind, failures, true, immediate, error);
				if (sendGotify(deps, "natroutter.fi: " + kind + " still broken", "still failing, " + text, 5, context)) {
					record.set("last_alert_at", nowIso);
					info(deps, "[Alerts] " + kind + " reminder sent", withSent(context, true));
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
			const lastError = String(record.get("last_error") || "");
			const context = alertFields(kind, failures, false, false, lastError);
			const sent = sendGotify(deps, "natroutter.fi: " + kind + " recovered", text, 3, context);
			info(deps, "[Alerts] " + kind + " recovered, alert cleared", withSent(context, sent));
		}
		record.set("last_success_at", nowIso);
		record.set("consecutive_failures", 0);
		record.set("alerting", false);
		deps.app.save(record);
	}

	// One alert call per run, so the failure streak counts runs and not shows.
	// failures is the run's list of { message, immediate }: one failure call sums them up, an empty list is a success.
	function runResult(kind, failures) {
		if (failures.length === 0) {
			success(kind);
			return;
		}
		const messages = [];
		let immediate = false;
		for (let i = 0; i < failures.length; i++) {
			messages.push(failures[i].message);
			if (failures[i].immediate) immediate = true;
		}
		const text = messages.length === 1 ? messages[0] : messages.length + " failures: " + messages.join(" | ");
		failure(kind, text, { immediate: immediate });
	}

	// The health of a kind for the run logs: its sync_status row as a plain object, or null when the row is
	// missing or unreadable. Never throws and never writes, so reading it cannot change a run.
	function status(kind) {
		try {
			const record = deps.app.findFirstRecordByFilter("sync_status", "kind = {:kind}", { kind: kind });
			const lastSuccess = readDate(record, "last_success_at");
			const lastFailure = readDate(record, "last_failure_at");
			return {
				consecutive_failures: Number(record.get("consecutive_failures")) || 0,
				alerting: record.get("alerting") === true,
				last_success_at: lastSuccess === null ? null : lastSuccess.toISOString(),
				last_failure_at: lastFailure === null ? null : lastFailure.toISOString(),
				last_error: record.getString("last_error"),
			};
		} catch (err) {
			return null;
		}
	}

	return { success: success, failure: failure, runResult: runResult, status: status };
}

module.exports = { STALE_THRESHOLDS_MS, sendGotify, createAlerts };
