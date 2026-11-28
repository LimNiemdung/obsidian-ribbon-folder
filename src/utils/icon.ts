import { App, addIcon, arrayBufferToBase64 } from "obsidian";

const CUSTOM_ICON_PREFIX = "ribbon-folder-icon-";
const ICON_ASPECT_RATIOS = new Map<string, number>();

/** Obsidian 的 addIcon 只接受 SVG 字符串；位图用内嵌 <image> 承载 */
const RASTER_MIME_BY_EXT: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	ico: "image/x-icon",
	avif: "image/avif",
	bmp: "image/bmp",
};

const MAX_RASTER_ICON_BYTES = 512 * 1024;
const MAX_ICON_DATA_URL_CHARS = 512 * 1024;

/** 宽高比达到此阈值时按长条形显示（菜单与设置列表共用） */
export const WIDE_ICON_MIN_RATIO = 1.25;

export function getIconAspect(iconId: string): number | undefined {
	return ICON_ASPECT_RATIOS.get(iconId);
}

/** 按 SVG 宽高比加宽图标；非长条形则不改 */
export function applyWideIconSize(
	parentEl: HTMLElement,
	iconId: string,
	heightCss = "1rem"
): void {
	const ratio = getIconAspect(iconId) ?? 1;
	if (ratio < WIDE_ICON_MIN_RATIO) return;
	const svg = parentEl.querySelector<SVGElement>("svg.svg-icon");
	if (!svg) return;
	svg.style.width = `calc(${heightCss} * ${ratio})`;
	svg.style.height = heightCss;
}

export function normalizePath(p: string): string {
	return p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
}

function normalizeSafeVaultFolderPath(folderPath: string): string | null {
	const rawPath = folderPath.trim();
	if (
		!rawPath ||
		rawPath.startsWith("/") ||
		rawPath.startsWith("\\") ||
		/^[a-zA-Z]:/.test(rawPath) ||
		rawPath.includes("\0")
	) {
		return null;
	}

	const segments = rawPath.replace(/\\/g, "/").split("/");
	if (segments.includes("..")) return null;

	const normalized = segments.filter((segment) => segment && segment !== ".").join("/");
	return normalized || null;
}

export function computeHash(s: string): string {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h += (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24);
	}
	return (h >>> 0).toString(16);
}

function getRasterMime(path: string): string | null {
	const ext = path.split("?")[0].split(".").pop()?.toLowerCase() ?? "";
	return RASTER_MIME_BY_EXT[ext] ?? null;
}

function escapeSvgAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** 以 100x100 视窗居中承载位图，保持原比例 */
function rasterSvgContent(dataUrl: string): string {
	return `<image x="0" y="0" width="100" height="100" preserveAspectRatio="xMidYMid meet" href="${escapeSvgAttribute(
		dataUrl
	)}"/>`;
}

function registerRasterSvg(iconKey: string, dataUrl: string): string | null {
	const iconId = CUSTOM_ICON_PREFIX + computeHash(iconKey);
	try {
		addIcon(iconId, rasterSvgContent(dataUrl));
		ICON_ASPECT_RATIOS.set(iconId, 1);
		return iconId;
	} catch {
		return null;
	}
}

async function registerRasterFile(
	app: App,
	path: string,
	mime: string,
	fallback: string
): Promise<string> {
	try {
		const buffer = await app.vault.adapter.readBinary(path);
		if (!buffer || buffer.byteLength === 0 || buffer.byteLength > MAX_RASTER_ICON_BYTES) {
			return fallback;
		}
		const dataUrl = `data:${mime};base64,${arrayBufferToBase64(buffer)}`;
		return registerRasterSvg(path, dataUrl) ?? fallback;
	} catch {
		return fallback;
	}
}

/** 图标字段 → 库内路径：相对路径按图标文件夹解析 */
export function resolveIconFilePath(trimmed: string, iconFolder: string): string {
	const base = (iconFolder ?? "").trim();
	let path =
		base && !trimmed.includes("/") ? normalizePath(base + "/" + trimmed) : normalizePath(trimmed);
	if (base && path.includes(base + "/" + base)) {
		path = path.split(base + "/" + base).join(base);
	}
	return path;
}

/**
 * 列出文件夹下所有 .svg 路径（使用 adapter.list 以包含隐藏目录如 .obsidian/icons）
 */
export async function getSvgPathsInFolder(app: App, folderPath: string): Promise<string[]> {
	const base = normalizeSafeVaultFolderPath(folderPath);
	if (!base) return [];

	const out: string[] = [];

	async function walk(dir: string): Promise<void> {
		try {
			const listed = await app.vault.adapter.list(dir);
			for (const f of listed.files) {
				const p = f.includes("/") ? normalizePath(f) : dir ? dir + "/" + f : f;
				if (p.toLowerCase().endsWith(".svg")) out.push(p);
			}
			for (const sub of listed.folders) {
				const subDir = sub.includes("/") ? normalizePath(sub) : dir ? dir + "/" + sub : sub;
				await walk(subDir);
			}
		} catch {
			// ignore missing or inaccessible dir
		}
	}

	await walk(base);
	return out.sort();
}

/**
 * 将 SVG 文件内容规范为 Obsidian addIcon 所需格式（提取内层、viewBox、currentColor）
 */
export function normalizeSvgForObsidian(svgFileContent: string): string {
	const svgTagMatch = svgFileContent.match(/<svg([^>]*)>([\s\S]*?)<\/svg>/i);
	const inner = svgTagMatch ? svgTagMatch[2].trim() : svgFileContent.trim();
	const attrs = svgTagMatch ? svgTagMatch[1] : "";
	const root = new DOMParser().parseFromString(svgFileContent, "image/svg+xml").documentElement;
	const paint = ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "fill-rule"]
		.map((name) => {
			const value = root.getAttribute(name) ?? (name === "fill" ? "currentColor" : null);
			return value === null ? "" : ` ${name}="${escapeSvgAttribute(value)}"`;
		}).join("");
	const viewBoxMatch = attrs.match(/viewBox\s*=\s*["']?\s*([\d.\s-]+)["']?/i);
	let viewBox: number[];
	if (viewBoxMatch) {
		viewBox = viewBoxMatch[1].trim().split(/\s+/).map(Number);
	} else {
		const widthMatch = attrs.match(/\bwidth\s*=\s*["']?\s*([\d.]+)["']?/i);
		const heightMatch = attrs.match(/\bheight\s*=\s*["']?\s*([\d.]+)["']?/i);
		const w = widthMatch ? Number(widthMatch[1]) : 24;
		const h = heightMatch ? Number(heightMatch[1]) : 24;
		viewBox = [0, 0, w, h];
	}
	const minX = Number.isFinite(viewBox[0]) ? viewBox[0] : 0;
	const minY = Number.isFinite(viewBox[1]) ? viewBox[1] : 0;
	const vbW = Number.isFinite(viewBox[2]) && viewBox[2] > 0 ? viewBox[2] : 100;
	const vbH = Number.isFinite(viewBox[3]) && viewBox[3] > 0 ? viewBox[3] : 100;
	// 固定视窗高度为 100，宽度按比例变化（等比缩放到高度=100）
	const scale = 100 / vbH;
	const scaledW = vbW * scale;
	const scaledH = 100;
	const offsetX = (100 - scaledW) / 2;
	const offsetY = (100 - scaledH) / 2; // 此处恒为 0，但保留写法以便未来扩展
	const needsTransform =
		Math.abs(scale - 1) > 0.001 || Math.abs(offsetX) > 0.001 || Math.abs(offsetY) > 0.001 || minX !== 0 || minY !== 0;
	return needsTransform
		? `<g${paint} transform="translate(${offsetX}, ${offsetY}) scale(${scale}) translate(${-minX}, ${-minY})">${inner}</g>`
		: `<g${paint}>${inner}</g>`;
}

function computeSvgAspect(svgFileContent: string): number {
	const svgTagMatch = svgFileContent.match(/<svg([^>]*)>([\s\S]*?)<\/svg>/i);
	const attrs = svgTagMatch ? svgTagMatch[1] : "";
	const viewBoxMatch = attrs.match(/viewBox\s*=\s*["']?\s*([\d.\s-]+)["']?/i);
	let w: number, h: number;
	if (viewBoxMatch) {
		const vb = viewBoxMatch[1].trim().split(/\s+/).map(Number);
		w = Number.isFinite(vb[2]) && vb[2] > 0 ? vb[2] : 100;
		h = Number.isFinite(vb[3]) && vb[3] > 0 ? vb[3] : 100;
	} else {
		const widthMatch = attrs.match(/\bwidth\s*=\s*["']?\s*([\d.]+)["']?/i);
		const heightMatch = attrs.match(/\bheight\s*=\s*["']?\s*([\d.]+)["']?/i);
		w = widthMatch ? Number(widthMatch[1]) : 24;
		h = heightMatch ? Number(heightMatch[1]) : 24;
	}
	const ratio = h > 0 ? w / h : 1;
	// Clamp to a reasonable range to avoid layout explosion
	return Math.min(6, Math.max(0.25, ratio));
}

/**
 * 解析图标：Lucide 名直接返回；.svg 读取文件后注册；位图（含抓取的 favicon）用
 * <image> 包装成 SVG 注册；也支持直接填写 data:image/*。
 *
 * @param fallback 图标无法解析时使用的 Lucide 名（网页条目应传 globe）
 */
export async function resolveIconId(
	app: App,
	iconFolder: string,
	raw: string,
	fallback = "folder"
): Promise<string> {
	const trimmed = (raw ?? "").trim();
	if (!trimmed) {
		ICON_ASPECT_RATIOS.set(fallback, 1);
		return fallback;
	}
	if (trimmed.startsWith("data:image/")) {
		if (trimmed.length > MAX_ICON_DATA_URL_CHARS) return fallback;
		return registerRasterSvg(trimmed, trimmed) ?? fallback;
	}

	const path = resolveIconFilePath(trimmed, iconFolder);

	if (!trimmed.toLowerCase().endsWith(".svg")) {
		const mime = getRasterMime(path);
		if (mime) return registerRasterFile(app, path, mime, fallback);
		ICON_ASPECT_RATIOS.set(trimmed, 1);
		return trimmed;
	}

	let content: string;
	let resolvedPath = path;
	try {
		content = await app.vault.adapter.read(resolvedPath);
	} catch {
		const altPath = resolvedPath.startsWith(".") ? resolvedPath.slice(1) : resolvedPath;
		try {
			content = await app.vault.adapter.read(altPath);
			resolvedPath = altPath;
		} catch {
			return fallback;
		}
	}

	const inner = normalizeSvgForObsidian(content);
	const iconId = CUSTOM_ICON_PREFIX + computeHash(resolvedPath);
	try {
		addIcon(iconId, inner);
		ICON_ASPECT_RATIOS.set(iconId, computeSvgAspect(content));
		return iconId;
	} catch {
		return fallback;
	}
}
