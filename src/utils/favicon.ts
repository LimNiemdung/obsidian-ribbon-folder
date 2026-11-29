import { App, base64ToArrayBuffer, normalizePath, requestUrl } from "obsidian";
import { computeHash } from "./icon";
import { normalizeExternalUrl } from "./url";

/** 缓存目录固定在插件自身目录下，避免污染用户的图标文件夹 */
const PLUGIN_ID = "ribbon-folder";
const FAVICON_DIR_NAME = "favicons";

/** 查找缓存时按此顺序尝试；png 优先（抓取后通常会被转成 png） */
const CACHE_EXTENSIONS = ["png", "svg", "ico", "jpg", "webp", "gif", "avif", "bmp"];

const MAX_HTML_BYTES = 512 * 1024;
const MAX_ICON_BYTES = 256 * 1024;
const MAX_DATA_URL_CHARS = 192 * 1024;
const MIN_RASTER_DIMENSION = 16;
const MAX_RASTER_DIMENSION = 128;
const DEFAULT_TIMEOUT_MS = 8000;
/** 剩余预算低于此值时不再发起新请求，避免最后一个请求拖满超时 */
const MIN_REQUEST_BUDGET_MS = 1200;
const MAX_CANDIDATES = 6;

/** 本次会话已抓取到的图标路径，避免重复 stat / 联网 */
const MEMORY_CACHE = new Map<string, string>();
/** 同一网址的并发抓取合并为一个请求（手动获取与保存自动获取可能同时触发） */
const INFLIGHT = new Map<string, Promise<string | null>>();

interface FaviconBytes {
	buffer: ArrayBuffer;
	mime: string;
	ext: string;
}

interface IconCandidate {
	url: string;
	score: number;
}

export interface FetchFaviconOptions {
	/** 忽略已有缓存，强制重新联网抓取（用于用户主动点击「获取图标」） */
	force?: boolean;
	/** 单次抓取的总预算，超时即按失败处理 */
	timeoutMs?: number;
}

function toHttpUrl(raw: string): URL | null {
	const normalized = normalizeExternalUrl(raw);
	if (!normalized) return null;
	try {
		const url = new URL(normalized);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		if (!url.hostname) return null;
		return url;
	} catch {
		return null;
	}
}

function getCacheKey(url: URL): string {
	const copy = new URL(url.toString());
	copy.hash = "";
	return copy.toString();
}

function getCacheBaseName(url: URL): string {
	const host = (url.hostname.toLowerCase().replace(/[^a-z0-9.-]+/g, "_") || "site").slice(0, 48);
	return `${host}-${computeHash(getCacheKey(url))}`;
}

export function getFaviconCacheDir(app: App): string {
	return normalizePath(`${app.vault.configDir}/plugins/${PLUGIN_ID}/${FAVICON_DIR_NAME}`);
}

/** 判断图标字段是否指向自动抓取的缓存文件（用于网址变更后重新抓取） */
export function isFaviconCachePath(app: App, path: string): boolean {
	const trimmed = (path ?? "").trim();
	if (!trimmed) return false;
	const dir = getFaviconCacheDir(app);
	return trimmed === dir || trimmed.startsWith(dir + "/");
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = window.setTimeout(() => reject(new Error("Request timed out")), timeoutMs);
		promise.then(
			(value) => {
				window.clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				window.clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(typeof error === "string" ? error : "Request failed"));
			}
		);
	});
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
	let out = "";
	for (let i = 0; i < length; i++) {
		out += String.fromCharCode(bytes[offset + i] ?? 0);
	}
	return out;
}

function sniffImage(buffer: ArrayBuffer): FaviconBytes | null {
	const bytes = new Uint8Array(buffer);
	if (bytes.length < 4) return null;
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		return { buffer, mime: "image/png", ext: "png" };
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return { buffer, mime: "image/jpeg", ext: "jpg" };
	}
	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
		return { buffer, mime: "image/gif", ext: "gif" };
	}
	if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 4) === "WEBP") {
		return { buffer, mime: "image/webp", ext: "webp" };
	}
	if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
		return { buffer, mime: "image/x-icon", ext: "ico" };
	}
	if (bytes.length >= 12 && asciiAt(bytes, 4, 4) === "ftyp") {
		const brand = asciiAt(bytes, 8, 4);
		if (brand === "avif" || brand === "avis") {
			return { buffer, mime: "image/avif", ext: "avif" };
		}
	}
	if (asciiAt(bytes, 0, 2) === "BM") {
		return { buffer, mime: "image/bmp", ext: "bmp" };
	}
	// SVG 需要按文本判断：先只解码头部，避免大文件整段解码
	let head = "";
	try {
		head = new TextDecoder("utf-8").decode(bytes.slice(0, 4096)).replace(/^\uFEFF/, "").trimStart();
	} catch {
		head = "";
	}
	// 只认根元素为 <svg> 的文档：HTML 错误页里也可能出现 <svg>，不能误判
	const root = head
		.replace(/^<\?xml[\s\S]*?\?>\s*/i, "")
		.replace(/^<!doctype\s+svg\b[^>]*>\s*/i, "")
		.replace(/^(?:<!--[\s\S]*?-->\s*)+/, "");
	if (/^<svg[\s>]/i.test(root)) {
		return { buffer, mime: "image/svg+xml", ext: "svg" };
	}
	return null;
}

function decodeDataImageUrl(href: string): FaviconBytes | null {
	if (href.length > MAX_DATA_URL_CHARS) return null;
	const comma = href.indexOf(",");
	if (comma < 0) return null;
	const meta = href.slice(5, comma);
	const payload = href.slice(comma + 1);
	let buffer: ArrayBuffer;
	try {
		if (/;base64(?:;|$)/i.test(meta)) {
			buffer = base64ToArrayBuffer(payload.replace(/\s+/g, ""));
		} else {
			const encoded = new TextEncoder().encode(decodeURIComponent(payload));
			const out = new Uint8Array(encoded.byteLength);
			out.set(encoded);
			buffer = out.buffer;
		}
	} catch {
		return null;
	}
	if (buffer.byteLength === 0 || buffer.byteLength > MAX_ICON_BYTES) return null;
	return sniffImage(buffer);
}

function parseSizes(value: string | null): number {
	if (!value) return 0;
	let best = 0;
	for (const part of value.trim().split(/\s+/)) {
		const match = /^(\d+)x(\d+)$/i.exec(part);
		if (match) best = Math.max(best, Number(match[1]), Number(match[2]));
	}
	return best;
}

function collectIconCandidates(html: string, pageUrl: URL): IconCandidate[] {
	const candidates: IconCandidate[] = [];
	try {
		const doc = new DOMParser().parseFromString(html, "text/html");
		let base = pageUrl;
		const baseHref = doc.querySelector("base[href]")?.getAttribute("href")?.trim();
		if (baseHref) {
			try {
				base = new URL(baseHref, pageUrl);
			} catch {
				base = pageUrl;
			}
		}
		const links = doc.querySelectorAll("link[rel]");
		for (let i = 0; i < links.length; i++) {
			const link = links[i];
			const rel = (link.getAttribute("rel") ?? "").toLowerCase();
			const href = (link.getAttribute("href") ?? "").trim();
			if (!rel || !href) continue;
			const tokens = rel.split(/\s+/);
			const isApple = rel.includes("apple-touch-icon");
			const isMask = tokens.includes("mask-icon");
			const isIcon = tokens.includes("icon");
			if (!isApple && !isMask && !isIcon) continue;

			let absolute: string;
			if (href.startsWith("data:")) {
				absolute = href;
			} else {
				try {
					const resolved = new URL(href, base);
					if (resolved.protocol !== "http:" && resolved.protocol !== "https:") continue;
					absolute = resolved.toString();
				} catch {
					continue;
				}
			}

			const type = (link.getAttribute("type") ?? "").toLowerCase();
			const isSvg = type.includes("svg") || /\.svg(?:$|[?#])/i.test(href);
			let score = isApple ? 40000 : isMask ? 10000 : 30000;
			score += Math.min(parseSizes(link.getAttribute("sizes")), 256);
			if (isSvg && !isMask) score += 300;
			candidates.push({ url: absolute, score });
		}
	} catch {
		// 解析失败时仅使用 /favicon.ico 兜底
	}
	return candidates;
}

function fallbackFaviconUrl(pageUrl: URL): string {
	try {
		return new URL("/favicon.ico", pageUrl.origin).toString();
	} catch {
		return "";
	}
}

async function fetchHtml(url: URL, deadline: number): Promise<string | null> {
	const remaining = deadline - Date.now();
	if (remaining < MIN_REQUEST_BUDGET_MS) return null;
	try {
		const response = await withTimeout(
			requestUrl({
				url: url.toString(),
				method: "GET",
				throw: false,
				headers: {
					Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
				},
			}),
			remaining
		);
		if (response.status < 200 || response.status >= 300) return null;
		const text = response.text ?? "";
		return text.length > MAX_HTML_BYTES ? text.slice(0, MAX_HTML_BYTES) : text;
	} catch {
		return null;
	}
}

async function downloadIcon(candidateUrl: string, deadline: number): Promise<FaviconBytes | null> {
	if (!candidateUrl) return null;
	if (candidateUrl.startsWith("data:")) return decodeDataImageUrl(candidateUrl);
	const remaining = deadline - Date.now();
	if (remaining < MIN_REQUEST_BUDGET_MS) return null;
	try {
		const response = await withTimeout(
			requestUrl({
				url: candidateUrl,
				method: "GET",
				throw: false,
				headers: { Accept: "image/*,*/*;q=0.8" },
			}),
			remaining
		);
		if (response.status < 200 || response.status >= 300) return null;
		const buffer = response.arrayBuffer;
		if (!buffer || buffer.byteLength === 0 || buffer.byteLength > MAX_ICON_BYTES) return null;
		return sniffImage(buffer);
	} catch {
		return null;
	}
}

async function fetchFaviconBytes(url: URL, timeoutMs: number): Promise<FaviconBytes | null> {
	const deadline = Date.now() + timeoutMs;
	const html = await fetchHtml(url, deadline);
	const candidates = html ? collectIconCandidates(html, url) : [];
	const fallbackUrl = fallbackFaviconUrl(url);

	const seen = new Set<string>();
	const ordered = candidates
		.filter((candidate) => {
			if (!candidate.url || seen.has(candidate.url)) return false;
			seen.add(candidate.url);
			return true;
		})
		.sort((a, b) => b.score - a.score)
		.slice(0, MAX_CANDIDATES);
	// /favicon.ico 兜底不占候选名额，即使页面声明了很多图标也要尝试
	if (fallbackUrl && !seen.has(fallbackUrl)) {
		ordered.push({ url: fallbackUrl, score: -1000 });
	}

	for (const candidate of ordered) {
		if (Date.now() >= deadline) break;
		const downloaded = await downloadIcon(candidate.url, deadline);
		if (downloaded) return downloaded;
	}
	return null;
}

function loadImage(src: string): Promise<HTMLImageElement> {
	return new Promise<HTMLImageElement>((resolve, reject) => {
		const image = new Image();
		image.onload = () => resolve(image);
		image.onerror = () => reject(new Error("Failed to decode image"));
		image.src = src;
	});
}

/**
 * 把位图 / SVG 统一栅格化为方形 PNG：
 * - 解决 ico 在部分移动端无法渲染的问题
 * - 保留原始颜色（不会被 Obsidian 的 currentColor 覆盖）
 * - 控制缓存体积，同时给高分屏留出足够像素
 */
async function rasterizeToPng(buffer: ArrayBuffer, mime: string): Promise<ArrayBuffer | null> {
	let objectUrl: string | null = null;
	try {
		const blob = new Blob([buffer], { type: mime });
		objectUrl = URL.createObjectURL(blob);
		const image = await loadImage(objectUrl);
		const naturalWidth = image.naturalWidth;
		const naturalHeight = image.naturalHeight;
		const maxNatural = Math.max(naturalWidth, naturalHeight);
		// 无内在尺寸的 SVG 给一个中等尺寸，避免退化成 16px
		const side = maxNatural
			? Math.min(MAX_RASTER_DIMENSION, Math.max(MIN_RASTER_DIMENSION, maxNatural))
			: 64;
		const canvas = createEl("canvas");
		canvas.width = side;
		canvas.height = side;
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		if (naturalWidth > 0 && naturalHeight > 0) {
			const scale = Math.min(side / naturalWidth, side / naturalHeight);
			const drawWidth = naturalWidth * scale;
			const drawHeight = naturalHeight * scale;
			ctx.drawImage(image, (side - drawWidth) / 2, (side - drawHeight) / 2, drawWidth, drawHeight);
		} else {
			ctx.drawImage(image, 0, 0, side, side);
		}
		const dataUrl = canvas.toDataURL("image/png");
		const comma = dataUrl.indexOf(",");
		if (comma < 0) return null;
		return base64ToArrayBuffer(dataUrl.slice(comma + 1));
	} catch {
		return null;
	} finally {
		if (objectUrl) URL.revokeObjectURL(objectUrl);
	}
}

export async function findCachedFavicon(app: App, rawUrl: string): Promise<string | null> {
	const url = toHttpUrl(rawUrl);
	if (!url) return null;
	const key = getCacheKey(url);
	const memo = MEMORY_CACHE.get(key);
	if (memo) {
		try {
			if (await app.vault.adapter.exists(memo, true)) return memo;
		} catch {
			// 忽略检查失败，回退到逐扩展名查找
		}
		MEMORY_CACHE.delete(key);
	}
	const dir = getFaviconCacheDir(app);
	const base = getCacheBaseName(url);
	for (const ext of CACHE_EXTENSIONS) {
		const path = `${dir}/${base}.${ext}`;
		try {
			if (await app.vault.adapter.exists(path, true)) {
				MEMORY_CACHE.set(key, path);
				return path;
			}
		} catch {
			// 单个路径检查失败不影响后续尝试
		}
	}
	return null;
}

/**
 * 抓取网页图标并写入缓存，返回可在图标字段中使用的库内路径。
 * 仅支持 http(s) 链接；失败返回 null，由调用方回退到默认图标。
 */
export async function fetchAndCacheFavicon(
	app: App,
	rawUrl: string,
	options: FetchFaviconOptions = {}
): Promise<string | null> {
	const url = toHttpUrl(rawUrl);
	if (!url) return null;
	const key = getCacheKey(url);

	const running = INFLIGHT.get(key);
	if (running) return running;

	const task = (async (): Promise<string | null> => {
		if (!options.force) {
			const cached = await findCachedFavicon(app, rawUrl);
			if (cached) return cached;
		}

		const fetched = await fetchFaviconBytes(url, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		if (!fetched) return null;

		let stored = fetched;
		const png = await rasterizeToPng(fetched.buffer, fetched.mime);
		if (png) {
			stored = { buffer: png, mime: "image/png", ext: "png" };
		} else if (fetched.mime === "image/svg+xml") {
			// 远程 SVG 若无法栅格化就直接放弃：绝不把远端 SVG 文本交给 addIcon
			return null;
		}

		const dir = getFaviconCacheDir(app);
		const base = getCacheBaseName(url);
		const target = `${dir}/${base}.${stored.ext}`;
		try {
			if (!(await app.vault.adapter.exists(dir, true))) {
				await app.vault.adapter.mkdir(dir);
			}
			await app.vault.adapter.writeBinary(target, stored.buffer);
		} catch {
			return null;
		}

		MEMORY_CACHE.set(key, target);
		return target;
	})();

	INFLIGHT.set(key, task);
	try {
		return await task;
	} finally {
		INFLIGHT.delete(key);
	}
}
