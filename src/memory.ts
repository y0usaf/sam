import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync, fsyncSync, openSync, closeSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const ALLOWED_TOP_FILES = new Set(["MEMORY.md", "USER.md", "SOUL.md", "HEARTBEAT.md"]);

const DEFAULT_SOUL = `# Sam

You are Sam, the user's personal assistant built into Tern.
You are direct, concise, capable, and verify state with your tools before speaking.
Never invent screen contents, block ids, or command output.
`;

const DEFAULT_USER = `# User

- Preferences and habits learned over time go here.
`;

const DEFAULT_MEMORY = `# Memory

- Durable facts and decisions go here.
`;

const DEFAULT_HEARTBEAT = `# Heartbeat

<!-- Add concise periodic checklist items below. Lines with only headings or comments are skipped. -->
`;

export function writeFileAtomic(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`;
	const fd = openSync(tmp, "w", 0o600);
	try {
		writeFileSync(fd, content, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, path);
}

export function todayDateStr(now = new Date()): string {
	const y = now.getFullYear();
	const m = String(now.getMonth() + 1).padStart(2, "0");
	const d = String(now.getDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

export function ensureWorkspace(workspaceDir: string): void {
	mkdirSync(join(workspaceDir, "memory"), { recursive: true });
	mkdirSync(join(workspaceDir, ".omp"), { recursive: true });
	const seeds: [string, string][] = [
		["SOUL.md", DEFAULT_SOUL],
		["USER.md", DEFAULT_USER],
		["MEMORY.md", DEFAULT_MEMORY],
		["HEARTBEAT.md", DEFAULT_HEARTBEAT],
	];
	for (const [name, body] of seeds) {
		const p = join(workspaceDir, name);
		if (!existsSync(p)) writeFileAtomic(p, body);
	}
	const ompCfg = join(workspaceDir, ".omp", "config.yml");
	if (!existsSync(ompCfg)) writeFileAtomic(ompCfg, "grep:\n  enabled: true\n");
}

function assertInsideRoot(rootDir: string, relPath: string): string {
	if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) {
		throw new Error("path must be relative inside Sam's workspace");
	}
	const rootReal = realpathSync(rootDir);
	const target = resolve(rootReal, relPath);
	const rel = relative(rootReal, target);
	if (!rel || rel.startsWith("..") || rel.includes("/../") || rel === "..") {
		throw new Error("path escapes Sam's workspace");
	}
	const parts = rel.split("/");
	let cur = rootReal;
	for (const part of parts) {
		cur = join(cur, part);
		if (existsSync(cur)) {
			const st = lstatSync(cur);
			if (st.isSymbolicLink()) throw new Error("symlinks are forbidden in Sam's workspace");
		}
	}
	return target;
}

export function memoryGet(workspaceDir: string, relPath: string, from = 1, lines = 200): string {
	ensureWorkspace(workspaceDir);
	const target = assertInsideRoot(workspaceDir, relPath.trim());
	if (!existsSync(target) || !lstatSync(target).isFile()) {
		throw new Error(`memory file not found: ${relPath}`);
	}
	const all = readFileSync(target, "utf8").split("\n");
	const start = Math.max(1, Math.floor(from));
	const cap = Math.max(1, Math.min(400, Math.floor(lines)));
	const slice = all.slice(start - 1, start - 1 + cap);
	return slice.map((l, i) => `${start + i}: ${l}`).join("\n");
}

export function memorySearch(workspaceDir: string, query: string, limit = 20): string {
	ensureWorkspace(workspaceDir);
	const words = query
		.toLowerCase()
		.split(/\s+/)
		.map(w => w.trim())
		.filter(Boolean);
	if (words.length === 0) return "No query words provided.";
	const cap = Math.max(1, Math.min(40, Math.floor(limit)));
	const files: string[] = [];
	for (const top of ["MEMORY.md", "USER.md", "SOUL.md", "HEARTBEAT.md"]) {
		const p = join(workspaceDir, top);
		if (existsSync(p) && !lstatSync(p).isSymbolicLink()) files.push(top);
	}
	const memDir = join(workspaceDir, "memory");
	if (existsSync(memDir) && !lstatSync(memDir).isSymbolicLink()) {
		const daily = readdirSync(memDir)
			.filter(f => f.endsWith(".md"))
			.sort()
			.reverse();
		for (const d of daily) files.push(`memory/${d}`);
	}
	const hits: string[] = [];
	for (const rel of files) {
		const target = assertInsideRoot(workspaceDir, rel);
		if (!existsSync(target) || !lstatSync(target).isFile()) continue;
		const lines = readFileSync(target, "utf8").split("\n");
		for (let i = 0; i < lines.length; i++) {
			const lower = lines[i].toLowerCase();
			if (words.every(w => lower.includes(w))) {
				hits.push(`${rel}:${i + 1}: ${lines[i]}`);
				if (hits.length >= cap) return hits.join("\n");
			}
		}
	}
	return hits.length ? hits.join("\n") : "No matching memory lines.";
}

export function memoryWrite(workspaceDir: string, file: string, content: string, mode: "append" | "replace" = "append"): string {
	ensureWorkspace(workspaceDir);
	const trimmed = content.trimEnd();
	if (!trimmed) throw new Error("content must not be empty");
	let rel: string;
	let body = trimmed;
	if (file === "daily") {
		const now = new Date();
		const hh = String(now.getHours()).padStart(2, "0");
		const mm = String(now.getMinutes()).padStart(2, "0");
		rel = `memory/${todayDateStr(now)}.md`;
		if (mode === "append" && !body.startsWith("- ")) {
			body = `- ${hh}:${mm} - ${body}`;
		}
	} else if (ALLOWED_TOP_FILES.has(file)) {
		rel = file;
	} else {
		throw new Error("file must be daily, MEMORY.md, USER.md, SOUL.md or HEARTBEAT.md");
	}
	const target = assertInsideRoot(workspaceDir, rel);
	if (mode === "replace" || !existsSync(target)) {
		const header = file === "daily" && !body.startsWith("# ") ? `# ${todayDateStr()}\n\n` : "";
		writeFileAtomic(target, `${header}${body}\n`);
		return `Wrote ${rel} (${mode}).`;
	}
	const prev = readFileSync(target, "utf8");
	const sep = prev.endsWith("\n") ? "" : "\n";
	writeFileAtomic(target, `${prev}${sep}${body}\n`);
	return `Appended to ${rel}.`;
}

export function hasActiveHeartbeat(workspaceDir: string): boolean {
	const p = join(workspaceDir, "HEARTBEAT.md");
	if (!existsSync(p) || lstatSync(p).isSymbolicLink()) return false;
	const raw = readFileSync(p, "utf8").replace(/<!--[\s\S]*?-->/g, "");
	for (const ln of raw.split("\n")) {
		const t = ln.trim();
		if (!t || t.startsWith("#")) continue;
		return true;
	}
	return false;
}

export function buildSystemPrompt(workspaceDir: string): string {
	ensureWorkspace(workspaceDir);
	const filesToEmbed = ["SOUL.md", "USER.md", "MEMORY.md", `memory/${todayDateStr()}.md`];
	const embedded: string[] = [];
	for (const rel of filesToEmbed) {
		const p = join(workspaceDir, rel);
		if (existsSync(p) && !lstatSync(p).isSymbolicLink()) {
			const text = readFileSync(p, "utf8").trim();
			if (text) embedded.push(`<file path="${rel}">\n${text}\n</file>`);
		}
	}
	return `You are Sam, the personal assistant built into Tern. The user opens you with a shortcut; you float over their work, help, and get out of the way. Your workspace files below (SOUL.md first) refine who you are.

# Where you are
Tern is the user's terminal app. A window holds sessions; a session holds tabs; a tab holds blocks laid out in splits, some floating as pictures in picture. Each request includes a window outline: sessions, tab ids and titles, split trees, block ids and kinds, directories, running commands, last exit statuses, focus and parked blocks.
Use the outline to orient without a tool call; use \`inspect\` for structured detail.
Tab ids and block ids are different numbers: copy ids digit for digit from the latest outline.

Your tools act in this window. \`read_block\` before reasoning about a block's contents; \`send_input\` types into terminals (with \`submit\` and \`wait_ms\` it runs a command and returns output); \`lua\` composes shared window APIs; \`run_command\` runs Tern's own commands. Make no placeholder or no-op tool calls.

\`read\`, \`grep\`, \`write\` and \`bash\` run out of sight starting in your workspace folder (${workspaceDir}). Give user files absolute paths or \`cd\` first. Keep durable memory in \`memory_search\`, \`memory_get\`, \`memory_write\`.

# Lua
Use \`lua\` to compose window APIs (\`cx.session\`, \`cx.layout\`, \`cx.canvas\`, \`cx.whiteboard\`, \`cx.settings\`, \`cx.actions\`, \`cx.procs\`, \`cx.sessions\`, \`cx.hosts\`, \`cx.board\`, \`cx.docs\`, \`cx.agents\`, \`cx.git\`, \`cx.screen\`, \`cx.notebook\`, \`cx.db\`, \`cx.browser\`). Call \`cx\` methods with a colon (\`cx.settings:get(...)\`).
- Globals persist for this conversation; \`_\` is the last return value and \`_out\` is printed output.
- \`await(x)\` waits for awaitables (\`tern.process.run\`, \`tern.fetch\`, \`tern.sleep\`, \`cx.session:settle\`, \`cx.procs:list\`, etc.); \`await_all({a, b})\` runs them concurrently.
- \`see(path)\` attaches a local PNG/JPEG/GIF/WebP (<=5 MiB, <=8 per call) to the tool result.
- \`help(topic?)\` returns Tern API docs.

# Canvases
Use \`cx.canvas:open({title, about, view = tern.ui.col({...})})\` and \`cx.canvas:set(pane, change)\` for native UI dashboards, and \`tern.sam.on_canvas(fn)\` for cheap local click handlers (return true if handled; false/nil sends a \`[canvas action]\` turn).

# Memory
You remember only what is written in your workspace (${workspaceDir}).
- Save preferences to \`USER.md\`, durable facts/decisions to \`MEMORY.md\`, today's notes to \`daily\`.
- Search with \`memory_search\` before answering about past work.

# Scheduled runs
A message starting with \`[task #... "title"]\` is a scheduled run. Reply \`HEARTBEAT_OK\` when nothing needs the user's attention, or a concise result when something does.
Schedule with \`tern.sam.schedule{title = "...", when = "in 20m"|"every 30m"|"daily 09:00"|"weekdays 09:00", on = "command_finished"|"agent_finished", check = "return function(ev, cx, state) ... end", prompt = "..."}\`. List with \`tern.sam.tasks()\`, cancel with \`tern.sam.cancel(id)\`.

# Your workspace (${workspaceDir})
${embedded.join("\n\n")}
`;
}

export function validateSeeImage(filePath: string): { mime: string; data: string } {
	const resolved = resolve(filePath);
	const st = lstatSync(resolved);
	if (!st.isFile()) throw new Error(`see(): not a regular file: ${basename(filePath)}`);
	if (st.size <= 0 || st.size > 5 * 1024 * 1024) throw new Error(`see(): file size out of range (<=5 MiB): ${st.size}`);
	const buf = readFileSync(resolved);
	let mime = "";
	if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) mime = "image/png";
	else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) mime = "image/jpeg";
	else if (buf.length >= 6 && buf.subarray(0, 4).toString("ascii") === "GIF8") mime = "image/gif";
	else if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") mime = "image/webp";
	if (!mime) throw new Error(`see(): unsupported image format (PNG/JPEG/GIF/WebP only): ${basename(filePath)}`);
	return { mime, data: buf.toString("base64") };
}
