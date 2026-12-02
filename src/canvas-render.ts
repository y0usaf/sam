import { spawnSync } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Shape {
	id?: string;
	type?: string;
	x?: number;
	y?: number;
	w?: number;
	h?: number;
	text?: string;
	color?: string;
	fill?: string;
	width?: number;
	points?: [number, number][];
	from_point?: [number, number];
	to_point?: [number, number];
}

const PALETTE: Record<string, string> = {
	ink: "#1c1e26",
	red: "#dc2626",
	orange: "#ea580c",
	yellow: "#ca8a04",
	green: "#16a34a",
	emerald: "#059669",
	cyan: "#0891b2",
	sky: "#0284c7",
	blue: "#2563eb",
	violet: "#7c3aed",
	pink: "#db2777",
	indigo: "#4f46e5",
	slate: "#64748b",
	"light slate": "#94a3b8",
	"pale slate": "#e2e8f0",
	paper: "#ffffff",
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const colorOf = (c: unknown, fallback: string) => {
	if (typeof c !== "string" || !c) return fallback;
	if (c === "none") return "none";
	return PALETTE[c.toLowerCase()] ?? c;
};

export function renderWhiteboardPng(state: { shapes?: Shape[]; view?: { x: number; y: number; w: number; h: number } }, area?: { x: number; y: number; w: number; h: number }): { pngPath?: string; summary: string } {
	const shapes = Array.isArray(state.shapes) ? state.shapes : [];
	let vx = area?.x ?? state.view?.x ?? 0;
	let vy = area?.y ?? state.view?.y ?? 0;
	let vw = area?.w ?? state.view?.w ?? 800;
	let vh = area?.h ?? state.view?.h ?? 600;
	if (!area && !state.view && shapes.length > 0) {
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const sh of shapes) {
			const x = sh.x ?? 0, y = sh.y ?? 0, w = sh.w ?? 120, h = sh.h ?? 60;
			minX = Math.min(minX, x); minY = Math.min(minY, y);
			maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
		}
		vx = minX - 40; vy = minY - 40;
		vw = Math.max(200, maxX - minX + 80);
		vh = Math.max(150, maxY - minY + 80);
	}
	const maxPx = 1200;
	const scale = Math.min(2, maxPx / Math.max(vw, vh, 1));
	const pw = Math.max(1, Math.round(vw * scale));
	const ph = Math.max(1, Math.round(vh * scale));

	const elems: string[] = [`<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#f8fafc"/>`];
	for (const sh of shapes) {
		const stroke = colorOf(sh.color, "#1c1e26");
		const fill = colorOf(sh.fill, "none");
		const sw = sh.width ?? 2;
		const x = sh.x ?? 0, y = sh.y ?? 0, w = sh.w ?? 120, h = sh.h ?? 60;
		if (sh.type === "ellipse") {
			elems.push(`<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`);
		} else if (sh.type === "line" || sh.type === "arrow") {
			const [x1, y1] = sh.from_point ?? [x, y];
			const [x2, y2] = sh.to_point ?? [x + w, y + h];
			elems.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${sw}"/>`);
		} else if (Array.isArray(sh.points) && sh.points.length >= 2) {
			const pts = sh.points.map(([px, py]) => `${px},${py}`).join(" ");
			elems.push(`<polyline points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`);
		} else if (sh.type !== "text") {
			const rx = sh.type === "pill" ? Math.min(w, h) / 2 : 6;
			elems.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`);
		}
		if (sh.text) {
			elems.push(`<text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" dominant-baseline="central" font-family="sans-serif" font-size="14" fill="#1c1e26">${esc(sh.text)}</text>`);
		}
	}
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pw}" height="${ph}" viewBox="${vx} ${vy} ${vw} ${vh}">${elems.join("")}</svg>`;
	const tag = `sam-canvas-${process.pid}-${Date.now()}`;
	const svgPath = join(tmpdir(), `${tag}.svg`);
	const pngPath = join(tmpdir(), `${tag}.png`);
	writeFileSync(svgPath, svg, "utf8");
	const resvgBin = process.env.SAM_RESVG_BIN || "resvg";
	const r = spawnSync(resvgBin, [svgPath, pngPath], { encoding: "utf8" });
	try { unlinkSync(svgPath); } catch {}
	const summary = `Canvas shot: ${shapes.length} shape(s), page area (${vx}, ${vy}, ${vw}x${vh}), picture ${pw}x${ph} px at ${scale.toFixed(3)} px/unit.`;
	if (r.status === 0) return { pngPath, summary };
	return { summary: `${summary} (resvg unavailable: ${(r.stderr || "").trim()})` };
}
