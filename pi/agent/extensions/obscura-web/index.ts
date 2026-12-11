/**
 * Obscura Web Tools for Pi - web_fetch and web_search.
 *
 * Both tools drive the local obscura daemon (`obscura serve`, CDP on
 * ws://127.0.0.1:9222, managed by the `obscura` systemd user service)
 * through puppeteer-core. Before every call, cookies are synced from the
 * hardcoded Firefox ESR profile (izbmdok1.default-esr) by
 * ~/.local/share/obscura/sync-firefox-cookies.py and injected into the
 * obscura browser context over CDP (Network.setCookies); the daemon also
 * seeds the same jar from storage-dir/cookies.json at startup.
 *
 * - web_search opens both duckduckgo.com and google.com in parallel,
 *   types the query into each search box and presses Enter (like a
 *   user), then returns a structured list interleaving Google and
 *   DuckDuckGo results. If Google bot-checks or fails, DuckDuckGo
 *   results are returned on their own.
 * - web_fetch loads a URL with `Referer: https://www.google.com/` and
 *   returns the page as markdown (default), text, or html.
 *
 * Output is truncated with pi's built-in limits (DEFAULT_MAX_LINES /
 * DEFAULT_MAX_BYTES); full output goes to a temp file when truncated.
 * If the daemon is down, the tools run
 * `systemctl --user start obscura.service` once and retry connecting.
 */

import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type TruncationResult,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import puppeteer from "puppeteer-core";
import type { Browser, CDPSession, HTTPRequest, Page } from "puppeteer-core";
import { Type } from "typebox";

const CDP_ENDPOINT =
	process.env.OBSCURA_CDP_ENDPOINT ?? "ws://127.0.0.1:9222";
const SYNC_SCRIPT = join(
	homedir(),
	".local/share/obscura/sync-firefox-cookies.py",
);
const GOOGLE_REFERER = "https://www.google.com/";
const DUCKDUCKGO_HOME = "https://duckduckgo.com/";
const GOOGLE_HOME = "https://www.google.com/";
const DEFAULT_TIMEOUT_MS = 30_000;

type FetchFormat = "markdown" | "text" | "html";

interface SyncedCookie {
	name: string;
	value: string;
	domain: string;
	path: string;
	secure: boolean;
	httpOnly: boolean;
	sameSite: string;
	expires: number | null;
	hostOnly?: boolean;
}

interface WebFetchDetails {
	url: string;
	finalUrl?: string;
	title?: string;
	status?: number;
	format: FetchFormat;
	cookiesInjected?: number;
	truncation?: TruncationResult;
	fullOutputPath?: string;
}

type SearchSource = "google" | "duckduckgo";

interface SearchResultItem {
	title: string;
	url: string;
	snippet: string;
	source: SearchSource;
}

interface WebSearchDetails {
	query: string;
	numResults: number;
	count: number;
	results: SearchResultItem[];
	blocked?: boolean;
	googleBlocked?: boolean;
	googleCount?: number;
	duckduckgoCount?: number;
	googleError?: string;
	duckduckgoError?: string;
	finalUrl?: string;
	cookiesInjected?: number;
	truncation?: TruncationResult;
	fullOutputPath?: string;
}

const WebFetchParams = Type.Object({
	url: Type.String({ description: "Absolute http(s) URL to fetch" }),
	format: Type.Optional(
		StringEnum(["markdown", "text", "html"] as const, {
			description:
				"Output format (default markdown): markdown via obscura LP.getMarkdown, readable text, or raw HTML",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Integer({
			description: "Navigation timeout in milliseconds (default 30000)",
			minimum: 1000,
			maximum: 120000,
		}),
	),
});

const WebSearchParams = Type.Object({
	query: Type.String({
		description: "Search query to run on both Google and DuckDuckGo",
	}),
	num_results: Type.Optional(
		Type.Integer({
			description: "Maximum number of results to return (default 10, max 50)",
			minimum: 1,
			maximum: 50,
		}),
	),
});

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export default function obscuraWebExtension(pi: ExtensionAPI) {
	async function runChecked(
		command: string,
		args: string[],
		signal?: AbortSignal,
		timeout?: number,
	): Promise<string> {
		const result = await pi.exec(command, args, { signal, timeout });
		if (result.code !== 0) {
			const detail = (result.stderr || result.stdout).trim().slice(0, 500);
			throw new Error(
				`${command} ${args.join(" ")} failed (code ${result.code})${detail ? `: ${detail}` : ""}`,
			);
		}
		return result.stdout;
	}

	async function syncCookies(
		signal?: AbortSignal,
	): Promise<{ cookies: SyncedCookie[]; error?: string }> {
		try {
			const stdout = await runChecked(
				"python3",
				[SYNC_SCRIPT, "--print-cookies"],
				signal,
				20_000,
			);
			const lines = stdout
				.trim()
				.split("\n")
				.filter((line) => line.trim().length > 0);
			const last = lines[lines.length - 1];
			if (!last) return { cookies: [], error: "cookie sync returned no output" };
			const parsed = JSON.parse(last) as SyncedCookie[];
			return { cookies: Array.isArray(parsed) ? parsed : [] };
		} catch (err) {
			// Cookies are best-effort ("if possible"): fetch/search continue.
			return { cookies: [], error: errorMessage(err) };
		}
	}

	async function connectBrowser(signal?: AbortSignal): Promise<Browser> {
		const tryConnect = () =>
			puppeteer.connect({
				browserWSEndpoint: CDP_ENDPOINT,
				timeout: 15_000,
			});
		try {
			return await tryConnect();
		} catch (firstError) {
			// Auto-start the daemon once, then poll until CDP answers.
			try {
				await pi.exec("systemctl", ["--user", "start", "obscura.service"], {
					signal,
					timeout: 60_000,
				});
			} catch {
				// Diagnosed by the polling loop below.
			}
			const deadline = Date.now() + 30_000;
			while (Date.now() < deadline) {
				if (signal?.aborted) throw new Error("Cancelled while connecting to obscura");
				try {
					return await tryConnect();
				} catch {
					await sleep(500);
				}
			}
			throw new Error(
				`Obscura CDP server at ${CDP_ENDPOINT} is unavailable (first error: ${errorMessage(firstError)}). ` +
					"Start it with: systemctl --user restart obscura.service | Logs: journalctl --user -u obscura.service",
			);
		}
	}

	async function sendCdp(
		client: CDPSession,
		method: string,
		params: Record<string, unknown>,
	): Promise<any> {
		const send = client.send.bind(client) as unknown as (
			method: string,
			params?: Record<string, unknown>,
		) => Promise<any>;
		return send(method, params);
	}

	function toCdpCookie(cookie: SyncedCookie): Record<string, unknown> {
		const cdpCookie: Record<string, unknown> = {
			name: cookie.name,
			value: cookie.value,
			secure: cookie.secure,
			httpOnly: cookie.httpOnly,
		};
		if (cookie.expires) cdpCookie.expires = cookie.expires;
		if (cookie.sameSite) cdpCookie.sameSite = cookie.sameSite;
		if (cookie.hostOnly) {
			// A url makes the cookie host-only in CDP, preserving the
			// exact-host scope Firefox stored (no leading-dot domain).
			const path = cookie.path?.startsWith("/")
				? cookie.path
				: `/${cookie.path ?? ""}`;
			cdpCookie.url = `https://${cookie.domain}${path}`;
		} else {
			cdpCookie.domain = cookie.domain;
			cdpCookie.path = cookie.path || "/";
		}
		return cdpCookie;
	}

	async function injectCookies(
		page: Page,
		cookies: SyncedCookie[],
	): Promise<number> {
		if (cookies.length === 0) return 0;
		const client = await page.createCDPSession();
		const cdpCookies = cookies.map(toCdpCookie);
		try {
			try {
				await sendCdp(client, "Network.enable", {});
			} catch {
				// Optional; setCookies works without it on obscura.
			}
			try {
				await sendCdp(client, "Network.setCookies", { cookies: cdpCookies });
				return cdpCookies.length;
			} catch {
				// Fall back to one-by-one so a single bad cookie cannot
				// block the whole jar.
				let injected = 0;
				for (const cookie of cdpCookies) {
					try {
						await sendCdp(client, "Network.setCookies", { cookies: [cookie] });
						injected += 1;
					} catch {
						// Skip cookies CDP rejects (prefix/expiry rules).
					}
				}
				return injected;
			}
		} finally {
			try {
				await client.detach();
			} catch {
				// Session may already be gone.
			}
		}
	}

	async function openPageWithCookies(
		browser: Browser,
		cookies: SyncedCookie[],
	): Promise<{ page: Page; injected: number }> {
		const page = await browser.newPage();
		try {
			const injected = await injectCookies(page, cookies);
			return { page, injected };
		} catch (err) {
			try {
				await page.close();
			} catch {
				// Ignore close failures on the error path.
			}
			throw err;
		}
	}

	async function waitForDomReady(page: Page): Promise<void> {
		try {
			await page.waitForFunction(
				() => document.readyState === "complete" || (document.body?.childElementCount ?? 0) > 0,
				{ timeout: 3000 },
			);
		} catch {
			// Best-effort settle only; extraction proceeds regardless.
		}
	}

	// Obscura sends neither puppeteer's goto `referer` option nor
	// Network.setExtraHTTPHeaders Referer on the wire for the main
	// document request, but Fetch interception header overrides do
	// arrive (verified against an echo service). So: intercept, and
	// continue document requests with an explicit Google Referer.
	// Note: document.referrer inside obscura stays "" because it is
	// computed from the initiator (about:blank), not the wire header.
	async function gotoWithGoogleReferer(page: Page, url: string, timeoutMs: number) {
		await page.setRequestInterception(true);
		const handler = (request: HTTPRequest) => {
			if (request.resourceType() === "document") {
				request
					.continue({
						headers: { ...request.headers(), Referer: GOOGLE_REFERER },
					})
					.catch(() => {});
			} else {
				request.continue().catch(() => {});
			}
		};
		page.on("request", handler);
		try {
			return await page.goto(url, {
				waitUntil: "domcontentloaded",
				timeout: timeoutMs,
			});
		} finally {
			page.off("request", handler);
			try {
				await page.setRequestInterception(false);
			} catch {
				// Page may already be closing on the error path.
			}
		}
	}

	async function truncateForModel(
		text: string,
		prefix: string,
	): Promise<{ truncation: TruncationResult; fullOutputPath?: string }> {
		const truncation = truncateHead(text, {
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: DEFAULT_MAX_BYTES,
		});
		if (!truncation.truncated) return { truncation };
		const dir = await mkdtemp(join(tmpdir(), `pi-${prefix}-`));
		const fullOutputPath = join(dir, "output.txt");
		await writeFile(fullOutputPath, text, "utf8");
		return { truncation, fullOutputPath };
	}

	function truncationNotice(
		truncation: TruncationResult,
		fullOutputPath?: string,
	): string {
		if (!truncation.truncated) return "";
		const omittedLines = truncation.totalLines - truncation.outputLines;
		const omittedBytes = truncation.totalBytes - truncation.outputBytes;
		let notice = `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`;
		notice += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
		notice += ` ${omittedLines} lines (${formatSize(omittedBytes)}) omitted.`;
		if (fullOutputPath) notice += ` Full output saved to: ${fullOutputPath}`;
		notice += "]";
		return notice;
	}

	async function extractMarkdown(page: Page): Promise<string> {
		let client: CDPSession | undefined;
		try {
			client = await page.createCDPSession();
			const result = await sendCdp(client, "LP.getMarkdown", {});
			const markdown = typeof result?.markdown === "string" ? result.markdown : "";
			if (markdown.trim()) return markdown;
		} catch {
			// Fall through to readable text extraction.
		} finally {
			try {
				await client?.detach();
			} catch {
				// Ignore detach failures.
			}
		}
		return page.evaluate(() => document.body?.innerText ?? "");
	}

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch (Obscura)",
		description:
			`Fetch a web page through the local Obscura browser daemon with Firefox cookies injected and Referer set to ${GOOGLE_REFERER} (as if arriving from a Google search page). ` +
			`Returns markdown by default (format: markdown|text|html). Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)} (whichever is hit first); full output is saved to a temp file when truncated.`,
		promptSnippet:
			"Fetch a URL through local Obscura (Firefox cookies, Google referrer)",
		promptGuidelines: [
			"Use web_fetch when you need the contents of a specific page whose URL is known; use web_search first when you only have a topic.",
		],
		parameters: WebFetchParams,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const format = (params.format ?? "markdown") as FetchFormat;
			const baseDetails: WebFetchDetails = { url: params.url, format };
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Cancelled" }], details: baseDetails };
			}

			let parsedUrl: URL;
			try {
				parsedUrl = new URL(params.url);
			} catch {
				throw new Error(`Invalid URL: ${params.url}`);
			}
			if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
				throw new Error(`Only http(s) URLs are supported: ${params.url}`);
			}
			const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;

			let browser: Browser | undefined;
			let page: Page | undefined;
			try {
				onUpdate?.({
					content: [{ type: "text", text: "Syncing Firefox cookies..." }],
					details: baseDetails,
				});
				const { cookies, error: cookieError } = await syncCookies(signal);

				onUpdate?.({
					content: [{ type: "text", text: "Connecting to obscura..." }],
					details: baseDetails,
				});
				browser = await connectBrowser(signal);
				const opened = await openPageWithCookies(browser, cookies);
				page = opened.page;

				onUpdate?.({
					content: [{ type: "text", text: `Loading ${params.url}...` }],
					details: { ...baseDetails, cookiesInjected: opened.injected },
				});
				const response = await gotoWithGoogleReferer(page, params.url, timeoutMs);
				await waitForDomReady(page);
				if (signal?.aborted) {
					return {
						content: [{ type: "text", text: "Cancelled" }],
						details: { ...baseDetails, cookiesInjected: opened.injected },
					};
				}

				const finalUrl = page.url();
				const title = await page.title().catch(() => "");
				let body: string;
				if (format === "html") {
					body = await page.content();
				} else if (format === "text") {
					body = await page.evaluate(() => document.body?.innerText ?? "");
				} else {
					body = await extractMarkdown(page);
				}

				const header = [
					`URL: ${finalUrl}`,
					`Title: ${title || "(none)"}`,
					`HTTP: ${response?.status() ?? "-"}`,
					`Cookies: ${opened.injected} from Firefox injected via CDP`,
					...(cookieError
						? [
								`Warning: Firefox cookie sync failed (${cookieError}); page fetched without injected cookies.`,
							]
						: []),
					...(!cookieError && cookies.length > 0 && opened.injected === 0
						? [
								"Warning: Firefox cookies were synced but CDP injection accepted none of them; page fetched without injected cookies.",
							]
						: []),
				].join("\n");
				const fullText = `${header}\n\n${body.trim() || "(empty page body)"}`;
				const { truncation, fullOutputPath } = await truncateForModel(
					fullText,
					"web-fetch",
				);
				const details: WebFetchDetails = {
					url: params.url,
					finalUrl,
					title: title || undefined,
					status: response?.status(),
					format,
					cookiesInjected: opened.injected,
					truncation,
					fullOutputPath,
				};
				return {
					content: [
						{
							type: "text",
							text: truncation.content + truncationNotice(truncation, fullOutputPath),
						},
					],
					details,
				};
			} finally {
				try {
					await page?.close();
				} catch {
					// Ignore close failures.
				}
				try {
					browser?.disconnect();
				} catch {
					// Ignore disconnect failures.
				}
			}
		},
		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("web_fetch "));
			text += theme.fg("accent", args.url);
			if (args.format) text += theme.fg("muted", ` (${args.format})`);
			return new Text(text, 0, 0);
		},
		renderResult(result, { isPartial }, theme, _context) {
			const details = result.details as WebFetchDetails | undefined;
			if (isPartial) {
				return new Text(theme.fg("warning", "Fetching via obscura..."), 0, 0);
			}
			let text = theme.fg("success", details?.title || details?.finalUrl || "Fetched");
			if (details?.truncation?.truncated) text += theme.fg("warning", " (truncated)");
			return new Text(text, 0, 0);
		},
	});

	type EngineOutcome = {
		results: SearchResultItem[];
		blocked: boolean;
		finalUrl?: string;
		error?: string;
	};

	async function findSearchBox(
		page: Page,
		candidates: string[],
		signal?: AbortSignal,
		timeoutMs = 10_000,
	): Promise<string | undefined> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (signal?.aborted) return undefined;
			for (const candidate of candidates) {
				const element = await page.$(candidate).catch(() => null);
				if (element) return candidate;
			}
			await sleep(250);
		}
		return undefined;
	}

	async function typeQueryAndEnter(
		page: Page,
		selector: string,
		query: string,
	): Promise<void> {
		try {
			await page.focus(selector);
		} catch {
			await page.click(selector);
		}
		await page.keyboard.type(query, { delay: 35 });
		await page.keyboard.press("Enter");
	}

	// Both engines navigate client-side (DuckDuckGo) or via form submit
	// (Google) and render results asynchronously, so poll for result
	// markers (or a bot-check page) instead of waitForNavigation.
	async function pollEngineResults(
		page: Page,
		source: SearchSource,
		signal?: AbortSignal,
		timeoutMs = 20_000,
	): Promise<{ found: boolean; blocked: boolean }> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (signal?.aborted) return { found: false, blocked: false };
			const state = await page
				.evaluate((engine: string) => {
					const text = document.body?.innerText ?? "";
					if (engine === "google") {
						return {
							count: document.querySelectorAll("#rso h3, .g h3").length,
							links: document.querySelectorAll("#rso a[href]").length,
							blocked:
								/\/sorry\//.test(location.href) ||
								/unusual traffic|not a robot|are you a robot|captcha/i.test(text),
						};
					}
					return {
						count: document.querySelectorAll(
							'[data-testid="result"] a[data-testid="result-title-a"], .result__title a, a.result__a',
						).length,
						links: document.querySelectorAll("#results a[href]").length,
						blocked:
							/anomaly|bots use duckduckgo|captcha/i.test(text) ||
							/anomaly/i.test(location.href),
					};
				}, source)
				.catch(() => ({ count: 0, links: 0, blocked: false }));
			if (state.blocked) return { found: false, blocked: true };
			if (state.count > 0 || state.links > 0) return { found: true, blocked: false };
			await sleep(500);
		}
		return { found: false, blocked: false };
	}

	async function extractDuckDuckGoResults(page: Page): Promise<SearchResultItem[]> {
		return (await page.evaluate(() => {
			const clean = (value: string) => (value || "").replace(/\s+/g, " ").trim();
			const normalizeUrl = (raw: string): string => {
				try {
					const url = new URL(raw, location.href);
					if (
						url.hostname.endsWith("duckduckgo.com") &&
						url.pathname.startsWith("/l")
					) {
						const uddg = url.searchParams.get("uddg");
						if (uddg) return uddg;
					}
					if (url.protocol !== "http:" && url.protocol !== "https:") return "";
					if (url.hostname.endsWith("duckduckgo.com")) return "";
					return url.href;
				} catch {
					return "";
				}
			};
			const results: SearchResultItem[] = [];
			const seen = new Set<string>();
			const take = (title: string, href: string, snippet: string) => {
				const normalizedUrl = normalizeUrl(href);
				const cleanTitle = clean(title);
				if (!normalizedUrl || !cleanTitle) return;
				const key = `${normalizedUrl}|${cleanTitle}`;
				if (seen.has(key)) return;
				seen.add(key);
				results.push({
					title: cleanTitle,
					url: normalizedUrl,
					snippet: clean(snippet),
					source: "duckduckgo",
				});
			};

			const blocks = [
				...document.querySelectorAll(
					'[data-testid="result"], .result, .web-result, .web__result',
				),
			];
			if (blocks.length > 0) {
				for (const block of blocks) {
					// Current DuckDuckGo markup: title link is
					// a[data-testid="result-title-a"] (direct href);
					// context-menu anchors precede it, so never
					// fall back to a generic a[href] here.
					const anchor =
						block.querySelector('a[data-testid="result-title-a"]') ??
						block.querySelector('a[data-testid="result-title-link"]') ??
						block.querySelector("a.result__a") ??
						block.querySelector(".result__title a") ??
						block.querySelector("h2 a, h3 a");
					const heading = block.querySelector("h2, h3");
					const titleText = anchor?.textContent ?? heading?.textContent ?? "";
					let snippet =
						block.querySelector(
							'[data-testid="result-snippet"], .result__snippet, .snippet, [data-testid="result-description"]',
						)?.textContent ?? "";
					if (!clean(snippet)) {
						// Snippet has no dedicated element in the
						// current layout: it is the block text that
						// follows the title ("<site> <url> <Title> <snippet>").
						const blockText = clean(block.innerText ?? "");
						const cleanTitle = clean(titleText);
						if (cleanTitle && blockText.includes(cleanTitle)) {
							snippet = blockText
								.slice(blockText.indexOf(cleanTitle) + cleanTitle.length)
								.trim();
						}
					}
					take(titleText, anchor?.getAttribute("href") ?? "", snippet);
				}
			} else {
				const anchors = [
					...document.querySelectorAll(
						'#results a.result__a, #results [data-testid="result"] a, #results a[href]',
					),
				];
				for (const anchor of anchors) {
					const container = anchor.closest("li, div");
					const snippetEl = container?.querySelector(".result__snippet, .snippet");
					take(
						anchor.textContent ?? "",
						anchor.getAttribute("href") ?? "",
						snippetEl?.textContent ?? "",
					);
				}
			}
			return results;
		})) as SearchResultItem[];
	}

	async function extractGoogleResults(page: Page): Promise<SearchResultItem[]> {
		return (await page.evaluate(() => {
			const clean = (value: string) => (value || "").replace(/\s+/g, " ").trim();
			const normalizeUrl = (raw: string): string => {
				try {
					const url = new URL(raw, location.href);
					// Classic layout: /url?q=<target>
					if (url.hostname.endsWith("google.com") && url.pathname === "/url") {
						const q = url.searchParams.get("q");
						if (q) return q;
					}
					if (url.protocol !== "http:" && url.protocol !== "https:") return "";
					// Current layout: /goto?url=<opaque> — kept absolute here
					// and resolved to the direct target in Node afterwards.
					return url.href;
				} catch {
					return "";
				}
			};
			const results: SearchResultItem[] = [];
			const seen = new Set<string>();
			// Organic results live in #rso (AI-overview headings sit
			// outside it and have no wrapping anchor; .g is the classic
			// result class kept as a fallback).
			const headings = [...document.querySelectorAll("#rso h3, .g h3")];
			for (const heading of headings) {
				const anchor = heading.closest("a[href]");
				if (!anchor) continue;
				const title = clean(heading.textContent);
				if (!title) continue;
				const block = heading.closest("[data-hveid]") ?? anchor;
				const snippet =
					block.querySelector("[data-snippet-text], .VwiC3b, [data-contentx]")
						?.textContent ?? "";
				const normalizedUrl = normalizeUrl(anchor.getAttribute("href") ?? "");
				if (!normalizedUrl) continue;
				const key = `${normalizedUrl}|${title}`;
				if (seen.has(key)) continue;
				seen.add(key);
				results.push({
					title,
					url: normalizedUrl,
					snippet: clean(snippet),
					source: "google",
				});
			}
			return results;
		})) as SearchResultItem[];
	}

	// Google's current result links are /goto?url=<opaque> redirectors;
	// a manual-redirect fetch reveals the direct target in Location.
	async function resolveGoogleGotoUrls(results: SearchResultItem[]): Promise<void> {
		const targets = results.filter((item) => {
			try {
				const url = new URL(item.url);
				return url.hostname === "www.google.com" && url.pathname === "/goto";
			} catch {
				return false;
			}
		});
		if (targets.length === 0) return;
		let userAgent = "";
		try {
			const envText = await readFile(
				join(homedir(), ".config/obscura/obscura.env"),
				"utf8",
			);
			userAgent =
				envText.match(/OBSCURA_FIREFOX_UA="?([^"\n]+)"?/)?.[1]?.trim() ?? "";
		} catch {
			// Fall back to fetch's own UA.
		}
		// Sequential on purpose: parallel /goto hits get throttled by
		// Google after the first couple of requests (no Location).
		// A second pass shortly after retries the still-unresolved ones.
		for (let pass = 0; pass < 2; pass++) {
			const pending = targets.filter((item) => {
				try {
					return new URL(item.url).pathname === "/goto";
				} catch {
					return false;
				}
			});
			if (pending.length === 0) break;
			if (pass > 0) await sleep(750);
			for (const item of pending) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 10_000);
			try {
				const response = await fetch(item.url, {
					redirect: "manual",
					headers: userAgent ? { "user-agent": userAgent } : undefined,
					signal: controller.signal,
				});
				const location = response.headers.get("location");
				try {
					await response.body?.cancel();
				} catch {
					// Body not needed.
				}
				if (location) item.url = new URL(location, item.url).href;
			} catch {
				// Keep the /goto URL; web_fetch can still follow it.
			} finally {
				clearTimeout(timer);
			}
			}
		}
	}

	async function searchDuckDuckGo(
		page: Page,
		query: string,
		signal: AbortSignal | undefined,
		limit: number,
		notify: (text: string) => void,
	): Promise<EngineOutcome> {
		try {
			// Two attempts: DuckDuckGo intermittently renders a blank
			// results page under rapid repeated searching from one IP;
			// going back to the homepage and re-typing usually fixes it.
			for (let attempt = 1; attempt <= 2; attempt++) {
				if (attempt === 2) {
					notify("DuckDuckGo results did not render; retrying once...");
				}
				await page.goto(DUCKDUCKGO_HOME, {
					waitUntil: "domcontentloaded",
					timeout: DEFAULT_TIMEOUT_MS,
				});
				const selector = await findSearchBox(
					page,
					[
						"input[name=\"q\"]",
						"textarea[name=\"q\"]",
						"#searchbox_input",
						"#search_form_input",
						"input[type=\"text\"]",
					],
					signal,
				);
				if (!selector) {
					const title = await page.title().catch(() => "");
					return {
						results: [],
						blocked: false,
						error: `DuckDuckGo search box not found (title: ${title || "-"}); layout may have changed or a bot-check page was served`,
						finalUrl: page.url(),
					};
				}
				notify(`Searching DuckDuckGo for "${query}"...`);
				await typeQueryAndEnter(page, selector, query);
				const poll = await pollEngineResults(page, "duckduckgo", signal, 20_000);
				if (poll.blocked) {
					return { results: [], blocked: true, finalUrl: page.url() };
				}
				if (poll.found) {
					await waitForDomReady(page);
					const parsed = await extractDuckDuckGoResults(page);
					return {
						results: parsed.slice(0, limit),
						blocked: false,
						finalUrl: page.url(),
					};
				}
				if (signal?.aborted) break;
			}
			return {
				results: [],
				blocked: false,
				error: "DuckDuckGo results did not render within timeout",
				finalUrl: page.url(),
			};
		} catch (err) {
			return { results: [], blocked: false, error: errorMessage(err) };
		}
	}

	async function searchGoogle(
		page: Page,
		query: string,
		signal: AbortSignal | undefined,
		limit: number,
		notify: (text: string) => void,
	): Promise<EngineOutcome> {
		try {
			for (let attempt = 1; attempt <= 2; attempt++) {
				if (attempt === 2) {
					notify("Google results did not render; retrying once...");
				}
				await page.goto(GOOGLE_HOME, {
					waitUntil: "domcontentloaded",
					timeout: DEFAULT_TIMEOUT_MS,
				});
				const selector = await findSearchBox(
					page,
					[
						"textarea[name=\"q\"]",
						"input[name=\"q\"]",
						"#searchbox_input",
						"#search_form_input",
						"input[type=\"text\"]",
					],
					signal,
				);
				if (!selector) {
					const title = await page.title().catch(() => "");
					return {
						results: [],
						blocked: false,
						error: `Google search box not found (title: ${title || "-"}); layout may have changed or a bot-check page was served`,
						finalUrl: page.url(),
					};
				}
				notify(`Searching Google for "${query}"...`);
				await typeQueryAndEnter(page, selector, query);
				const poll = await pollEngineResults(page, "google", signal, 20_000);
				if (poll.blocked) {
					return { results: [], blocked: true, finalUrl: page.url() };
				}
				if (poll.found) {
					await waitForDomReady(page);
					const parsed = await extractGoogleResults(page);
					const sliced = parsed.slice(0, limit);
					await resolveGoogleGotoUrls(sliced);
					return {
						results: sliced,
						blocked: false,
						finalUrl: page.url(),
					};
				}
				if (signal?.aborted) break;
			}
			return {
				results: [],
				blocked: false,
				error: "Google results did not render within timeout",
				finalUrl: page.url(),
			};
		} catch (err) {
			return { results: [], blocked: false, error: errorMessage(err) };
		}
	}

	// Alternate Google/DuckDuckGo strictly by rank (1st Google, 1st
	// DDG, 2nd Google, 2nd DDG, ...) until `limit` results are
	// collected or both lists end. The same page ranking in both
	// engines is kept twice: its source label carries that signal.
	function interleaveResults(
		google: SearchResultItem[],
		duckduckgo: SearchResultItem[],
		limit: number,
	): SearchResultItem[] {
		const out: SearchResultItem[] = [];
		let gi = 0;
		let di = 0;
		while (out.length < limit && (gi < google.length || di < duckduckgo.length)) {
			if (gi < google.length) out.push(google[gi++]);
			if (out.length >= limit) break;
			if (di < duckduckgo.length) out.push(duckduckgo[di++]);
		}
		return out;
	}

	pi.registerTool({
		name: "web_search",
		label: "Web Search (Obscura)",
		description:
			`Search the web with Google and DuckDuckGo in parallel through the local Obscura browser daemon: opens both homepages, types the query into each search box and presses Enter like a user, with Firefox cookies injected. ` +
			`Returns up to num_results (default 10) results interleaved by source rank (1st Google, 1st DuckDuckGo, 2nd Google, ...), each labelled [Google] or [DuckDuckGo] with title, URL and snippet. If Google bot-checks or fails, DuckDuckGo results are returned on their own. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}.`,
		promptSnippet:
			"Search Google and DuckDuckGo through local Obscura and return interleaved titled results with snippets",
		promptGuidelines: [
			"Use web_search when you need to discover pages about a topic; follow up with web_fetch to read a specific result in full.",
		],
		parameters: WebSearchParams,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const requested = params.num_results ?? 10;
			const baseDetails: WebSearchDetails = {
				query: params.query,
				numResults: requested,
				count: 0,
				results: [],
			};
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Cancelled" }], details: baseDetails };
			}

			let browser: Browser | undefined;
			const pages: Page[] = [];
			let injected = 0;
			try {
				onUpdate?.({
					content: [{ type: "text", text: "Syncing Firefox cookies..." }],
					details: baseDetails,
				});
				const { cookies, error: cookieError } = await syncCookies(signal);

				onUpdate?.({
					content: [
						{ type: "text", text: "Opening DuckDuckGo and Google..." },
					],
					details: baseDetails,
				});
				browser = await connectBrowser(signal);

				const ddgOpened = await openPageWithCookies(browser, cookies);
				pages.push(ddgOpened.page);
				injected = ddgOpened.injected;

				let googlePage: Page | undefined;
				let googleOpenError: string | undefined;
				try {
					const googleOpened = await openPageWithCookies(browser, cookies);
					googlePage = googleOpened.page;
					pages.push(googlePage);
					injected = Math.max(injected, googleOpened.injected);
				} catch (err) {
					googleOpenError = errorMessage(err);
				}

				const notify = (text: string) =>
					onUpdate?.({
						content: [{ type: "text", text }],
						details: { ...baseDetails, cookiesInjected: injected },
					});

				const fallback = (err: unknown): EngineOutcome => ({
					results: [],
					blocked: false,
					error: errorMessage(err),
				});
				const [ddgOutcome, googleOutcome] = await Promise.all([
					searchDuckDuckGo(
						ddgOpened.page,
						params.query,
						signal,
						requested,
						notify,
					).catch(fallback),
					googlePage
						? searchGoogle(
								googlePage,
								params.query,
								signal,
								requested,
								notify,
							).catch(fallback)
						: Promise.resolve<EngineOutcome>({
								results: [],
								blocked: false,
								error: googleOpenError ?? "Google page could not be opened",
							}),
				]);

				if (signal?.aborted) {
					return {
						content: [{ type: "text", text: "Cancelled" }],
						details: { ...baseDetails, cookiesInjected: injected },
					};
				}

				const merged = interleaveResults(
					googleOutcome.results,
					ddgOutcome.results,
					requested,
				);
				const googleShown = merged.filter((item) => item.source === "google").length;
				const ddgShown = merged.length - googleShown;

				const lines: string[] = [
					`Web results for "${params.query}" (${merged.length}: ${googleShown} Google + ${ddgShown} DuckDuckGo, interleaved):`,
					...(cookieError
						? [`Warning: Firefox cookie sync failed (${cookieError}); searched without injected cookies.`]
						: []),
					...(!cookieError && cookies.length > 0 && injected === 0
						? [
								"Warning: Firefox cookies were synced but CDP injection accepted none of them; searched without injected cookies.",
							]
						: []),
					...(googleOutcome.blocked
						? ["Google served a bot check; showing DuckDuckGo results only."]
						: []),
					...(!googleOutcome.blocked && googleOutcome.error && ddgOutcome.results.length > 0
						? [
								`Google search failed (${googleOutcome.error}); showing DuckDuckGo results only.`,
							]
						: []),
					...(ddgOutcome.blocked
						? ["DuckDuckGo served a bot check; showing Google results only."]
						: []),
					...(!ddgOutcome.blocked && ddgOutcome.error && googleOutcome.results.length > 0
						? [
								`DuckDuckGo search failed (${ddgOutcome.error}); showing Google results only.`,
							]
						: []),
				];
				merged.forEach((item, index) => {
					lines.push("");
					lines.push(
						`${index + 1}. [${item.source === "google" ? "Google" : "DuckDuckGo"}] ${item.title}`,
					);
					lines.push(`   ${item.url}`);
					if (item.snippet) lines.push(`   ${item.snippet}`);
				});
				if (merged.length === 0) {
					lines.push("");
					lines.push(
						`No results from either engine. Google: ${
							googleOutcome.blocked
								? "bot check"
								: googleOutcome.error || "no results parsed"
						} | DuckDuckGo: ${
							ddgOutcome.blocked
								? "bot check"
								: ddgOutcome.error || "no results parsed"
						}. Retry later or simplify the query.`,
					);
				}

				const { truncation, fullOutputPath } = await truncateForModel(
					lines.join("\n"),
					"web-search",
				);
				const details: WebSearchDetails = {
					query: params.query,
					numResults: requested,
					count: merged.length,
					results: merged,
					googleCount: googleOutcome.results.length,
					duckduckgoCount: ddgOutcome.results.length,
					finalUrl: ddgOutcome.finalUrl ?? googleOutcome.finalUrl,
					cookiesInjected: injected,
					truncation,
					fullOutputPath,
				};
				if (googleOutcome.blocked && ddgOutcome.blocked) details.blocked = true;
				if (googleOutcome.blocked) details.googleBlocked = true;
				if (googleOutcome.error) details.googleError = googleOutcome.error;
				if (ddgOutcome.error) details.duckduckgoError = ddgOutcome.error;

				return {
					content: [
						{
							type: "text",
							text: truncation.content + truncationNotice(truncation, fullOutputPath),
						},
					],
					details,
					...(merged.length === 0 ? { isError: true } : {}),
				};
			} finally {
				for (const page of pages) {
					try {
						await page.close();
					} catch {
						// Ignore close failures.
					}
				}
				try {
					browser?.disconnect();
				} catch {
					// Ignore disconnect failures.
				}
			}
		},
		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("web_search "));
			text += theme.fg("accent", `"${args.query}"`);
			if (args.num_results) text += theme.fg("muted", ` (${args.num_results})`);
			return new Text(text, 0, 0);
		},
		renderResult(result, { isPartial }, theme, _context) {
			const details = result.details as WebSearchDetails | undefined;
			if (isPartial) {
				return new Text(
					theme.fg("warning", "Searching Google and DuckDuckGo..."),
					0,
					0,
				);
			}
			if (details?.blocked) {
				return new Text(theme.fg("error", "Search bot check"), 0, 0);
			}
			let text = theme.fg("success", `${details?.count ?? 0} results`);
			if (details?.truncation?.truncated) text += theme.fg("warning", " (truncated)");
			return new Text(text, 0, 0);
		},
	});
}
