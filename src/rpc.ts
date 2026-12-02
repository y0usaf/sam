import { type ChildProcess, spawn } from "node:child_process";
import type { RpcHostToolDefinition } from "./tools.ts";

export interface OmpRpcCallbacks {
	onStreamDelta: (text: string) => void;
	onToolStart: (toolCallId: string, toolName: string) => void;
	onToolEnd: (toolCallId: string, toolName: string, isError: boolean) => void;
	onAssistantMessage: (text: string, stopReason?: string, errorMessage?: string) => void;
	onAgentEnd: (messages: unknown[]) => void;
	onHostToolCall: (id: string, name: string, args: Record<string, unknown>) => Promise<{ content: unknown[]; isError?: boolean }>;
	onExit: (code: number | null, signal: NodeJS.Signals | null, stderrTail: string) => void;
}

export class OmpRpcClient {
	#child: ChildProcess | null = null;
	#pending = new Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
	#reqSeq = 0;
	#stderrTail = "";
	#buf = "";
	#cb: OmpRpcCallbacks;

	constructor(cb: OmpRpcCallbacks) {
		this.#cb = cb;
	}

	get alive(): boolean {
		return this.#child !== null && this.#child.exitCode === null && !this.#child.killed;
	}

	async start(opts: {
		ompBin: string;
		cwd: string;
		model: string;
		systemPromptPath: string;
		sessionDir: string;
		continueSession: boolean;
		tools: RpcHostToolDefinition[];
	}): Promise<void> {
		this.stop();
		const args = [
			"--mode", "rpc",
			"--no-tools",
			"--tools", "read,grep,bash,write",
			"--no-skills",
			"--no-rules",
			"--no-extensions",
			"--no-title",
			"--no-lsp",
			"--system-prompt", opts.systemPromptPath,
			"--session-dir", opts.sessionDir,
		];
		if (opts.model) args.push("--model", opts.model);
		if (opts.continueSession) args.push("--continue");

		const child = spawn(opts.ompBin, args, {
			cwd: opts.cwd,
			env: { ...process.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.#child = child;
		this.#buf = "";
		this.#stderrTail = "";

		child.stdout?.on("data", (chunk: Buffer) => {
			this.#buf += chunk.toString("utf8");
			let nl = this.#buf.indexOf("\n");
			while (nl !== -1) {
				const line = this.#buf.slice(0, nl).replace(/\r$/, "");
				this.#buf = this.#buf.slice(nl + 1);
				if (line) this.#handleLine(line);
				nl = this.#buf.indexOf("\n");
			}
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			this.#stderrTail = (this.#stderrTail + chunk.toString("utf8")).slice(-4000);
		});

		child.once("exit", (code, signal) => {
			if (this.#child === child) this.#child = null;
			for (const [, p] of this.#pending) p.reject(new Error(`omp exited (${code ?? signal})`));
			this.#pending.clear();
			this.#cb.onExit(code, signal, this.#stderrTail);
		});

		await this.request({ type: "set_host_tools", tools: opts.tools });
	}

	stop(): void {
		const child = this.#child;
		this.#child = null;
		if (!child) return;
		try { child.stdin?.end(); } catch {}
		try { child.kill("SIGTERM"); } catch {}
		const t = setTimeout(() => {
			try { child.kill("SIGKILL"); } catch {}
		}, 1500);
		t.unref();
	}

	writeFrame(frame: Record<string, unknown>): void {
		if (!this.#child?.stdin?.writable) throw new Error("omp rpc stdin is not writable");
		this.#child.stdin.write(`${JSON.stringify(frame)}\n`);
	}

	request(cmd: Record<string, unknown>, timeoutMs = 30000): Promise<unknown> {
		const id = `r${++this.#reqSeq}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.#pending.delete(id)) reject(new Error(`omp rpc timeout: ${String(cmd.type)}`));
			}, timeoutMs);
			timer.unref();
			this.#pending.set(id, {
				resolve: v => { clearTimeout(timer); resolve(v); },
				reject: e => { clearTimeout(timer); reject(e); },
			});
			try {
				this.writeFrame({ ...cmd, id });
			} catch (err) {
				clearTimeout(timer);
				this.#pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	async prompt(message: string): Promise<void> {
		await this.request({ type: "prompt", message }, 60000);
	}

	async abort(): Promise<void> {
		if (!this.alive) return;
		await this.request({ type: "abort" }, 10000).catch(() => {});
	}

	#handleLine(line: string): void {
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		const t = obj.type;
		if (t === "response" && typeof obj.id === "string") {
			const p = this.#pending.get(obj.id);
			if (p) {
				this.#pending.delete(obj.id);
				if (obj.success === false) p.reject(new Error(String(obj.error || "rpc error")));
				else p.resolve(obj.data);
			}
			return;
		}
		const toolName = typeof obj.toolName === "string" ? obj.toolName : typeof obj.name === "string" ? obj.name : null;
		if (t === "host_tool_call" && typeof obj.id === "string" && toolName) {
			const callId = obj.id;
			const name = toolName;
			const args = (obj.arguments && typeof obj.arguments === "object" ? obj.arguments : {}) as Record<string, unknown>;
			void this.#cb.onHostToolCall(callId, name, args).then(
				res => {
					if (this.alive) {
						this.writeFrame({
							type: "host_tool_result",
							id: callId,
							result: { content: res.content, details: {} },
							isError: Boolean(res.isError),
						});
					}
				},
				err => {
					if (this.alive) {
						this.writeFrame({
							type: "host_tool_result",
							id: callId,
							result: { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], details: {} },
							isError: true,
						});
					}
				},
			);
			return;
		}
		if (t === "message_update") {
			const ev = obj.assistantMessageEvent as Record<string, unknown> | undefined;
			if (ev && ev.type === "text_delta" && typeof ev.delta === "string") {
				this.#cb.onStreamDelta(ev.delta);
			}
			return;
		}
		if (t === "tool_execution_start") {
			this.#cb.onToolStart(String(obj.toolCallId || ""), String(obj.toolName || "?"));
			return;
		}
		if (t === "tool_execution_end") {
			this.#cb.onToolEnd(String(obj.toolCallId || ""), String(obj.toolName || "?"), Boolean(obj.isError));
			return;
		}
		if (t === "message_end") {
			const msg = obj.message as Record<string, unknown> | undefined;
			if (msg && msg.role === "assistant") {
				const text = extractText(msg);
				this.#cb.onAssistantMessage(
					text,
					typeof msg.stopReason === "string" ? msg.stopReason : undefined,
					typeof msg.errorMessage === "string" ? msg.errorMessage : undefined,
				);
			}
			return;
		}
		if (t === "agent_end") {
			this.#cb.onAgentEnd(Array.isArray(obj.messages) ? obj.messages : []);
		}
	}
}

export function extractText(msg: unknown): string {
	if (!msg || typeof msg !== "object") return "";
	const c = (msg as { content?: unknown }).content;
	if (typeof c === "string") return c;
	if (!Array.isArray(c)) return "";
	const parts: string[] = [];
	for (const b of c) {
		if (b && typeof b === "object" && (b as { type?: unknown }).type === "text") {
			const t = (b as { text?: unknown }).text;
			if (typeof t === "string") parts.push(t);
		}
	}
	return parts.join("\n");
}
