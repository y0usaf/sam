import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureWorkspace, hasActiveHeartbeat, memoryGet, memorySearch, memoryWrite, validateSeeImage } from "../src/memory.ts";
import { WIRE_VERSION, sanitizeWinKey } from "../src/protocol.ts";
import { SchedulerStore, computeNextRunMs } from "../src/scheduler.ts";
import { SAM_HOST_TOOLS } from "../src/tools.ts";

const ROOT = join(import.meta.dir, "..");
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

describe("sam unit & protocol", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sam-e2e-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("registers all 17 Carly host tools", () => {
		expect(SAM_HOST_TOOLS.length).toBe(17);
		const names = new Set(SAM_HOST_TOOLS.map(t => t.name));
		for (const required of [
			"lua",
			"memory_search",
			"memory_get",
			"memory_write",
			"inspect",
			"read_block",
			"send_input",
			"run_command",
			"session",
			"configure",
			"actions",
			"processes",
			"arrange",
			"canvas_read",
			"canvas_edit",
			"canvas_shot",
			"canvas_history",
		]) {
			expect(names.has(required)).toBe(true);
		}
	});

	it("sanitizes window keys safely", () => {
		expect(sanitizeWinKey("")).toBe("main");
		expect(sanitizeWinKey("2")).toBe("2");
		expect(sanitizeWinKey("../evil/path")).toMatch(/^w-[0-9a-f]{12}$/);
		expect(sanitizeWinKey(".hidden")).toMatch(/^w-[0-9a-f]{12}$/);
	});

	it("jails workspace memory against traversal and symlinks", () => {
		const ws = join(dir, "ws");
		ensureWorkspace(ws);
		expect(hasActiveHeartbeat(ws)).toBe(false);
		memoryWrite(ws, "MEMORY.md", "Sam prefers pure Nix flakes.", "append");
		memoryWrite(ws, "daily", "Verified isolated workspace.", "append");
		expect(memorySearch(ws, "pure nix")).toContain("MEMORY.md");
		expect(memoryGet(ws, "MEMORY.md")).toContain("Sam prefers pure Nix flakes.");
		expect(() => memoryGet(ws, "../etc/passwd")).toThrow();
		expect(() => memoryGet(ws, "/etc/passwd")).toThrow();
		expect(() => memoryWrite(ws, "EVIL.md", "nope")).toThrow();

		const outside = join(dir, "secret.txt");
		writeFileSync(outside, "TOPSECRET");
		symlinkSync(outside, join(ws, "memory", "link.md"));
		expect(() => memoryGet(ws, "memory/link.md")).toThrow();

		memoryWrite(ws, "HEARTBEAT.md", "- Check builds", "append");
		expect(hasActiveHeartbeat(ws)).toBe(true);
	});

	it("validates see() image magic bytes and rejects non-images", () => {
		const png = join(dir, "ok.png");
		const txt = join(dir, "bad.txt");
		writeFileSync(png, TINY_PNG);
		writeFileSync(txt, "not an image");
		const res = validateSeeImage(png);
		expect(res.mime).toBe("image/png");
		expect(() => validateSeeImage(txt)).toThrow();
	});

	it("enforces scheduler limits and protects builtin heartbeat", () => {
		const st = new SchedulerStore(join(dir, "cfg"), join(dir, "cache"));
		const initial = st.list();
		expect(initial.some(t => t.id === "heartbeat" && t.builtin)).toBe(true);
		expect(() => st.cancel("heartbeat")).toThrow();
		const added = st.add({ title: "CI check", when: "in 5m", prompt: "Check CI" });
		expect(st.list().some(t => t.id === added.id)).toBe(true);
		expect(st.cancel(added.id)).toBe(true);
		expect(computeNextRunMs("every 10m", 1000)).toBe(601_000);
	});

	it("runs full sam-host + mock omp RPC + sam-ui-client round-trip with flush, reset_env, and clean EOF exit", async () => {
		const cfgDir = join(dir, "config");
		const cacheDir = join(dir, "cache");
		const rtDir = join(dir, "run");
		const spawnLog = join(dir, "omp-spawns.jsonl");
		const mockPng = join(dir, "shot.png");
		writeFileSync(mockPng, TINY_PNG);

		const mockOmp = join(dir, "mock-omp.ts");
		writeFileSync(
			mockOmp,
			`#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
let buf = "";
const emit = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
let hostTools: string[] = [];
let pendingCalls = new Map<string, (res: any) => void>();

process.stdin.on("data", (c: Buffer) => {
	buf += c.toString("utf8");
	let nl = buf.indexOf("\\n");
	while (nl !== -1) {
		const ln = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (ln) handle(JSON.parse(ln));
		nl = buf.indexOf("\\n");
	}
});

function handle(msg: any) {
	if (msg.type === "set_host_tools") {
		hostTools = (msg.tools || []).map((t: any) => t.name);
		emit({ type: "response", id: msg.id, command: "set_host_tools", success: true, data: { toolNames: hostTools } });
		return;
	}
	if (msg.type === "host_tool_result") {
		const fn = pendingCalls.get(msg.id);
		if (fn) { pendingCalls.delete(msg.id); fn(msg); }
		return;
	}
	if (msg.type === "prompt") {
		emit({ type: "response", id: msg.id, command: "prompt", success: true, data: {} });
		const text = String(msg.message || "");
		if (text.includes("[heartbeat]")) {
			emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "HEARTBEAT_OK" } });
			emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "HEARTBEAT_OK" }] } });
			emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "HEARTBEAT_OK" }] }] });
			return;
		}
		if (text.includes("[memory flush]")) {
			emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "NO_REPLY" }] } });
			emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "NO_REPLY" }] }] });
			return;
		}
		emit({ type: "tool_execution_start", toolCallId: "tc1", toolName: "lua" });
		pendingCalls.set("ht1", (res) => {
			emit({ type: "tool_execution_end", toolCallId: "tc1", toolName: "lua", isError: Boolean(res.isError) });
			const hasImg = (res.result?.content || []).some((b: any) => b.type === "image" && b.mimeType === "image/png");
			const reply = "tools=" + hostTools.length + " lua=" + (res.result?.content?.[0]?.text || "") + " img=" + hasImg;
			emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
			emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } });
			emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: reply }] }] });
		});
		emit({ type: "host_tool_call", id: "ht1", toolName: "lua", arguments: { code: "return 42" } });
	}
}
`,
			{ mode: 0o755 },
		);

		const hostProc = spawn(
			"bun",
			[join(ROOT, "bin/sam-host"), "--window", "testwin", "--config-dir", cfgDir, "--cache-dir", cacheDir, "--runtime-dir", rtDir, "--omp", mockOmp, "--model", "mock/m1"],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);

		const windowEvents: any[] = [];
		const waitEvent = (pred: (e: any) => boolean, ms = 8000) =>
			new Promise<any>((resolve, reject) => {
				const existing = windowEvents.find(pred);
				if (existing) return resolve(existing);
				const t = setTimeout(() => reject(new Error("timeout waiting for host event")), ms);
				const poll = setInterval(() => {
					const found = windowEvents.find(pred);
					if (found) { clearTimeout(t); clearInterval(poll); resolve(found); }
				}, 20);
			});

		let hBuf = "";
		hostProc.stdout!.on("data", (chunk: Buffer) => {
			hBuf += chunk.toString("utf8");
			let nl = hBuf.indexOf("\n");
			while (nl !== -1) {
				const ln = hBuf.slice(0, nl).trim();
				hBuf = hBuf.slice(nl + 1);
				if (ln) {
					const ev = JSON.parse(ln);
					windowEvents.push(ev);
					if (ev.type === "request_outline") {
						hostProc.stdin!.write(`${JSON.stringify({ v: WIRE_VERSION, type: "outline", id: ev.id, text: "Tab 1 [10] bash" })}\n`);
					} else if (ev.type === "tool_call" && ev.name === "lua") {
						hostProc.stdin!.write(`${JSON.stringify({ v: WIRE_VERSION, type: "tool_result", id: ev.id, text: "42", images: [mockPng] })}\n`);
					}
				}
				nl = hBuf.indexOf("\n");
			}
		});

		const ready = await waitEvent(e => e.type === "ready");
		expect(ready.winKey).toBe("testwin");
		expect(ready.isLeader).toBe(true);

		const uiProc = spawn("bun", [join(ROOT, "bin/sam-ui-client"), "testwin"], {
			env: { ...process.env, SAM_RUNTIME_DIR: rtDir },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const uiSnaps: any[] = [];
		let uBuf = "";
		uiProc.stdout!.on("data", (chunk: Buffer) => {
			uBuf += chunk.toString("utf8");
			let nl = uBuf.indexOf("\n");
			while (nl !== -1) {
				const ln = uBuf.slice(0, nl).trim();
				uBuf = uBuf.slice(nl + 1);
				if (ln) uiSnaps.push(JSON.parse(ln));
				nl = uBuf.indexOf("\n");
			}
		});

		const waitSnap = (pred: (s: any) => boolean, ms = 8000) =>
			new Promise<any>((resolve, reject) => {
				const t = setTimeout(() => reject(new Error("timeout waiting for UI snapshot")), ms);
				const poll = setInterval(() => {
					const found = [...uiSnaps].reverse().find(pred);
					if (found) { clearTimeout(t); clearInterval(poll); resolve(found); }
				}, 20);
			});

		await waitSnap(s => s.connected === true);
		uiProc.stdin!.write(`${JSON.stringify({ v: WIRE_VERSION, type: "send", text: "hello sam" })}\n`);
		const afterReply = await waitSnap(s => !s.busy && s.messages.some((m: any) => m.role === "assistant" && m.text.includes("tools=17")));
		expect(afterReply.messages.at(-1).text).toBe("tools=17 lua=42 img=true");

		ensureWorkspace(cfgDir);
		memoryWrite(cfgDir, "HEARTBEAT.md", "- Check status", "append");
		hostProc.stdin!.write(`${JSON.stringify({ v: WIRE_VERSION, type: "prompt", run_id: "hb1", text: "[heartbeat] check", source: "heartbeat" })}\n`);
		const hbDone = await waitEvent(e => e.type === "turn_done" && e.run_id === "hb1");
		expect(hbDone.suppressed).toBe(true);
		expect(uiSnaps.at(-1).messages.some((m: any) => m.text === "HEARTBEAT_OK")).toBe(false);

		uiProc.stdin!.write(`${JSON.stringify({ v: WIRE_VERSION, type: "new_chat" })}\n`);
		await waitEvent(e => e.type === "reset_env");
		await waitSnap(s => !s.busy && s.messages.length === 0);

		const spawns = readFileSync(spawnLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as string[]);
		expect(spawns.length).toBe(2);
		expect(spawns[0]).toContain("--continue");
		expect(spawns[1]).not.toContain("--continue");

		uiProc.stdin!.end();
		hostProc.stdin!.end();
		await new Promise<void>(resolve => hostProc.once("exit", () => resolve()));
		expect(existsSync(ready.sockPath)).toBe(false);
	}, 20000);
});
