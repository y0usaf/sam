import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	buildSystemPrompt,
	ensureWorkspace,
	hasActiveHeartbeat,
	memoryGet,
	memorySearch,
	memoryWrite,
	validateSeeImage,
	writeFileAtomic,
} from "./memory.ts";
import {
	WIRE_VERSION,
	isWireV1,
	sanitizeWinKey,
	type HostToWindow,
	type PromptSource,
	type UiMessage,
	type UiSnapshot,
	type UiToolCall,
	type UiToHost,
	type WindowToHost,
} from "./protocol.ts";
import { OmpRpcClient, extractText } from "./rpc.ts";
import { SchedulerStore, computeNextRunMs } from "./scheduler.ts";
import { SAM_HOST_TOOLS } from "./tools.ts";
import { renderWhiteboardPng } from "./canvas-render.ts";

interface QueuedPrompt {
	run_id: string;
	text: string;
	source: PromptSource;
	task_id?: string;
}

export interface HostConfig {
	winKey: string;
	configDir: string;
	cacheDir: string;
	runtimeDir: string;
	ompBin: string;
	model: string;
}

class FlockGuard {
	#proc: ReturnType<typeof spawn> | null = null;
	#held = false;

	get held(): boolean {
		return this.#held;
	}

	async tryAcquire(lockPath: string): Promise<boolean> {
		mkdirSync(join(lockPath, ".."), { recursive: true });
		return new Promise(resolve => {
			const child = spawn("flock", ["-n", lockPath, "sh", "-c", "echo ACQ; read _"], {
				stdio: ["pipe", "pipe", "ignore"],
			});
			let settled = false;
			const done = (ok: boolean) => {
				if (settled) return;
				settled = true;
				this.#held = ok;
				if (!ok) {
					try { child.kill("SIGKILL"); } catch {}
				} else {
					this.#proc = child;
				}
				resolve(ok);
			};
			child.stdout?.on("data", (buf: Buffer) => {
				if (buf.toString("utf8").includes("ACQ")) done(true);
			});
			child.once("exit", () => {
				if (!settled) done(false);
				else this.#held = false;
			});
			child.once("error", () => done(false));
			const t = setTimeout(() => done(false), 3000);
			t.unref();
		});
	}

	release(): void {
		this.#held = false;
		const p = this.#proc;
		this.#proc = null;
		if (p) {
			try { p.stdin?.end(); } catch {}
			try { p.kill("SIGTERM"); } catch {}
		}
	}
}

export class SamHost {
	#cfg: HostConfig;
	#sockPath: string;
	#sessionDir: string;
	#systemPromptPath: string;
	#scheduler: SchedulerStore;
	#ownerLock = new FlockGuard();
	#leaderLock = new FlockGuard();
	#rpc: OmpRpcClient;
	#server: Server | null = null;
	#uiClients = new Set<Socket>();
	#messages: UiMessage[] = [];
	#streaming = "";
	#activeTools: UiToolCall[] = [];
	#error: string | undefined;
	#busy = false;
	#queue: QueuedPrompt[] = [];
	#activeTurn: {
		run_id: string;
		source: PromptSource;
		buffered: boolean;
		lastAssistantText: string;
		errorMessage?: string;
		aborted: boolean;
		resolve: () => void;
	} | null = null;
	#pendingWindowTools = new Map<string, { resolve: (res: { text: string; isError: boolean; images: string[] }) => void; timer: ReturnType<typeof setTimeout> }>();
	#pendingOutlines = new Map<string, { resolve: (text: string) => void; timer: ReturnType<typeof setTimeout> }>();
	#cachedOutline = "";
	#canvasHistory = new Map<string, { ts: string; edits: unknown[] }[]>();
	#seq = 0;
	#streamThrottle: ReturnType<typeof setTimeout> | null = null;
	#closing = false;
	#resetting = false;
	#drainPromise: Promise<void> | null = null;
	#leaderTimer: ReturnType<typeof setInterval> | null = null;

	constructor(cfg: HostConfig) {
		this.#cfg = cfg;
		this.#sockPath = join(cfg.runtimeDir, `win-${cfg.winKey}.sock`);
		this.#sessionDir = join(cfg.cacheDir, cfg.winKey, "sessions");
		this.#systemPromptPath = join(cfg.cacheDir, cfg.winKey, "system.md");
		this.#scheduler = new SchedulerStore(cfg.configDir, cfg.cacheDir);

		this.#rpc = new OmpRpcClient({
			onStreamDelta: delta => {
				if (!this.#activeTurn) return;
				this.#streaming += delta;
				if (!this.#activeTurn.buffered) this.#scheduleUiBroadcast();
			},
			onToolStart: (id, name) => {
				this.#activeTools.push({ id, name, status: "running" });
				if (this.#activeTurn && !this.#activeTurn.buffered) this.#broadcastUi();
			},
			onToolEnd: (id, _name, isError) => {
				const t = this.#activeTools.find(x => x.id === id);
				if (t) t.status = isError ? "error" : "ok";
				if (this.#activeTurn && !this.#activeTurn.buffered) this.#broadcastUi();
			},
			onAssistantMessage: (text, stopReason, errorMessage) => {
				if (!this.#activeTurn) return;
				if (text) this.#activeTurn.lastAssistantText = text;
				if (stopReason === "error" || errorMessage) {
					this.#activeTurn.errorMessage = errorMessage || "provider error";
				}
				if (stopReason === "aborted") {
					this.#activeTurn.aborted = true;
				}
			},
			onAgentEnd: messages => {
				if (!this.#activeTurn) return;
				if (!this.#activeTurn.lastAssistantText && messages.length > 0) {
					for (let i = messages.length - 1; i >= 0; i--) {
						const txt = extractText(messages[i]);
						if (txt) {
							this.#activeTurn.lastAssistantText = txt;
							break;
						}
					}
				}
				const turn = this.#activeTurn;
				this.#activeTurn = null;
				turn.resolve();
			},
			onHostToolCall: (id, name, args) => this.#handleHostTool(id, name, args),
			onExit: (_code, _signal, stderrTail) => {
				if (this.#closing) return;
				if (this.#activeTurn) {
					this.#activeTurn.errorMessage = stderrTail.trim() || "omp rpc exited unexpectedly";
					const turn = this.#activeTurn;
					this.#activeTurn = null;
					turn.resolve();
				}
			},
		});
	}

	async start(): Promise<void> {
		ensureWorkspace(this.#cfg.configDir);
		mkdirSync(this.#sessionDir, { recursive: true });
		mkdirSync(this.#cfg.runtimeDir, { recursive: true });

		const gotOwner = await this.#ownerLock.tryAcquire(join(this.#cfg.cacheDir, this.#cfg.winKey, "owner.lock"));
		if (!gotOwner) {
			throw new Error(`another sam-host already owns window key "${this.#cfg.winKey}"`);
		}

		await this.#leaderLock.tryAcquire(join(this.#cfg.runtimeDir, "scheduler.lock"));
		this.#leaderTimer = setInterval(async () => {
			if (!this.#leaderLock.held && !this.#closing) {
				const won = await this.#leaderLock.tryAcquire(join(this.#cfg.runtimeDir, "scheduler.lock"));
				if (won) this.#sendWindow({ v: WIRE_VERSION, type: "state_summary", busy: this.#busy, isLeader: true });
			}
		}, 10_000);
		this.#leaderTimer.unref();

		this.#writeSystemPrompt();
		await this.#startUiSocket();
		await this.#spawnRpc(true);

		this.#sendWindow({
			v: WIRE_VERSION,
			type: "ready",
			winKey: this.#cfg.winKey,
			sockPath: this.#sockPath,
			model: this.#cfg.model,
			isLeader: this.#leaderLock.held,
		});
		this.#broadcastUi();
	}

	#writeSystemPrompt(): void {
		const prompt = buildSystemPrompt(this.#cfg.configDir);
		writeFileAtomic(this.#systemPromptPath, prompt);
	}

	async #spawnRpc(continueSession: boolean): Promise<void> {
		await this.#rpc.start({
			ompBin: this.#cfg.ompBin,
			cwd: this.#cfg.configDir,
			model: this.#cfg.model,
			systemPromptPath: this.#systemPromptPath,
			sessionDir: this.#sessionDir,
			continueSession,
			tools: SAM_HOST_TOOLS,
		});
	}

	async #startUiSocket(): Promise<void> {
		if (existsSync(this.#sockPath)) {
			try { unlinkSync(this.#sockPath); } catch {}
		}
		this.#server = createServer(sock => {
			this.#uiClients.add(sock);
			this.#sendUi(sock, this.#makeSnapshot());
			let buf = "";
			sock.on("data", (chunk: Buffer) => {
				buf += chunk.toString("utf8");
				let nl = buf.indexOf("\n");
				while (nl !== -1) {
					const line = buf.slice(0, nl).replace(/\r$/, "");
					buf = buf.slice(nl + 1);
					if (line) this.#handleUiLine(line);
					nl = buf.indexOf("\n");
				}
			});
			sock.on("close", () => this.#uiClients.delete(sock));
			sock.on("error", () => this.#uiClients.delete(sock));
		});
		try { chmodSync(this.#cfg.runtimeDir, 0o700); } catch {}
		await new Promise<void>((resolve, reject) => {
			this.#server!.once("error", reject);
			this.#server!.listen(this.#sockPath, () => {
				try { chmodSync(this.#sockPath, 0o600); } catch {}
				resolve();
			});
		});
	}

	#makeSnapshot(): UiSnapshot {
		return {
			v: WIRE_VERSION,
			type: "snapshot",
			connected: true,
			busy: this.#busy,
			model: this.#cfg.model,
			winKey: this.#cfg.winKey,
			messages: this.#messages.slice(-80),
			streaming: this.#streaming,
			activeTools: this.#activeTools.slice(-12),
			...(this.#error ? { error: this.#error } : {}),
		};
	}

	#sendUi(sock: Socket, msg: UiSnapshot): void {
		if (sock.writable) {
			try { sock.write(`${JSON.stringify(msg)}\n`); } catch {}
		}
	}

	#broadcastUi(): void {
		if (this.#streamThrottle) {
			clearTimeout(this.#streamThrottle);
			this.#streamThrottle = null;
		}
		const snap = this.#makeSnapshot();
		for (const sock of this.#uiClients) this.#sendUi(sock, snap);
	}

	#scheduleUiBroadcast(): void {
		if (this.#streamThrottle) return;
		this.#streamThrottle = setTimeout(() => {
			this.#streamThrottle = null;
			this.#broadcastUi();
		}, 50);
		this.#streamThrottle.unref();
	}

	#sendWindow(msg: HostToWindow): void {
		try {
			process.stdout.write(`${JSON.stringify(msg)}\n`);
		} catch {}
	}

	#handleUiLine(line: string): void {
		let obj: unknown;
		try { obj = JSON.parse(line); } catch { return; }
		if (!isWireV1(obj)) return;
		const msg = obj as UiToHost;
		if (msg.type === "send" && typeof msg.text === "string" && msg.text.trim()) {
			const trimmed = msg.text.trim();
			if (trimmed.startsWith("/")) {
				void this.#handleSlashCommand(trimmed);
			} else {
				this.enqueuePrompt({ run_id: `u${++this.#seq}`, text: trimmed, source: "user" });
			}
		} else if (msg.type === "stop") {
			void this.#abortActive();
		} else if (msg.type === "new_chat") {
			void this.#handleNewChat();
		}
	}

	handleWindowLine(line: string): void {
		let obj: unknown;
		try { obj = JSON.parse(line); } catch { return; }
		if (!isWireV1(obj)) return;
		const msg = obj as WindowToHost;
		if (msg.type === "outline" && typeof msg.id === "string") {
			this.#cachedOutline = msg.text;
			const p = this.#pendingOutlines.get(msg.id);
			if (p) {
				clearTimeout(p.timer);
				this.#pendingOutlines.delete(msg.id);
				p.resolve(msg.text);
			}
		} else if (msg.type === "tool_result" && typeof msg.id === "string") {
			const p = this.#pendingWindowTools.get(msg.id);
			if (p) {
				clearTimeout(p.timer);
				this.#pendingWindowTools.delete(msg.id);
				p.resolve({
					text: msg.text,
					isError: Boolean(msg.isError),
					images: Array.isArray(msg.images) ? msg.images.filter((x): x is string => typeof x === "string") : [],
				});
			}
		} else if (msg.type === "prompt") {
			if (msg.source === "heartbeat" && !hasActiveHeartbeat(this.#cfg.configDir)) {
				this.#sendWindow({ v: WIRE_VERSION, type: "turn_done", run_id: msg.run_id, status: "ok", suppressed: true });
				return;
			}
			this.enqueuePrompt({ run_id: msg.run_id, text: msg.text, source: msg.source, task_id: msg.task_id });
		} else if (msg.type === "abort") {
			void this.#abortActive(msg.run_id);
		} else if (msg.type === "new_chat") {
			void this.#handleNewChat();
		} else if (msg.type === "model_set" && typeof msg.model === "string" && msg.model.trim()) {
			this.#cfg.model = msg.model.trim();
			const cfgPath = join(this.#cfg.configDir, "config.json");
			writeFileAtomic(cfgPath, `${JSON.stringify({ model: this.#cfg.model }, null, 2)}\n`);
			this.#broadcastUi();
		} else if (msg.type === "schedule_op") {
			this.#handleScheduleOp(msg);
		}
	}

	#handleScheduleOp(msg: Extract<WindowToHost, { type: "schedule_op" }>): void {
		try {
			if (msg.op === "list") {
				this.#sendWindow({ v: WIRE_VERSION, type: "schedule_res", id: msg.id, ok: true, data: this.#scheduler.list() });
			} else if (msg.op === "add") {
				const task = this.#scheduler.add((msg.payload || {}) as Parameters<SchedulerStore["add"]>[0]);
				this.#sendWindow({ v: WIRE_VERSION, type: "schedule_res", id: msg.id, ok: true, data: task });
			} else if (msg.op === "cancel") {
				const p = (msg.payload || {}) as { id?: string };
				const removed = this.#scheduler.cancel(String(p.id || ""));
				this.#sendWindow({ v: WIRE_VERSION, type: "schedule_res", id: msg.id, ok: true, data: { removed } });
			} else if (msg.op === "record_run") {
				const p = (msg.payload || {}) as {
					task_id: string;
					title: string;
					status: "ok" | "error" | "aborted" | "suppressed";
					summary?: string;
					when?: string;
					state?: Record<string, unknown>;
					end_task?: boolean;
				};
				const nextMs = p.end_task ? null : p.when ? computeNextRunMs(p.when) : undefined;
				this.#scheduler.recordRun(
					{ task_id: p.task_id, title: p.title, ts: new Date().toISOString(), status: p.status, summary: p.summary },
					nextMs,
					p.state,
				);
				this.#sendWindow({ v: WIRE_VERSION, type: "schedule_res", id: msg.id, ok: true });
			}
		} catch (err) {
			this.#sendWindow({
				v: WIRE_VERSION,
				type: "schedule_res",
				id: msg.id,
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	async #handleSlashCommand(raw: string): Promise<void> {
		const space = raw.indexOf(" ");
		const cmd = (space === -1 ? raw : raw.slice(0, space)).toLowerCase();
		const arg = (space === -1 ? "" : raw.slice(space + 1)).trim();
		const reply = (text: string) => {
			this.#messages.push({ id: `m${++this.#seq}`, role: "notice", text, ts: Date.now() });
			this.#broadcastUi();
		};

		if (cmd === "/new" || cmd === "/clear") {
			await this.#handleNewChat();
			return;
		}
		if (cmd === "/help") {
			reply("Commands: /model [provider/id] · /thinking <off|minimal|low|medium|high|xhigh> · /compact · /new · /tasks · /memory · /help");
			return;
		}
		if (cmd === "/tasks") {
			const list = this.#scheduler.list();
			const lines = list.map(t => `#${t.id} ${t.title} (${t.when || t.on || "event"})${t.builtin ? " [built-in]" : ""}`);
			reply(lines.length ? lines.join("\n") : "No scheduled tasks.");
			return;
		}
		if (cmd === "/memory") {
			try {
				const txt = memoryGet(this.#cfg.configDir, "MEMORY.md", 1, 40).trim();
				reply(txt || "MEMORY.md is empty.");
			} catch (err) {
				reply(`Memory error: ${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		if (cmd === "/model") {
			if (!arg) {
				let avail = "";
				try {
					const res = await this.#rpc.request({ type: "get_available_models" }, 10_000) as { models?: Array<{ provider?: string; id?: string }> } | undefined;
					const ids = (res?.models || []).slice(0, 12).map(m => m.provider && m.id ? `${m.provider}/${m.id}` : String(m.id || "")).filter(Boolean);
					if (ids.length) avail = `\nAvailable: ${ids.join(", ")}`;
				} catch {}
				reply(`Model: ${this.#cfg.model || "(default)"}${avail}`);
				return;
			}
			const slash = arg.indexOf("/");
			const provider = slash === -1 ? "" : arg.slice(0, slash);
			const modelId = slash === -1 ? arg : arg.slice(slash + 1);
			try {
				if (provider && modelId) {
					await this.#rpc.request({ type: "set_model", provider, modelId }, 15_000);
				} else {
					const res = await this.#rpc.request({ type: "get_available_models" }, 10_000) as { models?: Array<{ provider?: string; id?: string }> } | undefined;
					const match = (res?.models || []).find(m => m.id === modelId);
					if (!match?.provider || !match?.id) throw new Error(`Unknown model: ${arg} (use provider/modelId)`);
					await this.#rpc.request({ type: "set_model", provider: match.provider, modelId: match.id }, 15_000);
				}
				this.#cfg.model = arg;
				writeFileAtomic(join(this.#cfg.configDir, "config.json"), `${JSON.stringify({ model: this.#cfg.model }, null, 2)}\n`);
				reply(`Switched model to ${this.#cfg.model}`);
			} catch (err) {
				reply(`Model switch failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		if (cmd === "/thinking") {
			if (!arg) {
				reply("Usage: /thinking <off|minimal|low|medium|high|xhigh>");
				return;
			}
			try {
				await this.#rpc.request({ type: "set_thinking_level", level: arg }, 10_000);
				reply(`Thinking level set to ${arg}`);
			} catch (err) {
				reply(`Failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		if (cmd === "/compact") {
			try {
				await this.#rpc.request({ type: "compact", ...(arg ? { customInstructions: arg } : {}) }, 60_000);
				reply("Compacted conversation.");
			} catch (err) {
				reply(`Compact failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		this.enqueuePrompt({ run_id: `u${++this.#seq}`, text: raw, source: "user" });
	}

	enqueuePrompt(item: QueuedPrompt): void {
		this.#queue.push(item);
		if (!this.#busy && !this.#resetting) this.#drainPromise = this.#drainQueue();
	}

	async #abortActive(runId?: string): Promise<void> {
		if (runId) {
			const qIdx = this.#queue.findIndex(q => q.run_id === runId);
			if (qIdx !== -1) {
				this.#queue.splice(qIdx, 1);
				this.#sendWindow({ v: WIRE_VERSION, type: "turn_done", run_id: runId, status: "aborted", suppressed: true });
				return;
			}
			if (this.#activeTurn && this.#activeTurn.run_id !== runId) return;
		}
		if (this.#activeTurn) {
			this.#activeTurn.aborted = true;
			await this.#rpc.abort();
		}
	}

	async #handleNewChat(): Promise<void> {
		if (this.#resetting) return;
		this.#resetting = true;
		try {
			this.#queue = [];
			if (this.#busy) await this.#abortActive();
			if (this.#drainPromise) await this.#drainPromise.catch(() => {});
			if (this.#messages.length > 0 && this.#rpc.alive) {
				await this.#runOne({
					run_id: `flush-${++this.#seq}`,
					text: "[memory flush] This conversation is about to be archived and a new one starts. Save what is worth keeping with memory_write, then reply NO_REPLY.",
					source: "flush",
				});
			}
			this.#messages = [];
			this.#streaming = "";
			this.#activeTools = [];
			this.#error = undefined;
			this.#writeSystemPrompt();
			this.#sendWindow({ v: WIRE_VERSION, type: "reset_env" });
			await this.#spawnRpc(false);
			this.#broadcastUi();
		} finally {
			this.#resetting = false;
			if (this.#queue.length > 0 && !this.#busy && !this.#closing) {
				this.#drainPromise = this.#drainQueue();
			}
		}
	}

	async #requestOutline(): Promise<string> {
		const id = `o${++this.#seq}`;
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				if (this.#pendingOutlines.delete(id)) resolve(this.#cachedOutline);
			}, 500);
			timer.unref();
			this.#pendingOutlines.set(id, { resolve, timer });
			this.#sendWindow({ v: WIRE_VERSION, type: "request_outline", id });
		});
	}

	async #drainQueue(): Promise<void> {
		if (this.#busy) return;
		this.#busy = true;
		this.#sendWindow({ v: WIRE_VERSION, type: "state_summary", busy: true, isLeader: this.#leaderLock.held });
		try {
			while (this.#queue.length > 0 && !this.#closing) {
				const item = this.#queue.shift()!;
				await this.#runOne(item);
			}
		} finally {
			this.#busy = false;
			this.#sendWindow({ v: WIRE_VERSION, type: "state_summary", busy: false, isLeader: this.#leaderLock.held });
			this.#broadcastUi();
		}
	}

	async #runOne(item: QueuedPrompt): Promise<void> {
		const buffered = item.source === "heartbeat" || item.source === "flush";
		this.#streaming = "";
		this.#activeTools = [];
		this.#error = undefined;
		if (!buffered) {
			this.#messages.push({ id: `m${++this.#seq}`, role: "user", text: item.text, ts: Date.now() });
			this.#broadcastUi();
		}

		if (!this.#rpc.alive) {
			this.#writeSystemPrompt();
			await this.#spawnRpc(true);
		}

		const outline = item.source === "flush" ? "" : await this.#requestOutline();
		const fullPrompt = outline ? `[Window outline]\n${outline}\n\n${item.text}` : item.text;

		let turnRef!: NonNullable<SamHost["#activeTurn"]>;
		const done = new Promise<void>(resolve => {
			turnRef = {
				run_id: item.run_id,
				source: item.source,
				buffered,
				lastAssistantText: "",
				aborted: false,
				resolve,
			};
			this.#activeTurn = turnRef;
		});

		const ceilingMs = item.source === "flush" ? 30_000 : item.source === "task" || item.source === "heartbeat" ? 180_000 : 0;
		let ceilingTimer: ReturnType<typeof setTimeout> | null = null;
		if (ceilingMs > 0) {
			ceilingTimer = setTimeout(() => {
				if (this.#activeTurn && this.#activeTurn.run_id === item.run_id) {
					this.#activeTurn.aborted = true;
					void this.#rpc.abort();
				}
			}, ceilingMs);
			ceilingTimer.unref();
		}

		try {
			await this.#rpc.prompt(fullPrompt);
			await done;
		} catch (err) {
			turnRef.errorMessage = err instanceof Error ? err.message : String(err);
			if (this.#activeTurn === turnRef) this.#activeTurn = null;
			turnRef.resolve();
		} finally {
			if (ceilingTimer) clearTimeout(ceilingTimer);
		}

		const replyText = (turnRef.lastAssistantText || this.#streaming || "").trim();
		const toolsCopy = this.#activeTools.slice();
		this.#streaming = "";
		this.#activeTools = [];
		if (turnRef.errorMessage) this.#error = turnRef.errorMessage;

		const suppressed =
			(item.source === "flush") ||
			(item.source === "heartbeat" && !turnRef.errorMessage && (!replyText || replyText === "HEARTBEAT_OK"));

		if (!suppressed) {
			if (item.source === "heartbeat") {
				this.#messages.push({ id: `m${++this.#seq}`, role: "notice", text: "Heartbeat", ts: Date.now() });
			}
			if (replyText) {
				this.#messages.push({
					id: `m${++this.#seq}`,
					role: "assistant",
					text: replyText,
					ts: Date.now(),
					...(toolsCopy.length ? { tools: toolsCopy } : {}),
				});
			}
		}
		this.#broadcastUi();
		this.#sendWindow({
			v: WIRE_VERSION,
			type: "turn_done",
			run_id: item.run_id,
			status: turnRef.aborted ? "aborted" : turnRef.errorMessage ? "error" : "ok",
			suppressed,
			...(replyText ? { text: replyText } : {}),
			...(turnRef.errorMessage ? { error: turnRef.errorMessage } : {}),
		});
	}

	async #handleHostTool(id: string, name: string, args: Record<string, unknown>): Promise<{ content: unknown[]; isError?: boolean }> {
		if (name === "memory_search") {
			const out = memorySearch(this.#cfg.configDir, String(args.query || ""), typeof args.limit === "number" ? args.limit : 20);
			return { content: [{ type: "text", text: out }] };
		}
		if (name === "memory_get") {
			const out = memoryGet(
				this.#cfg.configDir,
				String(args.path || ""),
				typeof args.from === "number" ? args.from : 1,
				typeof args.lines === "number" ? args.lines : 200,
			);
			return { content: [{ type: "text", text: out }] };
		}
		if (name === "memory_write") {
			const mode = args.mode === "replace" ? "replace" : "append";
			const out = memoryWrite(this.#cfg.configDir, String(args.file || ""), String(args.content || ""), mode);
			this.#writeSystemPrompt();
			return { content: [{ type: "text", text: out }] };
		}
		if (name === "canvas_shot") {
			const readRes = await this.#callWindowTool("canvas_read", {
				...(args.pane !== undefined ? { pane: args.pane } : {}),
				...(args.ids !== undefined ? { ids: args.ids } : {}),
				...(args.area !== undefined ? { area: args.area } : {}),
			}, 15_000);
			if (readRes.isError) return { content: [{ type: "text", text: readRes.text }], isError: true };
			let stateObj: Record<string, unknown> = {};
			try { stateObj = JSON.parse(readRes.text); } catch {}
			const rendered = renderWhiteboardPng(stateObj as Parameters<typeof renderWhiteboardPng>[0], args.area as Parameters<typeof renderWhiteboardPng>[1]);
			const content: unknown[] = [{ type: "text", text: rendered.summary }];
			if (rendered.pngPath) {
				try {
					const img = validateSeeImage(rendered.pngPath);
					content.push({ type: "image", data: img.data, mimeType: img.mime });
				} finally {
					try { unlinkSync(rendered.pngPath); } catch {}
				}
			}
			return { content };
		}
		if (name === "canvas_history") {
			const paneKey = String(args.pane ?? "focused");
			const hist = this.#canvasHistory.get(paneKey) ?? [];
			const action = String(args.action || "list");
			if (action === "list") {
				const cap = typeof args.steps === "number" ? args.steps : 20;
				const slice = hist.slice(-cap).reverse();
				return { content: [{ type: "text", text: slice.length ? JSON.stringify(slice, null, 2) : "No Sam canvas_edit steps recorded for this canvas." }] };
			}
			return { content: [{ type: "text", text: `WhiteboardCx does not expose native ${action}; Sam recorded ${hist.length} edit batch(es) on pane ${paneKey}.` }] };
		}

		const timeoutMs = name === "lua" && typeof args.timeout_ms === "number" ? Math.min(125_000, args.timeout_ms + 5000) : 65_000;
		const res = await this.#callWindowTool(name, args, timeoutMs);
		if (name === "canvas_edit" && !res.isError && Array.isArray(args.edits)) {
			const paneKey = String(args.pane ?? "focused");
			const list = this.#canvasHistory.get(paneKey) ?? [];
			list.push({ ts: new Date().toISOString(), edits: args.edits });
			if (list.length > 50) list.shift();
			this.#canvasHistory.set(paneKey, list);
		}
		const content: unknown[] = [{ type: "text", text: res.text || "(ok)" }];
		for (const imgPath of res.images.slice(0, 8)) {
			try {
				const img = validateSeeImage(imgPath);
				content.push({ type: "image", data: img.data, mimeType: img.mime });
			} catch (err) {
				content.push({ type: "text", text: `see() error: ${err instanceof Error ? err.message : String(err)}` });
			}
		}
		return { content, isError: res.isError };
	}

	#callWindowTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<{ text: string; isError: boolean; images: string[] }> {
		const id = `wt${++this.#seq}`;
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				if (this.#pendingWindowTools.delete(id)) {
					resolve({ text: `window tool ${name} timed out after ${timeoutMs}ms`, isError: true, images: [] });
				}
			}, timeoutMs);
			timer.unref();
			this.#pendingWindowTools.set(id, { resolve, timer });
			this.#sendWindow({ v: WIRE_VERSION, type: "tool_call", id, name, arguments: args });
		});
	}

	shutdown(): void {
		if (this.#closing) return;
		this.#closing = true;
		if (this.#leaderTimer) clearInterval(this.#leaderTimer);
		if (this.#streamThrottle) clearTimeout(this.#streamThrottle);
		this.#rpc.stop();
		for (const sock of this.#uiClients) {
			try { sock.destroy(); } catch {}
		}
		this.#uiClients.clear();
		if (this.#server) {
			try { this.#server.close(); } catch {}
			this.#server = null;
		}
		if (existsSync(this.#sockPath)) {
			try { unlinkSync(this.#sockPath); } catch {}
		}
		this.#leaderLock.release();
		this.#ownerLock.release();
	}
}

export function resolveHostConfig(argv: string[]): HostConfig {
	let rawWin = "";
	let configDir = process.env.SAM_CONFIG_DIR || join(homedir(), ".config/tern/sam");
	let cacheDir = process.env.SAM_CACHE_DIR || join(homedir(), ".cache/tern/sam");
	let runtimeDir = process.env.SAM_RUNTIME_DIR || join(process.env.XDG_RUNTIME_DIR || "/tmp", "sam");
	let ompBin = process.env.SAM_OMP_BIN || "omp";
	let model = process.env.SAM_MODEL || "";

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--window" && argv[i + 1]) rawWin = argv[++i];
		else if (a === "--config-dir" && argv[i + 1]) configDir = argv[++i];
		else if (a === "--cache-dir" && argv[i + 1]) cacheDir = argv[++i];
		else if (a === "--runtime-dir" && argv[i + 1]) runtimeDir = argv[++i];
		else if (a === "--omp" && argv[i + 1]) ompBin = argv[++i];
		else if (a === "--model" && argv[i + 1]) model = argv[++i];
	}

	if (!model) {
		const cfgFile = join(configDir, "config.json");
		if (existsSync(cfgFile)) {
			try {
				const j = JSON.parse(readFileSync(cfgFile, "utf8")) as { model?: string };
				if (typeof j.model === "string" && j.model.trim()) model = j.model.trim();
			} catch {}
		}
	}
	if (!model) {
		const ternCfgDir = process.env.TERN_CONFIG_DIR || join(homedir(), ".config/tern");
		const ternSettings = join(ternCfgDir, "settings.json");
		if (existsSync(ternSettings)) {
			try {
				const j = JSON.parse(readFileSync(ternSettings, "utf8")) as { sam?: { model?: string }; carly?: { model?: string } };
				const m = j.sam?.model || j.carly?.model;
				if (typeof m === "string" && m.trim()) model = m.trim();
			} catch {}
		}
	}

	return {
		winKey: sanitizeWinKey(rawWin),
		configDir,
		cacheDir,
		runtimeDir,
		ompBin,
		model,
	};
}
