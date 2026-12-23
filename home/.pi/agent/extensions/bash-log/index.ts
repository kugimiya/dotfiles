/**
 * Persistent bash log panel for pi.
 *
 * Shows agent `bash` calls and user `!` / `!!` commands in a right-hand dock
 * (fullscreen) and collapses the matching chat rows to a single line.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	BashExecutionComponent,
	createLocalBashOperations,
	getAgentDir,
	ToolExecutionComponent,
	type ExtensionAPI,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	HStack,
	isViewportTUI,
	ScrollView,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	VStack,
	wrapTextWithAnsi,
	type Component,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

const WIDGET_KEY = "bash-log";
const LAYOUT_KEY = Symbol.for("pi.bash-log.layout");
const PATCH_KEY = Symbol.for("pi.bash-log.patches");
const MIN_TERM_WIDTH = 96;
const MIN_PANEL_WIDTH = 28;
const DEFAULT_MAX_PANEL_WIDTH = 56;
const MIN_CHAT_WIDTH = 40;
const RESIZE_STEP = 4;
const RESIZE_HANDLE_COLUMNS = 2;
const MAX_ENTRIES = 120;
const MAX_OUTPUT_CHARS = 80_000;

type EntryStatus = "running" | "ok" | "error" | "cancelled";
type EntrySource = "agent" | "user";

interface BashLogEntry {
	id: string;
	source: EntrySource;
	command: string;
	output: string;
	status: EntryStatus;
	exitCode?: number;
	excludeFromContext?: boolean;
	nested?: boolean;
	startedAt: number;
	endedAt?: number;
	durationMs?: number;
}

interface LayoutStore {
	tui: TUI | null;
	baseRoot: Component | null;
	composedRoot: Component | null;
}

interface PatchStore {
	toolRender?: (this: ToolExecutionComponent, width: number) => readonly string[];
	bashRender?: (this: BashExecutionComponent, width: number) => readonly string[];
}

const layout: LayoutStore = ((globalThis as Record<symbol, LayoutStore>)[LAYOUT_KEY] ??= {
	tui: null,
	baseRoot: null,
	composedRoot: null,
});

const entries: BashLogEntry[] = [];
const entriesById = new Map<string, BashLogEntry>();

let visible = true;
let version = 0;
let themeRef: Theme | undefined;
let overlayHandle: OverlayHandle | undefined;
let userSeq = 0;
let panelCacheWidth = -1;
let panelCacheVersion = -1;
let stickyCacheLines: string[] = [];
let bodyCacheLines: string[] = [];
let bodyHits: Array<string | null> = [];
const expandedIds = new Set<string>();
let preferredPanelWidth: number | undefined;
let resizing = false;
let resizeGrabOffset = 0;
let panelComponent: Component | undefined;
let logScroll: ScrollView | undefined;
let panelEntry:
	| {
			component: Component;
			basis: number;
			grow: number;
			shrink: number;
			minSize: number;
			visible: (viewport: { width: number }) => boolean;
	  }
	| undefined;

function bump(): void {
	version++;
	panelCacheVersion = -1;
	layout.tui?.requestRender();
}

function textFromResult(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: string; text: string } => {
			return Boolean(part && typeof part === "object" && (part as { type?: string }).type === "text");
		})
		.map((part) => part.text)
		.join("\n");
}

function stripAnsi(text: string): string {
	return text
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[()][A-Z0-9]/g, "")
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n");
}

function clipOutput(text: string): string {
	const clean = stripAnsi(text);
	if (clean.length <= MAX_OUTPUT_CHARS) return clean;
	return `…\n${clean.slice(clean.length - MAX_OUTPUT_CHARS)}`;
}

function parseExitCode(output: string, isError: boolean): number | undefined {
	const match = output.match(/Command exited with code (\d+)/);
	if (match) return Number(match[1]);
	if (/Command aborted|cancelled/i.test(output)) return undefined;
	return isError ? 1 : 0;
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
	return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

function trimEntries(): void {
	while (entries.length > MAX_ENTRIES) {
		const removed = entries.shift();
		if (removed) entriesById.delete(removed.id);
	}
}

function upsertEntry(entry: BashLogEntry): BashLogEntry {
	const existing = entriesById.get(entry.id);
	if (existing) return existing;
	entries.push(entry);
	entriesById.set(entry.id, entry);
	trimEntries();
	bump();
	return entry;
}

function startEntry(
	partial: Omit<BashLogEntry, "output" | "status" | "startedAt"> & { startedAt?: number },
): BashLogEntry {
	const entry = upsertEntry({
		output: "",
		status: "running",
		startedAt: partial.startedAt ?? Date.now(),
		...partial,
	});
	setLogFollow(true);
	logScroll?.scrollToEnd();
	return entry;
}

function setOutput(id: string, output: string): void {
	const entry = entriesById.get(id);
	if (!entry) return;
	entry.output = clipOutput(output);
	bump();
}

function appendOutput(id: string, chunk: string): void {
	const entry = entriesById.get(id);
	if (!entry) return;
	entry.output = clipOutput(entry.output + stripAnsi(chunk));
	bump();
}

function finishEntry(
	id: string,
	opts: { output?: string; isError?: boolean; cancelled?: boolean; exitCode?: number; durationMs?: number },
): void {
	const entry = entriesById.get(id);
	if (!entry) return;
	if (opts.output !== undefined) entry.output = clipOutput(opts.output);
	entry.endedAt = Date.now();
	entry.durationMs = opts.durationMs ?? entry.endedAt - entry.startedAt;
	if (opts.cancelled || /Command aborted/i.test(entry.output)) {
		entry.status = "cancelled";
	} else {
		entry.exitCode = opts.exitCode ?? parseExitCode(entry.output, Boolean(opts.isError));
		entry.status = opts.isError || (entry.exitCode !== undefined && entry.exitCode !== 0) ? "error" : "ok";
	}
	expandedIds.delete(entry.id);
	bump();
}

function clearEntries(): void {
	entries.length = 0;
	entriesById.clear();
	expandedIds.clear();
	bump();
}

function rebuildFromSession(sessionManager: { getBranch(): Array<{ type: string; message?: any }> }): void {
	clearEntries();
	const pending = new Map<string, BashLogEntry>();
	for (const item of sessionManager.getBranch()) {
		if (item.type !== "message" || !item.message) continue;
		const message = item.message;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (part?.type === "toolCall" && part.name === "bash") {
					const command = typeof part.arguments?.command === "string" ? part.arguments.command : "";
					pending.set(
						part.id,
						startEntry({
							id: part.id,
							source: "agent",
							command,
							startedAt: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
						}),
					);
				}
			}
		} else if (message.role === "toolResult" && message.toolName === "bash") {
			const id = String(message.toolCallId ?? "");
			if (!entriesById.has(id)) {
				startEntry({
					id,
					source: "agent",
					command: "",
				});
			}
			finishEntry(id, {
				output: textFromResult(message),
				isError: Boolean(message.isError),
				durationMs: typeof message.durationMs === "number" ? message.durationMs : undefined,
			});
			pending.delete(id);
		} else if (message.role === "bashExecution") {
			const id = `user-history-${message.timestamp ?? entries.length}`;
			startEntry({
				id,
				source: "user",
				command: String(message.command ?? ""),
				excludeFromContext: Boolean(message.excludeFromContext),
				startedAt: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
			});
			finishEntry(id, {
				output: String(message.output ?? ""),
				cancelled: Boolean(message.cancelled),
				exitCode: typeof message.exitCode === "number" ? message.exitCode : undefined,
				isError: typeof message.exitCode === "number" ? message.exitCode !== 0 : false,
			});
		}
	}
	for (const entry of pending.values()) {
		entry.status = "running";
	}
	bump();
}

function defaultPanelWidth(termWidth: number): number {
	return Math.max(MIN_PANEL_WIDTH, Math.min(DEFAULT_MAX_PANEL_WIDTH, Math.round(termWidth * 0.34)));
}

function maxPanelWidth(termWidth: number): number {
	return Math.max(MIN_PANEL_WIDTH, termWidth - MIN_CHAT_WIDTH);
}

function displayedPanelWidth(termWidth: number): number {
	const preferred = preferredPanelWidth ?? defaultPanelWidth(termWidth);
	return Math.max(MIN_PANEL_WIDTH, Math.min(maxPanelWidth(termWidth), preferred));
}

function widthStorePath(): string {
	return join(getAgentDir(), "bash-log.json");
}

function loadPreferredWidth(): void {
	try {
		const parsed = JSON.parse(readFileSync(widthStorePath(), "utf8")) as { width?: unknown };
		if (typeof parsed.width === "number" && Number.isFinite(parsed.width)) {
			preferredPanelWidth = Math.max(MIN_PANEL_WIDTH, Math.round(parsed.width));
		}
	} catch {
		/* no saved width yet */
	}
}

function savePreferredWidth(): void {
	if (preferredPanelWidth === undefined) return;
	try {
		mkdirSync(getAgentDir(), { recursive: true });
		writeFileSync(widthStorePath(), `${JSON.stringify({ width: preferredPanelWidth })}\n`);
	} catch {
		/* preference is optional */
	}
}

function syncPanelBasis(): boolean {
	const tui = layout.tui;
	if (!panelEntry || !tui) return false;
	const next = displayedPanelWidth(tui.terminal.columns || 120);
	if (panelEntry.basis === next) return false;
	panelEntry.basis = next;
	panelCacheVersion = -1;
	return true;
}

function setPreferredPanelWidth(width: number, opts?: { persist?: boolean }): void {
	preferredPanelWidth = Math.max(MIN_PANEL_WIDTH, Math.round(width));
	syncPanelBasis();
	if (overlayHandle) showRegularOverlay();
	layout.tui?.requestRender(true);
	if (opts?.persist !== false) savePreferredWidth();
}

function nudgePanelWidth(delta: number): void {
	const tui = layout.tui;
	const termWidth = tui?.terminal.columns || 120;
	setPreferredPanelWidth(displayedPanelWidth(termWidth) + delta);
}

function resetPanelWidth(): void {
	preferredPanelWidth = undefined;
	try {
		writeFileSync(widthStorePath(), `${JSON.stringify({})}\n`);
	} catch {
		/* ignore */
	}
	syncPanelBasis();
	if (overlayHandle) showRegularOverlay();
	layout.tui?.requestRender(true);
}

function clampLine(line: string, width: number, ellipsis = ""): string {
	const flat = line.replace(/[\r\n]+/g, " ");
	return visibleWidth(flat) <= width ? flat : truncateToWidth(flat, width, ellipsis);
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * wrapTextWithAnsi trims a whitespace-only prefix when the next token wraps,
 * which turns `  long-branch-name` into an empty line plus an unindented tail.
 * Panel output is plain text, so wrap it here and keep the leading spaces.
 */
function wrapPlain(text: string, width: number): string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	if (!text) return [""];
	if (visibleWidth(text) <= safeWidth) return [text];

	const lines: string[] = [];
	let rest = text;
	while (rest && visibleWidth(rest) > safeWidth) {
		let chunk = sliceByColumn(rest, 0, safeWidth, true);
		if (!chunk) chunk = sliceByColumn(rest, 0, 1, true) || rest.slice(0, 1);
		const leading = chunk.match(/^ */)?.[0].length ?? 0;
		const breakAt = chunk.lastIndexOf(" ");
		let consumed = chunk.length;
		if (breakAt > leading) {
			chunk = chunk.slice(0, breakAt);
			consumed = breakAt + 1;
		}
		if (!chunk) {
			chunk = sliceByColumn(rest, 0, 1, true) || rest.slice(0, 1);
			consumed = chunk.length;
		}
		lines.push(chunk);
		rest = rest.slice(consumed);
	}
	if (rest || lines.length === 0) lines.push(rest);
	return lines;
}

function wrapAnsi(text: string, width: number): string[] {
	const wrapped = wrapTextWithAnsi(text, width).filter((line) => visibleWidth(line) > 0);
	return (wrapped.length ? wrapped : [""]).map((line) => clampLine(line, width));
}

function statusGlyph(entry: BashLogEntry, theme: Theme): string {
	if (entry.status === "running") return theme.fg("warning", "●");
	if (entry.status === "cancelled") return theme.fg("warning", "■");
	if (entry.status === "error") return theme.fg("error", "✗");
	return theme.fg("success", "✓");
}

function sourceLabel(entry: BashLogEntry, theme: Theme): string {
	if (entry.source === "user") {
		return theme.fg("bashMode", entry.excludeFromContext ? "!!" : "!");
	}
	return theme.fg("muted", entry.nested ? "↳" : "$");
}

function commandDuration(entry: BashLogEntry): string {
	return formatDuration(entry.durationMs ?? (entry.status === "running" ? Date.now() - entry.startedAt : undefined));
}

function commandMeta(entry: BashLogEntry, theme: Theme): string {
	const exit =
		entry.status === "error" && entry.exitCode !== undefined
			? theme.fg("error", ` exit ${entry.exitCode}`)
			: entry.status === "cancelled"
				? theme.fg("warning", " cancelled")
				: "";
	const duration = commandDuration(entry);
	return `${exit}${duration ? theme.fg("dim", ` ${duration}`) : ""}`;
}

function commandBar(theme: Theme, text: string, width: number): string {
	const clipped = truncateToWidth(text, Math.max(1, width), "…");
	const pad = Math.max(0, width - visibleWidth(clipped));
	return theme.bg("userMessageBg", `${clipped}${" ".repeat(pad)}`);
}

function commandHead(entry: BashLogEntry, theme: Theme, marker: string): string {
	const command = theme.fg("userMessageText", oneLine(entry.command) || "…");
	return `${marker}${statusGlyph(entry, theme)} ${sourceLabel(entry, theme)} ${command}${commandMeta(entry, theme)}`;
}

function renderOutputLines(entry: BashLogEntry, width: number, theme: Theme): string[] {
	const inner = Math.max(1, width - 2);
	const output = entry.output.trimEnd();
	if (!output) {
		return entry.status === "running" ? [] : [clampLine(theme.fg("dim", "  (no output)"), width)];
	}
	const lines: string[] = [];
	for (const raw of output.split("\n")) {
		const source = raw.length ? raw : " ";
		for (const chunk of wrapPlain(source, inner)) {
			const styled = theme.fg(entry.status === "error" ? "error" : "toolOutput", chunk);
			lines.push(clampLine(`  ${styled}`, width));
		}
	}
	return lines;
}

function ensurePanelCache(width: number, theme: Theme): void {
	if (panelCacheVersion === version && panelCacheWidth === width) return;

	const sticky: string[] = [];
	const body: string[] = [];
	const hits: Array<string | null> = [];
	const current = entries.at(-1);
	const previous = current ? entries.slice(0, -1) : [];

	if (current) {
		for (const line of wrapAnsi(commandHead(current, theme, ""), width)) {
			sticky.push(commandBar(theme, line, width));
		}
		sticky.push(theme.fg("borderMuted", "─".repeat(Math.max(0, width))));
	}

	if (entries.length === 0) {
		body.push(clampLine(theme.fg("muted", "No bash commands yet"), width));
		hits.push(null);
	}

	for (const entry of previous) {
		const expanded = expandedIds.has(entry.id);
		const marker = theme.fg("dim", expanded ? "▾ " : "▸ ");
		if (expanded) {
			for (const line of wrapAnsi(commandHead(entry, theme, marker), width)) {
				body.push(commandBar(theme, line, width));
				hits.push(entry.id);
			}
			for (const line of renderOutputLines(entry, width, theme)) {
				body.push(line);
				hits.push(entry.id);
			}
		} else {
			const meta = commandMeta(entry, theme);
			const prefix = `${marker}${statusGlyph(entry, theme)} ${sourceLabel(entry, theme)} `;
			const budget = Math.max(1, width - visibleWidth(prefix) - visibleWidth(meta));
			const command = theme.fg("userMessageText", truncateToWidth(oneLine(entry.command) || "…", budget, "…"));
			body.push(commandBar(theme, `${prefix}${command}${meta}`, width));
			hits.push(entry.id);
		}
		body.push("");
		hits.push(null);
	}

	if (current) {
		for (const line of renderOutputLines(current, width, theme)) {
			body.push(line);
			hits.push(null);
		}
	}

	panelCacheWidth = width;
	panelCacheVersion = version;
	stickyCacheLines = sticky;
	bodyCacheLines = body;
	bodyHits = hits;
}

function setLogFollow(follow: boolean): void {
	if (!logScroll) return;
	(logScroll as ScrollView & { followEnd: boolean }).followEnd = follow;
}

function toggleExpanded(id: string): void {
	const expanding = !expandedIds.has(id);
	if (expanding) expandedIds.add(id);
	else expandedIds.delete(id);
	bump();
	const theme = themeRef;
	if (!expanding || !theme || panelCacheWidth <= 0 || !logScroll) return;
	ensurePanelCache(panelCacheWidth, theme);
	const row = bodyHits.findIndex((hit) => hit === id);
	if (row < 0) return;
	setLogFollow(false);
	logScroll.scrollTo(row);
}

class RunningSticky implements Component {
	invalidate(): void {
		panelCacheVersion = -1;
	}

	render(width: number): string[] {
		const theme = themeRef;
		if (!theme) return [];
		ensurePanelCache(width, theme);
		return stickyCacheLines;
	}
}

class LogBody implements Component {
	invalidate(): void {
		panelCacheVersion = -1;
	}

	render(width: number): string[] {
		const theme = themeRef;
		if (!theme) return ["bash log"];
		ensurePanelCache(width, theme);
		return bodyCacheLines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const id = bodyHits[event.y];
		if (!id || id === entries.at(-1)?.id) return undefined;
		toggleExpanded(id);
		return { handled: true, render: true };
	}
}

class PanelHeader implements Component {
	invalidate(): void {}

	render(width: number): string[] {
		const theme = themeRef;
		const running = entries.filter((entry) => entry.status === "running").length;
		const title = theme ? theme.fg("accent", theme.bold(" bash log")) : " bash log";
		const meta = theme
			? theme.fg("dim", ` ${entries.length}${running ? ` · ${running} running` : ""} `)
			: ` ${entries.length} `;
		const hint = theme ? theme.fg("muted", "ctrl+shift+b") : "ctrl+shift+b";
		const hintWidth = visibleWidth(hint);
		const left = truncateToWidth(`${title}${meta}`, Math.max(0, width - hintWidth - 1), "");
		const pad = Math.max(1, width - visibleWidth(left) - hintWidth);
		const line = truncateToWidth(`${left}${" ".repeat(pad)}${hint}`, width, "");
		const rule = theme ? theme.fg("borderMuted", "─".repeat(Math.max(0, width))) : "─".repeat(Math.max(0, width));
		return [line, rule];
	}
}

class MeasurementSafeVStack extends VStack {
	override render(_width: number): string[] {
		return [""];
	}
}

class PanelSplitter implements Component {
	invalidate(): void {}

	render(_width: number): string[] {
		const theme = themeRef;
		const rows = Math.max(1, layout.tui?.terminal.rows ?? 1);
		const glyph = resizing ? "┃" : "│";
		const painted = theme ? theme.fg(resizing ? "accent" : "borderMuted", glyph) : glyph;
		return Array.from({ length: rows }, () => painted);
	}
}

class BashLogPanel extends HStack {
	constructor() {
		super([
			{ component: new PanelSplitter(), basis: 1, grow: 0, shrink: 0, minSize: 1 },
			{
				component: new VStack([
					{ component: new PanelHeader(), basis: 2, grow: 0, shrink: 0 },
					{ component: new RunningSticky(), basis: "auto", grow: 0, shrink: 0 },
					{
						component: (logScroll = new ScrollView(new LogBody(), {
							follow: "end",
							scrollbar: "auto",
						})),
						basis: 0,
						grow: 1,
						shrink: 1,
						minSize: 3,
					},
				]),
				basis: 0,
				grow: 1,
				shrink: 1,
				minSize: 1,
			},
		]);
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") return undefined;
		const tui = layout.tui;
		if (!tui || !visible) return undefined;

		if (event.type === "press" && event.button === "left" && event.x < RESIZE_HANDLE_COLUMNS) {
			resizing = true;
			resizeGrabOffset = event.x;
			tui.requestRender();
			return { handled: true, capture: true, render: true };
		}

		if (event.type === "click" && event.clickCount === 2 && event.x < RESIZE_HANDLE_COLUMNS) {
			resetPanelWidth();
			return { handled: true, render: true };
		}

		if (!resizing) return undefined;

		if (event.type === "drag" || event.type === "move") {
			const termWidth = tui.terminal.columns || 120;
			const next = termWidth - (event.screenX - resizeGrabOffset);
			setPreferredPanelWidth(next, { persist: false });
			return { handled: true, capture: true, render: true };
		}

		if (event.type === "release") {
			resizing = false;
			savePreferredWidth();
			tui.requestRender();
			return { handled: true, render: true };
		}

		return { handled: true, capture: true };
	}
}

function createPanel(): Component {
	panelComponent ??= new BashLogPanel();
	return panelComponent;
}

function restoreBaseLayout(): void {
	const tui = layout.tui;
	if (!tui || !isViewportTUI(tui) || !layout.baseRoot) return;
	try {
		tui.setLayoutRoot(layout.baseRoot);
		layout.composedRoot = layout.baseRoot;
		tui.requestRender(true);
	} catch {
		/* regular mode or disposed tui */
	}
}

function hideOverlay(): void {
	if (!overlayHandle) return;
	try {
		overlayHandle.hide();
	} catch {
		/* already gone */
	}
	overlayHandle = undefined;
}

function showRegularOverlay(): void {
	const tui = layout.tui;
	if (!tui || isViewportTUI(tui) || !visible) return;
	hideOverlay();
	overlayHandle = tui.showOverlay(createPanel(), {
		anchor: "top-right",
		width: displayedPanelWidth(tui.terminal.columns || 120),
		maxHeight: "100%",
		nonCapturing: true,
		visible: (termWidth) => termWidth >= MIN_TERM_WIDTH,
	});
}

function applyLayout(): void {
	const tui = layout.tui;
	if (!tui) return;

	if (!visible) {
		hideOverlay();
		restoreBaseLayout();
		return;
	}

	if (!isViewportTUI(tui)) {
		showRegularOverlay();
		return;
	}

	hideOverlay();
	const currentRoot = (tui as TUI & { layoutRoot?: Component }).layoutRoot;
	if (!layout.baseRoot) layout.baseRoot = currentRoot ?? null;
	if (!layout.baseRoot) return;

	const termWidth = tui.terminal.columns || 120;
	const panelWidth = displayedPanelWidth(termWidth);
	const panel = createPanel();
	const composed = new HStack([
		{
			component: new MeasurementSafeVStack([{ component: layout.baseRoot, basis: 0, grow: 1, shrink: 1, minSize: 1 }]),
			basis: 0,
			grow: 1,
			shrink: 1,
			minSize: MIN_CHAT_WIDTH,
		},
		{
			component: panel,
			basis: panelWidth,
			grow: 0,
			shrink: 1,
			minSize: MIN_PANEL_WIDTH,
			visible: (viewport) => viewport.width >= MIN_TERM_WIDTH,
		},
	]);
	// HStack copies entry options, so resize must mutate the stack's own entry.
	const liveEntries = (composed as HStack & { entries: Array<{ component: Component; basis?: number }> }).entries;
	panelEntry = liveEntries.find((entry) => entry.component === panel) as typeof panelEntry;

	try {
		tui.setLayoutRoot(composed);
		layout.composedRoot = composed;
		tui.requestRender(true);
	} catch {
		/* ignore layout failures */
	}
}

function selfHealLayout(): void {
	const tui = layout.tui;
	if (!tui || !visible || !isViewportTUI(tui) || !layout.baseRoot) return;
	const current = (tui as TUI & { layoutRoot?: Component }).layoutRoot;
	if (current === layout.baseRoot) applyLayout();
}

function attachTui(tui: TUI, theme: Theme): void {
	themeRef = theme;
	if (layout.tui !== tui) {
		layout.tui = tui;
		layout.baseRoot = isViewportTUI(tui) ? ((tui as TUI & { layoutRoot?: Component }).layoutRoot ?? null) : null;
		layout.composedRoot = layout.baseRoot;
	} else if (isViewportTUI(tui) && layout.composedRoot && (tui as TUI & { layoutRoot?: Component }).layoutRoot !== layout.composedRoot) {
		const current = (tui as TUI & { layoutRoot?: Component }).layoutRoot ?? null;
		if (current && current !== layout.baseRoot) {
			// Another wrap is not ours; keep the original base if we still know it.
		} else if (current) {
			layout.baseRoot = current;
		}
	}

	if (isViewportTUI(tui) && layout.baseRoot && (tui as TUI & { layoutRoot?: Component }).layoutRoot !== layout.baseRoot) {
		const current = (tui as TUI & { layoutRoot?: Component }).layoutRoot;
		if (current && current !== layout.composedRoot) {
			try {
				tui.setLayoutRoot(layout.baseRoot);
			} catch {
				/* ignore */
			}
		}
	}

	applyLayout();
}

function compactBashLine(
	theme: Theme,
	width: number,
	command: string,
	opts: { running: boolean; error: boolean; cancelled?: boolean; exitCode?: number; durationMs?: number; user?: boolean; excludeFromContext?: boolean },
): string {
	const glyph = opts.running
		? theme.fg("warning", "●")
		: opts.cancelled
			? theme.fg("warning", "■")
			: opts.error
				? theme.fg("error", "✗")
				: theme.fg("success", "✓");
	const prompt = opts.user ? (opts.excludeFromContext ? "!!" : "!") : "$";
	const duration = opts.durationMs !== undefined ? theme.fg("dim", ` ${formatDuration(opts.durationMs)}`) : "";
	const exit = opts.error && opts.exitCode !== undefined ? theme.fg("error", ` exit ${opts.exitCode}`) : "";
	const line = `${glyph} ${theme.fg(opts.user ? "bashMode" : "muted", prompt)} ${theme.fg("toolTitle", oneLine(command) || "…")}${exit}${duration}`;
	return clampLine(line, Math.max(1, width), "…");
}

function installPatches(): void {
	const store = ((globalThis as Record<symbol, PatchStore>)[PATCH_KEY] ??= {});
	const toolProto = ToolExecutionComponent.prototype as ToolExecutionComponent & {
		toolName: string;
		args: { command?: string };
		isPartial: boolean;
		result?: { isError?: boolean; durationMs?: number; content?: unknown };
	};
	const bashProto = BashExecutionComponent.prototype as BashExecutionComponent & {
		command: string;
		status: string;
		exitCode?: number;
		colorKey: string;
	};

	if (!store.toolRender) {
		store.toolRender = toolProto.render;
		toolProto.render = function (width: number) {
			const lines = store.toolRender!.call(this, width);
			if (this.toolName === "bash" && lines[0] === "") return lines.slice(1);
			return lines;
		};
	}

	if (!store.bashRender) {
		store.bashRender = bashProto.render;
		bashProto.render = function (width: number) {
			const theme = themeRef;
			if (!theme) return store.bashRender!.call(this, width);
			const running = this.status === "running";
			const cancelled = this.status === "cancelled";
			const error = this.status === "error";
			return [
				compactBashLine(theme, width, this.command, {
					running,
					error,
					cancelled,
					exitCode: this.exitCode,
					user: true,
					excludeFromContext: this.colorKey === "dim",
				}),
			];
		};
	}
}

function restorePatches(): void {
	const store = (globalThis as Record<symbol, PatchStore>)[PATCH_KEY];
	if (!store) return;
	if (store.toolRender) {
		(ToolExecutionComponent.prototype as { render: typeof store.toolRender }).render = store.toolRender;
	}
	if (store.bashRender) {
		(BashExecutionComponent.prototype as { render: typeof store.bashRender }).render = store.bashRender;
	}
	delete (globalThis as Record<symbol, PatchStore>)[PATCH_KEY];
}

export default function (pi: ExtensionAPI) {
	installPatches();

	pi.registerToolRenderer((toolName, next) => {
		if (toolName !== "bash") return next();
		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const command = typeof args?.command === "string" ? args.command : "";
				const running = context.isPartial || !context.executionStarted;
				return {
					invalidate() {},
					render(width: number) {
						return [
							compactBashLine(theme, width, command, {
								running,
								error: context.isError,
								durationMs: context.durationMs,
							}),
						];
					},
				};
			},
			renderResult() {
				return {
					invalidate() {},
					render() {
						return [];
					},
				};
			},
		};
	});

	pi.on("session_start", (_event, ctx) => {
		installPatches();
		loadPreferredWidth();
		rebuildFromSession(ctx.sessionManager);
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
			attachTui(tui, theme);
			return {
				invalidate() {},
				render() {
					themeRef = ctx.ui.theme;
					selfHealLayout();
					if (syncPanelBasis()) layout.tui?.requestRender();
					return [];
				},
			};
		});
		ctx.ui.setStatus(WIDGET_KEY, visible ? "bash log" : undefined);
	});

	pi.on("session_tree", (_event, ctx) => {
		rebuildFromSession(ctx.sessionManager);
	});

	pi.on("session_shutdown", () => {
		hideOverlay();
		restoreBaseLayout();
		restorePatches();
		layout.tui = null;
		layout.composedRoot = null;
		panelComponent = undefined;
		panelEntry = undefined;
		logScroll = undefined;
		resizing = false;
	});

	pi.on("tool_execution_start", (event) => {
		if (event.toolName !== "bash") return;
		const command = typeof event.args?.command === "string" ? event.args.command : "";
		startEntry({
			id: event.toolCallId,
			source: "agent",
			command,
			nested: Boolean(event.parentToolCallId),
		});
	});

	pi.on("tool_execution_update", (event) => {
		if (event.toolName !== "bash") return;
		if (!entriesById.has(event.toolCallId)) {
			startEntry({
				id: event.toolCallId,
				source: "agent",
				command: typeof event.args?.command === "string" ? event.args.command : "",
				nested: Boolean(event.parentToolCallId),
			});
		}
		setOutput(event.toolCallId, textFromResult(event.partialResult));
	});

	pi.on("tool_execution_end", (event) => {
		if (event.toolName !== "bash") return;
		if (!entriesById.has(event.toolCallId)) {
			startEntry({
				id: event.toolCallId,
				source: "agent",
				command: typeof event.args?.command === "string" ? event.args.command : "",
				nested: Boolean(event.parentToolCallId),
			});
		}
		finishEntry(event.toolCallId, {
			output: textFromResult(event.result),
			isError: event.isError,
			durationMs: event.durationMs,
		});
	});

	pi.on("user_bash", (event) => {
		const id = `user-${++userSeq}-${Date.now()}`;
		startEntry({
			id,
			source: "user",
			command: event.command,
			excludeFromContext: event.excludeFromContext,
		});
		const settings = pi.getSettings() as { shellPath?: string };
		const local = createLocalBashOperations({ shellPath: settings.shellPath });
		return {
			operations: {
				async exec(command, cwd, options) {
					try {
						const result = await local.exec(command, cwd, {
							...options,
							onData(data) {
								options.onData(data);
								appendOutput(id, data.toString("utf8"));
							},
						});
						finishEntry(id, {
							exitCode: result.exitCode ?? undefined,
							isError: result.exitCode !== 0,
							cancelled: options.signal?.aborted,
						});
						return result;
					} catch (error) {
						finishEntry(id, {
							isError: true,
							cancelled: options.signal?.aborted,
						});
						throw error;
					}
				},
			},
		};
	});

	const toggle = (ctx: { ui: { notify(message: string, level?: "info" | "warning" | "error"): void; setStatus(key: string, text: string | undefined): void } }) => {
		visible = !visible;
		applyLayout();
		ctx.ui.setStatus(WIDGET_KEY, visible ? "bash log" : undefined);
		ctx.ui.notify(visible ? "Bash log on" : "Bash log off", "info");
	};

	pi.registerCommand("bash-log", {
		description: "Toggle the bash log panel, or set its width: /bash-log 48",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (!arg) {
				toggle(ctx);
				return;
			}
			if (arg === "reset") {
				resetPanelWidth();
				ctx.ui.notify("Bash log width reset", "info");
				return;
			}
			const width = Number(arg);
			if (!Number.isFinite(width)) {
				ctx.ui.notify("Usage: /bash-log [width|reset]", "warning");
				return;
			}
			setPreferredPanelWidth(width);
			ctx.ui.notify(`Bash log width ${displayedPanelWidth(layout.tui?.terminal.columns || 120)}`, "info");
		},
	});

	pi.registerShortcut("ctrl+shift+b", {
		description: "Toggle bash log panel",
		handler: async (ctx) => {
			toggle(ctx);
		},
	});

	pi.registerShortcut("ctrl+shift+left", {
		description: "Widen bash log panel",
		handler: async () => {
			nudgePanelWidth(RESIZE_STEP);
		},
	});

	pi.registerShortcut("ctrl+shift+right", {
		description: "Narrow bash log panel",
		handler: async () => {
			nudgePanelWidth(-RESIZE_STEP);
		},
	});
}
