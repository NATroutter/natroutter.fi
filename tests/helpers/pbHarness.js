// Runs a PocketBase hook file in a vm context with stubbed PocketBase globals.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRecord } = require("./fakeApp");

const HOOKS_DIR = path.join(__dirname, "..", "..", ".pb_hooks");

function respond(statusCode, body) {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	let json = null;
	if (body !== null && typeof body === "object") {
		json = body;
	} else {
		try {
			json = JSON.parse(text);
		} catch {
			json = null;
		}
	}
	return { statusCode, body: Array.from(Buffer.from(text === undefined ? "" : text, "utf8")), json };
}

function loadHook(hookFile, { app, http, env, now }) {
	const crons = new Map();
	const httpCalls = [];
	const sleeps = [];
	const environment = env || {};

	class HookDate extends Date {
		constructor(...args) {
			if (args.length === 0 && now) super(now.getTime());
			else super(...args);
		}
		static now() {
			return now ? now.getTime() : Date.now();
		}
	}

	const context = {
		cronAdd(name, schedule, run) {
			crons.set(name, { schedule, run });
		},
		$app: app,
		$http: {
			send(opts) {
				// A JSON copy lives in the test realm, so deepStrictEqual against literals works
				httpCalls.push(JSON.parse(JSON.stringify(opts)));
				return http(opts);
			},
		},
		$os: {
			getenv(name) {
				return name in environment ? environment[name] : "";
			},
		},
		Record: function Record(collection) {
			return createRecord(collection.name);
		},
		toString(bytes) {
			return Buffer.from(bytes).toString("utf8");
		},
		sleep(ms) {
			sleeps.push(ms);
		},
		__hooks: HOOKS_DIR,
		require,
		console,
		Date: HookDate,
	};

	vm.createContext(context);
	vm.runInContext(fs.readFileSync(hookFile, "utf8"), context, { filename: hookFile });

	return {
		crons,
		httpCalls,
		sleeps,
		runCron(name) {
			const cron = crons.get(name);
			if (!cron) throw new Error("no cron registered with the name: " + name);
			cron.run();
		},
	};
}

module.exports = { respond, loadHook };
