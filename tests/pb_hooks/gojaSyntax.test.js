const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const FOLDERS = [".pb_hooks", ".pb_migrations"];
const BANNED = [
	"?.",
	"??",
	".matchAll(",
	".at(",
	"Object.hasOwn",
	"structuredClone",
	"async ",
	"await ",
	"import ",
	"export ",
];

function listJs(dir) {
	const files = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) files.push(...listJs(full));
		else if (entry.name.endsWith(".js")) files.push(full);
	}
	return files;
}

test("hook and migration files avoid syntax goja cannot run", () => {
	const problems = [];
	for (const folder of FOLDERS) {
		const dir = path.join(ROOT, folder);
		if (!fs.existsSync(dir)) continue;
		for (const file of listJs(dir)) {
			const source = fs.readFileSync(file, "utf8");
			for (const token of BANNED) {
				if (source.includes(token)) problems.push(`${path.relative(ROOT, file)} contains "${token}"`);
			}
		}
	}
	assert.deepStrictEqual(problems, []);
});
