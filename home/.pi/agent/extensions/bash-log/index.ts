/**
 * Persistent bash log panel for pi.
 *
 * Shows agent `bash` calls and user `!` / `!!` commands in a right-hand dock
 * (fullscreen) and collapses the matching chat rows to a single line.
 */

import {
	BashExecutionComponent,
	createLocalBashOperations,
	ToolExecutionComponent,
	type ExtensionAPI,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	HStack,
	isViewportTUI,
	ScrollView,
	truncateToWidth,
	visibleWidth,
	VStack,
	wrapTextWithAnsi,
	type Component,
	type OverlayHandle,
	type TUI,
} from "@earendil-works/pi-tui";

const WIDGET_KEY = "bash-log";
const LAYOUT_KEY = Symbol.for("pi.bash-log.layout");
const PATCH_KEY = Symbol.for("pi.bash-log.patches");
const MIN_TERM_WIDTH = 96;
const MIN_PANEL_WIDTH = 28;
const MAX_PANEL_WIDTH = 56;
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
let panelCacheLines: string[] = [];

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
	return upsertEntry({
		output: "",
		status: "running",
		startedAt: partial.startedAt ?? Date.now(),
		...partial,
	});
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
	bump();
}

function clearEntries(): void {
	entries.length = 0;
	entriesById.clear();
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

function panelWidthFor(termWidth: number): number {
	return Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(termWidth * 0.34)));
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

function renderPanelLines(width: number, theme: Theme): string[] {
	if (panelCacheVersion === version && panelCacheWidth === width) return panelCacheLines;

	const inner = Math.max(8, width - 2);
	const lines: string[] = [];
	if (entries.length === 0) {
		lines.push(theme.fg("muted", "No bash commands yet"));
	}

	for (const entry of entries) {
		const duration = formatDuration(entry.durationMs ?? (entry.status === "running" ? Date.now() - entry.startedAt : undefined));
		const exit =
			entry.status === "error" && entry.exitCode !== undefined
				? theme.fg("error", ` exit ${entry.exitCode}`)
				: entry.status === "cancelled"
					? theme.fg("warning", " cancelled")
					: "";
		const head = `${statusGlyph(entry, theme)} ${sourceLabel(entry, theme)} ${theme.fg("toolTitle", entry.command || "…")}`;
		const tail = duration ? theme.fg("dim", ` ${duration}`) : "";
		for (const line of wrapTextWithAnsi(`${head}${exit}${tail}`, inner)) {
			lines.push(line);
		}
		const output = entry.output.trimEnd();
		if (output) {
			for (const raw of output.split("\n")) {
				const styled = theme.fg(entry.status === "error" ? "error" : "toolOutput", raw.length ? raw : " ");
				for (const line of wrapTextWithAnsi(styled, inner)) {
					lines.push(`  ${line}`);
				}
			}
		} else if (entry.status !== "running") {
			lines.push(theme.fg("dim", "  (no output)"));
		}
		lines.push("");
	}

	panelCacheWidth = width;
	panelCacheVersion = version;
	panelCacheLines = lines;
	return lines;
}

class LogBody implements Component {
	invalidate(): void {
		panelCacheVersion = -1;
	}

	render(width: number): string[] {
		const theme = themeRef;
		if (!theme) return ["bash log"];
		return renderPanelLines(width, theme);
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

function createPanel(): Component {
	return new VStack([
		{ component: new PanelHeader(), basis: 2, grow: 0, shrink: 0 },
		{
			component: new ScrollView(new LogBody(), {
				follow: "end",
				scrollbar: "auto",
			}),
			basis: 0,
			grow: 1,
			shrink: 1,
			minSize: 3,
		},
	]);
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
		width: "36%",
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
	const panelWidth = panelWidthFor(termWidth);
	const composed = new HStack([
		{
			component: new MeasurementSafeVStack([{ component: layout.baseRoot, basis: 0, grow: 1, shrink: 1, minSize: 1 }]),
			basis: 0,
			grow: 1,
			shrink: 1,
			minSize: 40,
		},
		{
			component: createPanel(),
			basis: panelWidth,
			grow: 0,
			shrink: 0,
			minSize: MIN_PANEL_WIDTH,
			visible: (viewport) => viewport.width >= MIN_TERM_WIDTH,
		},
	]);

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
	const line = `${glyph} ${theme.fg(opts.user ? "bashMode" : "muted", prompt)} ${theme.fg("toolTitle", command || "…")}${exit}${duration}`;
	return truncateToWidth(line, Math.max(1, width), "…");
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
		rebuildFromSession(ctx.sessionManager);
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
			attachTui(tui, theme);
			return {
				invalidate() {},
				render() {
					themeRef = ctx.ui.theme;
					selfHealLayout();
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
		description: "Toggle the persistent bash log panel",
		handler: async (_args, ctx) => {
			toggle(ctx);
		},
	});

	pi.registerShortcut("ctrl+shift+b", {
		description: "Toggle bash log panel",
		handler: async (ctx) => {
			toggle(ctx);
		},
	});
}
