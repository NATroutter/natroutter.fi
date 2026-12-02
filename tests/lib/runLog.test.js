const test = require("node:test");
const assert = require("node:assert");
const { MAX_ITEMS, countingHttp, logLine, safeFields, failureFields } = require("../../.pb_hooks/lib/runLog.js");

test("countingHttp passes the request and the answer through unchanged and counts the call", () => {
	const request = { url: "https://example.test/a", method: "GET", headers: { accept: "text/plain" } };
	const answer = { statusCode: 200, body: [104, 105], json: null };
	const seen = [];
	const counted = countingHttp({
		send: (sent) => {
			seen.push(sent);
			return answer;
		},
	});
	assert.strictEqual(counted.http.send(request), answer);
	assert.strictEqual(seen.length, 1);
	assert.strictEqual(seen[0], request);
	assert.strictEqual(counted.stats.requests, 1);
	counted.http.send(request);
	assert.strictEqual(counted.stats.requests, 2);
});

test("countingHttp counts a thrown network error and lets it through", () => {
	const counted = countingHttp({
		send: () => {
			throw new Error("dial tcp timeout");
		},
	});
	assert.throws(() => counted.http.send({ url: "https://example.test" }), /dial tcp timeout/);
	assert.strictEqual(counted.stats.requests, 1);
});

function recordingLogger() {
	const calls = [];
	const log = {};
	for (const level of ["debug", "info", "warn", "error"]) {
		log[level] = function (...args) {
			calls.push({ level, self: this, args });
		};
	}
	return { log, calls };
}

function fieldsOf(args) {
	const fields = {};
	for (let i = 1; i < args.length; i += 2) fields[args[i]] = args[i + 1];
	return fields;
}

test("logLine calls the logger method with the message and the field pairs", () => {
	const { log, calls } = recordingLogger();
	logLine(log, "warn", "hello", { a: 1, b: "two", ok: true });
	assert.strictEqual(calls.length, 1);
	assert.strictEqual(calls[0].level, "warn");
	assert.strictEqual(calls[0].self, log);
	assert.deepStrictEqual(calls[0].args, ["hello", "a", 1, "b", "two", "ok", true]);
});

test("logLine hands the logger plain data only", () => {
	const { log, calls } = recordingLogger();
	class Box {
		constructor() {
			this.x = 1;
		}
		size() {
			return 2;
		}
	}
	logLine(log, "info", "m", {
		box: new Box(),
		when: new Date("2026-11-07T12:00:00.000Z"),
		nothing: undefined,
		fn: () => 1,
		list: [1, { a: undefined, b: "c" }],
	});
	const args = calls[0].args;
	assert.deepStrictEqual(args, [
		"m",
		"box",
		{ x: 1 },
		"when",
		"2026-11-07T12:00:00.000Z",
		"nothing",
		null,
		"fn",
		null,
		"list",
		[1, { b: "c" }],
	]);
	assert.strictEqual(Object.getPrototypeOf(args[2]), Object.prototype);
});

test("logLine counts every capped array in its own truncated field", () => {
	const { log, calls } = recordingLogger();
	const many = (count) => Array.from({ length: count }, (_, i) => i);
	logLine(log, "info", "m", { shows: many(MAX_ITEMS + 10), entries: many(MAX_ITEMS + 3), small: many(2) });
	const fields = fieldsOf(calls[0].args);
	assert.strictEqual(fields.shows.length, MAX_ITEMS);
	assert.strictEqual(fields.entries.length, MAX_ITEMS);
	assert.strictEqual(fields.small.length, 2);
	assert.strictEqual(fields.truncated_shows, 10);
	assert.strictEqual(fields.truncated_entries, 3);
	assert.ok(!("truncated" in fields));
	assert.ok(!("truncated_small" in fields));
});

test("logLine retries once with the message only when the logger throws", () => {
	const calls = [];
	const log = {
		error: (...args) => {
			calls.push(args);
			if (args.length > 1) throw new Error("bad field value");
		},
	};
	assert.doesNotThrow(() => logLine(log, "error", "hello", { a: 1 }));
	assert.deepStrictEqual(calls, [["hello", "a", 1], ["hello"]]);
});

test("logLine gives up silently when the logger keeps throwing", () => {
	let calls = 0;
	const log = {
		info: () => {
			calls++;
			throw new Error("logger down");
		},
	};
	assert.doesNotThrow(() => logLine(log, "info", "hello", { a: 1 }));
	assert.strictEqual(calls, 2);
	assert.doesNotThrow(() => logLine(undefined, "info", "hello", {}));
	assert.doesNotThrow(() => logLine({}, "info", "hello", {}));
});

test("logLine writes the message only when a field cannot be copied", () => {
	const { log, calls } = recordingLogger();
	const circular = {};
	circular.self = circular;
	assert.doesNotThrow(() => logLine(log, "info", "hello", { loop: circular }));
	assert.deepStrictEqual(calls[0].args, ["hello"]);
});

test("safeFields returns the built fields, or the fallback when building them throws", () => {
	assert.deepStrictEqual(
		safeFields(() => ({ a: 1 }), {}),
		{ a: 1 },
	);
	assert.deepStrictEqual(
		safeFields(
			() => {
				throw new Error("broken");
			},
			{ b: 2 },
		),
		{ b: 2 },
	);
});

test("failureFields puts the run duration and request count in front of the error fields", () => {
	assert.deepStrictEqual(failureFields({ requests: 3 }, 120, { status: 503, error: "MAL profile status 503" }), {
		durationMs: 120,
		requests: 3,
		status: 503,
		error: "MAL profile status 503",
	});
});
