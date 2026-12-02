import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./memory.ts";

export interface ScheduledTask {
	id: string;
	title: string;
	when?: string;
	on?: string;
	pane?: number;
	check?: string;
	prompt?: string;
	state?: Record<string, unknown>;
	created_at: string;
	next_run_ms?: number;
	builtin?: boolean;
}

export interface RunRecord {
	task_id: string;
	title: string;
	ts: string;
	status: "ok" | "error" | "aborted" | "suppressed";
	summary?: string;
}

const MAX_TASKS = 50;

export function computeNextRunMs(when: string, nowMs = Date.now()): number | undefined {
	const w = when.trim().toLowerCase();
	const rel = w.match(/^(?:in|every)\s+(\d+)\s*([smhd])$/);
	if (rel) {
		const n = Number(rel[1]);
		const mult = rel[2] === "s" ? 1000 : rel[2] === "m" ? 60_000 : rel[2] === "h" ? 3_600_000 : 86_400_000;
		return nowMs + Math.max(1000, n * mult);
	}
	const daily = w.match(/^(daily|weekdays)\s+(\d{1,2}):(\d{2})$/);
	if (daily) {
		const d = new Date(nowMs);
		d.setHours(Number(daily[2]), Number(daily[3]), 0, 0);
		if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
		if (daily[1] === "weekdays") {
			while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
		}
		return d.getTime();
	}
	const at = w.match(/^at\s+(.+)$/);
	if (at) {
		const raw = at[1].trim();
		const hm = raw.match(/^(\d{1,2}):(\d{2})$/);
		if (hm) {
			const d = new Date(nowMs);
			d.setHours(Number(hm[1]), Number(hm[2]), 0, 0);
			if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
			return d.getTime();
		}
		const parsed = Date.parse(raw);
		if (!Number.isNaN(parsed)) return parsed;
	}
	return undefined;
}

export class SchedulerStore {
	#schedulePath: string;
	#runsPath: string;

	constructor(configDir: string, cacheDir: string) {
		this.#schedulePath = join(configDir, "schedule.json");
		this.#runsPath = join(cacheDir, "runs.json");
	}

	list(): ScheduledTask[] {
		let tasks: ScheduledTask[] = [];
		if (existsSync(this.#schedulePath)) {
			try {
				const raw = JSON.parse(readFileSync(this.#schedulePath, "utf8"));
				if (Array.isArray(raw)) tasks = raw;
			} catch {}
		}
		if (!tasks.some(t => t.id === "heartbeat")) {
			tasks.unshift({
				id: "heartbeat",
				title: "Heartbeat",
				when: "every 30m",
				prompt: "[heartbeat] Review HEARTBEAT.md and report only if something needs attention, else reply HEARTBEAT_OK.",
				created_at: new Date().toISOString(),
				next_run_ms: Date.now() + 30 * 60_000,
				builtin: true,
			});
		}
		return tasks;
	}

	save(tasks: ScheduledTask[]): void {
		writeFileAtomic(this.#schedulePath, `${JSON.stringify(tasks, null, 2)}\n`);
	}

	add(spec: { title: string; when?: string; on?: string; pane?: number; check?: string; prompt?: string }): ScheduledTask {
		const tasks = this.list();
		if (tasks.length >= MAX_TASKS) throw new Error(`schedule limit reached (${MAX_TASKS})`);
		if (!spec.title || (!spec.when && !spec.on)) throw new Error("schedule requires title and when or on");
		const next_run_ms = spec.when ? computeNextRunMs(spec.when) : undefined;
		if (spec.when && next_run_ms === undefined) throw new Error(`invalid when schedule: ${spec.when}`);
		const task: ScheduledTask = {
			id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
			title: spec.title,
			when: spec.when,
			on: spec.on,
			pane: spec.pane,
			check: spec.check,
			prompt: spec.prompt,
			state: {},
			created_at: new Date().toISOString(),
			next_run_ms,
		};
		tasks.push(task);
		this.save(tasks);
		return task;
	}

	cancel(id: string): boolean {
		if (id === "heartbeat") throw new Error("heartbeat is built-in and cannot be cancelled");
		const tasks = this.list();
		const next = tasks.filter(t => t.id !== id);
		if (next.length === tasks.length) return false;
		this.save(next);
		return true;
	}

	recordRun(rec: RunRecord, nextRunMs?: number | null, updatedState?: Record<string, unknown>): void {
		let runs: RunRecord[] = [];
		if (existsSync(this.#runsPath)) {
			try {
				const raw = JSON.parse(readFileSync(this.#runsPath, "utf8"));
				if (Array.isArray(raw)) runs = raw;
			} catch {}
		}
		runs.push(rec);
		if (runs.length > 200) runs = runs.slice(-200);
		writeFileAtomic(this.#runsPath, `${JSON.stringify(runs, null, 2)}\n`);

		const tasks = this.list();
		const idx = tasks.findIndex(t => t.id === rec.task_id);
		if (idx !== -1) {
			if (nextRunMs === null && !tasks[idx].builtin) {
				tasks.splice(idx, 1);
			} else {
				if (typeof nextRunMs === "number") tasks[idx].next_run_ms = nextRunMs;
				if (updatedState) tasks[idx].state = updatedState;
			}
			this.save(tasks);
		}
	}
}
