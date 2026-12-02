export const WIRE_VERSION = 1 as const;

export type PromptSource = "user" | "task" | "heartbeat" | "canvas" | "flush";

export interface UiMessage {
	id: string;
	role: "user" | "assistant" | "notice";
	text: string;
	ts: number;
	tools?: UiToolCall[];
}

export interface UiToolCall {
	id: string;
	name: string;
	status: "running" | "ok" | "error";
	detail?: string;
}

export interface UiSnapshot {
	v: 1;
	type: "snapshot";
	connected: boolean;
	busy: boolean;
	model: string;
	winKey: string;
	messages: UiMessage[];
	streaming: string;
	activeTools: UiToolCall[];
	error?: string;
}

export type WindowToHost =
	| { v: 1; type: "outline"; id: string; text: string }
	| { v: 1; type: "tool_result"; id: string; text: string; isError?: boolean; images?: string[] }
	| { v: 1; type: "prompt"; run_id: string; text: string; source: PromptSource; task_id?: string }
	| { v: 1; type: "abort"; run_id?: string }
	| { v: 1; type: "new_chat" }
	| { v: 1; type: "model_set"; model: string }
	| { v: 1; type: "schedule_op"; id: string; op: "add" | "list" | "cancel" | "record_run"; payload?: unknown };

export type HostToWindow =
	| { v: 1; type: "ready"; winKey: string; sockPath: string; model: string; isLeader: boolean }
	| { v: 1; type: "request_outline"; id: string }
	| { v: 1; type: "tool_call"; id: string; name: string; arguments: Record<string, unknown> }
	| { v: 1; type: "reset_env" }
	| { v: 1; type: "turn_done"; run_id: string; status: "ok" | "error" | "aborted"; suppressed: boolean; text?: string; error?: string }
	| { v: 1; type: "toast"; text: string }
	| { v: 1; type: "state_summary"; busy: boolean; isLeader: boolean }
	| { v: 1; type: "schedule_res"; id: string; ok: boolean; data?: unknown; error?: string };

export type UiToHost =
	| { v: 1; type: "hello"; winKey?: string }
	| { v: 1; type: "send"; text: string }
	| { v: 1; type: "stop" }
	| { v: 1; type: "new_chat" };

export function sanitizeWinKey(raw: string | undefined): string {
	const cleaned = (raw ?? "").trim();
	if (!cleaned) return "main";
	if (/^[A-Za-z0-9._-]{1,48}$/.test(cleaned) && !cleaned.startsWith(".") && !cleaned.includes("..")) {
		return cleaned;
	}
	const h = new Bun.CryptoHasher("sha256").update(cleaned).digest("hex").slice(0, 12);
	return `w-${h}`;
}

export function isWireV1(obj: unknown): obj is { v: 1; type: string } {
	return (
		typeof obj === "object" &&
		obj !== null &&
		(obj as { v?: unknown }).v === WIRE_VERSION &&
		typeof (obj as { type?: unknown }).type === "string"
	);
}
