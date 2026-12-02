export interface RpcHostToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: Record<string, unknown>;
}

export const SAM_HOST_TOOLS: RpcHostToolDefinition[] = [
	{
		name: "lua",
		label: "Lua",
		description: "Run Luau code in the Tern window VM with persistent globals, cx.* namespaces, await(x), await_all(list), see(path), help(topic?), and tern.sam.* scheduler/canvas hooks.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["code"],
			properties: {
				code: { type: "string", minLength: 1, description: "Luau source to execute" },
				timeout_ms: { type: "integer", minimum: 100, maximum: 120000, description: "Execution timeout in ms (default 30000, max 120000)" },
			},
		},
	},
	{
		name: "memory_search",
		label: "Search memory",
		description: "Search Sam's memory (MEMORY.md, USER.md, SOUL.md, HEARTBEAT.md and daily notes, newest first) for lines holding every word of the query, any case.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["query"],
			properties: {
				query: { type: "string", minLength: 1 },
				limit: { type: "integer", minimum: 1, maximum: 40, description: "Most lines (default 20, at most 40)" },
			},
		},
	},
	{
		name: "memory_get",
		label: "Read memory",
		description: "Read a file of Sam's workspace by its relative path (MEMORY.md, memory/2026-12-01.md), with line numbers.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["path"],
			properties: {
				path: { type: "string", minLength: 1, description: "Relative path inside Sam's workspace" },
				from: { type: "integer", minimum: 1, description: "Starting 1-based line number (default 1)" },
				lines: { type: "integer", minimum: 1, maximum: 400, description: "How many lines (default 200)" },
			},
		},
	},
	{
		name: "memory_write",
		label: "Save memory",
		description: "Save to Sam's memory. file: daily (today's notes; appends a timed bullet), MEMORY.md, USER.md, SOUL.md or HEARTBEAT.md. mode: append (default) or replace.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["file", "content"],
			properties: {
				file: { type: "string", enum: ["daily", "MEMORY.md", "USER.md", "SOUL.md", "HEARTBEAT.md"] },
				content: { type: "string", minLength: 1 },
				mode: { type: "string", enum: ["append", "replace"] },
			},
		},
	},
	{
		name: "inspect",
		label: "Inspect Tern",
		description: "Inspect window, session, host, tab, pane, block, agent, settings, or process objects in this Tern window (read-only).",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["object"],
			properties: {
				object: { type: "string", enum: ["window", "session", "host", "tab", "pane", "block", "agent", "settings", "process"] },
				target: { type: ["integer", "string"], description: "Pane id, tab id, session/host name, or setting prefix" },
				query: { type: "string" },
				limit: { type: "integer", minimum: 1, maximum: 200 },
			},
		},
	},
	{
		name: "read_block",
		label: "Read block",
		description: "Read the text contents of a block (terminal, file, agent, canvas, git, etc.) by id or spec.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["pane"],
			properties: {
				pane: { type: ["integer", "string"], description: "Block id or resolve spec" },
				lines: { type: "integer", minimum: 1, maximum: 2000, description: "Max lines to return" },
				scrollback: { type: "boolean" },
			},
		},
	},
	{
		name: "send_input",
		label: "Send input",
		description: "Type text into a terminal block; with submit=true presses Enter and optionally waits up to wait_ms for output to settle.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["pane", "text"],
			properties: {
				pane: { type: ["integer", "string"] },
				text: { type: "string" },
				submit: { type: "boolean" },
				wait_ms: { type: "integer", minimum: 0, maximum: 60000 },
			},
		},
	},
	{
		name: "run_command",
		label: "Run command",
		description: "Run a built-in Tern command or palette action by id (e.g. zoom, split_right, next_tab, new_canvas_block).",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["command"],
			properties: {
				command: { type: "string", minLength: 1 },
			},
		},
	},
	{
		name: "session",
		label: "Session",
		description: "List, switch, create, rename, lock, unlock, or close Tern sessions.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["action"],
			properties: {
				action: { type: "string", enum: ["list", "switch", "create", "rename", "close", "lock", "unlock"] },
				target: { type: ["integer", "string"] },
				name: { type: "string" },
				cwd: { type: "string" },
			},
		},
	},
	{
		name: "configure",
		label: "Configure Tern",
		description: "Read or update Tern preferences and keybindings via cx.settings.",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				get: { type: "string" },
				settings: { type: "object" },
				bind: { type: "object", properties: { chord: { type: "string" }, action: { type: "string" } }, required: ["chord", "action"] },
				unbind: { type: "string" },
				reset: { type: "string" },
				themes: { type: "boolean" },
			},
		},
	},
	{
		name: "actions",
		label: "Actions",
		description: "Search, describe, list keybinds for, or run built-in and plugin palette actions.",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				query: { type: "string" },
				describe: { type: "string" },
				run: { type: "string" },
				keys: { type: "boolean" },
			},
		},
	},
	{
		name: "processes",
		label: "Processes",
		description: "List local machine processes, find a process, signal a PID, or profile a PID.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["action"],
			properties: {
				action: { type: "string", enum: ["list", "find", "signal", "profile", "open"] },
				query: { type: "string" },
				pid: { type: "integer", minimum: 1 },
				signal: { type: "string", enum: ["terminate", "kill", "interrupt", "hangup"] },
				limit: { type: "integer", minimum: 1, maximum: 500 },
				seconds: { type: "integer", minimum: 1, maximum: 120 },
			},
		},
	},
	{
		name: "arrange",
		label: "Arrange tabs",
		description: "Rename, recolor, reorder, and regroup tabs and blocks in one call without opening a picker.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["tabs"],
			properties: {
				tabs: { type: "array", items: { type: "object" } },
				rest: { type: "string", enum: ["keep", "last", "park"] },
			},
		},
	},
	{
		name: "canvas_read",
		label: "Read canvas",
		description: "Read a whiteboard canvas block: shapes back to front with boxes, style, text, arrows, view area, and selection.",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				pane: { type: ["integer", "string"] },
				ids: { type: "array", items: { type: "string" } },
				area: { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } } },
			},
		},
	},
	{
		name: "canvas_edit",
		label: "Edit canvas",
		description: "Edit a whiteboard canvas block by shape id as one atomic undo step.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["edits"],
			properties: {
				pane: { type: ["integer", "string"] },
				edits: { type: "array", items: { type: "object" }, minItems: 1 },
			},
		},
	},
	{
		name: "canvas_shot",
		label: "Look at canvas",
		description: "Render part of a whiteboard canvas block as a PNG image and return pixel-to-page coordinate mapping.",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				pane: { type: ["integer", "string"] },
				ids: { type: "array", items: { type: "string" } },
				area: { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } } },
			},
		},
	},
	{
		name: "canvas_history",
		label: "Canvas history",
		description: "List or undo Sam's recorded edits on a whiteboard canvas block.",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				pane: { type: ["integer", "string"] },
				action: { type: "string", enum: ["list", "undo", "redo"] },
				steps: { type: "integer", minimum: 1, maximum: 50 },
			},
		},
	},
];
