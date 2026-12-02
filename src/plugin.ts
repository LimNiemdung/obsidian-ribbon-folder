import {
	App,
	debounce,
	Menu,
	MenuItem,
	Notice,
	Platform,
	Plugin,
	TFile,
	type EventRef,
	type Debouncer,
	type HoverParent,
	type HoverPopover,
} from "obsidian";
import type {
	AppCommands,
	CommandListItem,
	RibbonFolder,
	RibbonFolderEntry,
	RibbonFolderSettings,
	RibbonPin,
	MenuDisplayMode,
	EntryOpenLocation,
} from "./types";
import {
	DEFAULT_SETTINGS,
	isEntryHidden,
	isRibbonNoteEntry,
	isRibbonSeparatorEntry,
	isRibbonWebEntry,
} from "./types";
import { isUrlSafeToOpen, normalizeExternalUrl } from "./utils/url";
import { getEntryDefaultIcon, getEntryIconRaw, getEntryLabel, getPathExtension, type RibbonActionEntry } from "./utils/entry";
import { listCommandsWithIcons } from "./utils/commands";
import { getCssVarPx } from "./utils";
import { resolveIconId, applyWideIconSize } from "./utils/icon";
import {
	migrateFileOpenLocation,
	migrateOpenLocation,
	openFileAtLocation,
	openWebAtLocation,
	resolveFileOpenLocation,
	resolveWebOpenLocation,
} from "./utils/openLocation";
import { RibbonFolderSettingTab } from "./SettingTab";
import { t, updateLanguage } from "./i18n";

export type {
	CommandListItem,
	RibbonFolder,
	RibbonFolderCommandEntry,
	RibbonFolderNoteEntry,
	RibbonFolderWebEntry,
	RibbonFolderSeparatorEntry,
	RibbonFolderSubmenuEntry,
	RibbonFolderEntry,
	RibbonPin,
	RibbonPinEntry,
	RibbonFolderSettings,
	OpenLocation,
	FileOpenLocation,
	EntryOpenLocation,
	NoteOpenLocation,
} from "./types";

// Obsidian exposes its submenu builder and menu elements at runtime.
type SubmenuItem = MenuItem & {
	disabled: boolean;
	submenu: Menu | null;
	setSubmenu(): Menu;
};
type MenuWithDom = Menu & {
	dom: HTMLElement;
	currentSubmenu?: Menu | null;
	openSubmenuSoon: Debouncer<[SubmenuItem], void>;
	openSubmenu(item: SubmenuItem): void;
	closeSubmenu(): void;
};
type MenuTreeContext = {
	displayMode: MenuDisplayMode;
	iconFolder: string;
	elements: Set<HTMLElement>;
};

const HOVER_LINK_SOURCE_ID = "ribbon-folder";

/** 分组 Ribbon 按钮：菜单打开期间据此保持悬停态（配合核心的 has-active-menu） */
const GROUP_TRIGGER_CLASS = "ribbon-folder-group-trigger";

type InternalPluginChange = {
	instance?: { id?: string };
};

type AppWithInternalPluginEvents = App & {
	internalPlugins?: {
		on(name: "change", callback: (plugin?: InternalPluginChange) => void): EventRef;
	};
};

type LegacyStoredSettings = {
	defaultOpenLocation?: string;
	noteOpenLocation?: string;
};

type StoredSettings = Omit<Partial<RibbonFolderSettings>, keyof LegacyStoredSettings> & LegacyStoredSettings;

export default class RibbonFolderPlugin extends Plugin implements HoverParent {
	hoverPopover: HoverPopover | null = null;
	settings: RibbonFolderSettings;
	private ribbonEls: Map<string, HTMLElement> = new Map();
	private skipNextOpenFolderId: string | null = null;

	async onload() {
		await this.loadSettings();
		await this.rebuildRibbons();
		const settingTab = new RibbonFolderSettingTab(this.app, this);
		this.addSettingTab(settingTab);
		const internalPlugins = (this.app as AppWithInternalPluginEvents).internalPlugins;
		if (internalPlugins) {
			this.registerEvent(
				internalPlugins.on("change", (plugin) => {
					if (!plugin?.instance?.id || plugin.instance.id === "webviewer") {
						settingTab.update();
					}
				})
			);
		}

		this.registerHoverLinkSource(HOVER_LINK_SOURCE_ID, {
			display: this.manifest.name,
			defaultMod: false,
		});

		this.addCommand({
			id: "open-group-menu",
			name: t("plugin.openGroupMenu"),
			callback: () => this.openGroupPicker(),
		});

		// 初始化语言（按当前 Obsidian 语言环境）
		updateLanguage();
	}

	onunload() {
		this.removeAllRibbons();
	}

	async loadSettings() {
		const data = ((await this.loadData()) ?? {}) as StoredSettings;
		const {
			defaultOpenLocation: legacyDefaultOpenLocation,
			noteOpenLocation: legacyNoteOpenLocation,
			...currentSettings
		} = data;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, currentSettings);
		const legacyFileOpenLocation = legacyDefaultOpenLocation ?? legacyNoteOpenLocation;
		if (!currentSettings.defaultFileOpenLocation) {
			this.settings.defaultFileOpenLocation = migrateFileOpenLocation(legacyFileOpenLocation);
		}
		if (!currentSettings.defaultWebOpenLocation) {
			this.settings.defaultWebOpenLocation = migrateOpenLocation(legacyDefaultOpenLocation);
		}
		if (!this.settings.pins) {
			this.settings.pins = [];
		}
		const usedIds = new Set<string>();
		this.settings.folders.forEach((folder, i) => {
			if (!folder.id || usedIds.has(folder.id)) {
				folder.id = "folder-" + Date.now() + "-" + i;
			}
			usedIds.add(folder.id);
		});
		this.settings.pins.forEach((pin, i) => {
			if (!pin.id || usedIds.has(pin.id)) {
				pin.id = "pin-" + Date.now() + "-" + i;
			}
			usedIds.add(pin.id);
		});
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	async rebuildRibbons() {
		this.removeAllRibbons();
		const iconFolder = this.settings.iconFolder ?? "";
		for (const folder of this.settings.folders) {
			await this.addRibbonForFolder(folder, iconFolder);
		}
		for (const pin of this.settings.pins ?? []) {
			await this.addRibbonForPin(pin, iconFolder);
		}
	}

	private removeAllRibbons() {
		this.ribbonEls.forEach((el) => el.remove());
		this.ribbonEls.clear();
	}

	async addRibbonForFolder(folder: RibbonFolder, iconFolder?: string) {
		const base = iconFolder ?? this.settings.iconFolder ?? "";
		const iconId = await resolveIconId(this.app, base, folder.icon || "folder");
		const name = folder.name || "Ribbon Folder";
		const triggerMode = folder.triggerMode ?? "click";
		/** 仅桌面端支持悬停打开；手机/平板无可靠悬停，按点击处理 */
		const useHoverOpen = triggerMode === "hover" && Platform.isDesktop;
		let el: HTMLElement;
		if (useHoverOpen) {
			el = this.addRibbonIcon(iconId, name, () => {});
			el.addEventListener("mouseenter", (e: MouseEvent) => {
				void this.showFolderMenu(folder, e, true);
			});
		} else {
			el = this.addRibbonIcon(iconId, name, (evt: MouseEvent) => void this.showFolderMenu(folder, evt));
		}
		el.addClass(GROUP_TRIGGER_CLASS);
		this.ribbonEls.set(folder.id, el);
	}

	removeRibbonForFolder(folderId: string) {
		this.removeRibbonEl(folderId);
	}

	removeRibbonForPin(pinId: string) {
		this.removeRibbonEl(pinId);
	}

	private removeRibbonEl(id: string) {
		const el = this.ribbonEls.get(id);
		if (el) {
			el.remove();
			this.ribbonEls.delete(id);
		}
	}

	async addRibbonForPin(pin: RibbonPin, iconFolder?: string) {
		const base = iconFolder ?? this.settings.iconFolder ?? "";
		const { title, onClick } = this.resolveEntryAction(pin.entry);
		const rawIcon = getEntryIconRaw(pin.entry, this.app);
		const iconId = await resolveIconId(this.app, base, rawIcon, getEntryDefaultIcon(pin.entry, this.app));
		const el = this.addRibbonIcon(iconId, title, onClick);
		if (isRibbonNoteEntry(pin.entry) && Platform.isDesktop && getPathExtension(pin.entry.path) === "md") {
			const notePath = pin.entry.path;
			el.addEventListener("mouseenter", (e: MouseEvent) => {
				this.triggerNotePagePreview(el, notePath, e);
			});
		}
		this.ribbonEls.set(pin.id, el);
	}

	updatePinRibbonDisplay(pin: RibbonPin): void {
		const el = this.ribbonEls.get(pin.id);
		if (!el) return;
		const title = getEntryLabel(pin.entry, this.app);
		el.setAttribute("aria-label", title);
		el.setAttribute("title", title);
	}

	/** Ribbon 只在主窗口；菜单与坐标一律相对主窗口，避免弹出到聚焦的 pop-out */
	private getMainDoc(): Document {
		return this.app.workspace.rootSplit.doc;
	}

	private getMainWin(): Window {
		return this.app.workspace.rootSplit.win;
	}

	/** 命令面板：打开分组菜单（移动端侧栏 Ribbon 不便时可用；仅一个分组时直接打开） */
	private openGroupPicker(): void {
		const folders = this.settings.folders;
		if (folders.length === 0) {
			new Notice(t("plugin.noGroupsYet"));
			return;
		}
		if (folders.length === 1) {
			void this.showFolderMenu(folders[0], this.syntheticMenuAnchorEvent());
			return;
		}
		const menu = new Menu();
		menu.setUseNativeMenu(false);
		for (const f of folders) {
			menu.addItem((item: MenuItem) => {
				item.setTitle(f.name?.trim() || t("folder.unnamed"));
				item.onClick(() => queueMicrotask(() => this.showFolderMenu(f, this.syntheticMenuAnchorEvent())));
			});
		}
		const win = this.getMainWin();
		menu.showAtPosition(
			{
				x: Math.floor(win.innerWidth / 2),
				y: Math.min(160, Math.floor(win.innerHeight * 0.12)),
			},
			this.getMainDoc()
		);
	}

	/** 无真实点击事件时用于菜单定位（命令面板 / 居中弹出） */
	private syntheticMenuAnchorEvent(): MouseEvent {
		const win = this.getMainWin();
		const x = Math.floor(win.innerWidth / 2);
		const y = Math.min(160, Math.floor(win.innerHeight * 0.12));
		return { clientX: x, clientY: y } as MouseEvent;
	}

	/** 按设置将库内文件在指定 leaf 中打开 */
	openNoteFile(file: TFile, entryLocation?: EntryOpenLocation): void {
		const location = resolveFileOpenLocation(entryLocation, this.settings);
		void openFileAtLocation(this.app, file, location);
	}

	/**
	 * 触发笔记的页面预览。仅使用 `workspace.trigger("hover-link", …)`（与 `registerHoverLinkSource` 配套）。
	 * 不调用 core `page-preview.instance.onLinkHover`：在 Ribbon 菜单里以 `Plugin` 为 HoverParent 时，
	 * 核心内部会异步拒绝（`undefined.app`），且预览实际已由 `hover-link` 正常显示。
	 */
	private triggerNotePagePreview(targetEl: HTMLElement, path: string, event: MouseEvent): void {
		const sourcePath = this.app.workspace.getActiveFile()?.path ?? "";
		this.app.workspace.trigger("hover-link", {
			event,
			source: HOVER_LINK_SOURCE_ID,
			hoverParent: this,
			targetEl,
			linktext: path,
			sourcePath,
		});
	}

	/**
	 * 在 MenuItem 创建后把悬停绑到其 `dom` 上（与 Quick Explorer 一致）。
	 * 勿依赖 `menu.containerEl`：部分版本在 showAtPosition 后仍为空。
	 */
	private bindNoteItemHover(item: MenuItem, path: string, retriesLeft = 25): void {
		const el = (item as unknown as { dom?: HTMLElement }).dom;
		if (el?.instanceOf(HTMLElement)) {
			el.addEventListener("mouseenter", (e: MouseEvent) => {
				this.triggerNotePagePreview(el, path, e);
			});
			return;
		}
		if (retriesLeft <= 0) return;
		window.setTimeout(() => this.bindNoteItemHover(item, path, retriesLeft - 1), 16);
	}

	/** 仅更新已有按钮的 tooltip/标题，不删除不重建，避免与 rebuildRibbons 竞态导致重复按钮 */
	updateRibbonDisplay(folder: RibbonFolder): void {
		const el = this.ribbonEls.get(folder.id);
		if (!el) return;
		const name = folder.name || "Ribbon Folder";
		el.setAttribute("aria-label", name);
		el.setAttribute("title", name);
	}

	private resolveEntryAction(entry: RibbonActionEntry): { title: string; onClick: () => void } {
		const appCommands = (this.app as App & { commands: AppCommands }).commands;
		const title = getEntryLabel(entry, this.app);
		let onClick: () => void;
		if (isRibbonNoteEntry(entry)) {
			onClick = () => {
				const f = this.app.vault.getAbstractFileByPath(entry.path);
				if (f instanceof TFile) {
					this.openNoteFile(f, entry.openLocation);
				}
			};
		} else if (isRibbonWebEntry(entry)) {
			onClick = () => {
				const normalized = normalizeExternalUrl(entry.url);
				if (!normalized || !isUrlSafeToOpen(normalized)) {
					new Notice(t("web.openBlocked"));
					return;
				}
				const location = resolveWebOpenLocation(entry.openLocation, this.settings);
				void openWebAtLocation(this.app, normalized, location);
			};
		} else {
			onClick = () => {
				void appCommands.executeCommandById(entry.id);
			};
		}
		return { title, onClick };
	}

	private fixSubmenuSwitching(menu: MenuWithDom): void {
		const openSubmenu: (item: SubmenuItem) => void = menu.openSubmenu.bind(menu);
		menu.openSubmenu = function (this: MenuWithDom, item) {
			// Core can reject a nested switch by looking up the child item in its parent menu.
			// Close the old branch first, then keep core's opening, positioning and hover delay.
			if (!item.disabled && this.currentSubmenu && this.currentSubmenu !== item.submenu) {
				this.closeSubmenu();
			}
			openSubmenu(item);
		};
		// Core binds the delayed callback in its constructor, before the override above.
		menu.openSubmenuSoon.cancel();
		menu.openSubmenuSoon = debounce(menu.openSubmenu.bind(menu), 250, true);
	}

	private populateMenu(menu: Menu, entries: RibbonFolderEntry[], ctx: MenuTreeContext): void {
		const el = (menu as MenuWithDom).dom;
		if (Platform.isDesktop) this.fixSubmenuSwitching(menu as MenuWithDom);
		el.dataset.ribbonFolderDisplay = ctx.displayMode;
		ctx.elements.add(el);
		menu.setUseNativeMenu(false);

		const visible = entries.filter((entry) => !isEntryHidden(entry));
		if (!visible.length) {
			menu.addItem((item) => item.setTitle(t("folder.noItems")).setDisabled(true));
		}
		for (const entry of visible) {
			if (isRibbonSeparatorEntry(entry)) {
				menu.addSeparator();
				continue;
			}
			menu.addItem((item) => {
				if (entry.kind === "submenu") {
					this.styleMenuItem(item, entry.name || t("folder.unnamed"), entry.icon, "folder", ctx);
					this.populateMenu((item as SubmenuItem).setSubmenu(), entry.commands, ctx);
					return;
				}
				const { title, onClick } = this.resolveEntryAction(entry);
				const fallback = getEntryDefaultIcon(entry, this.app);
				this.styleMenuItem(item, title, entry.icon, fallback, ctx);
				item.onClick(onClick);
				if (isRibbonNoteEntry(entry) && Platform.isDesktop && getPathExtension(entry.path) === "md") {
					this.bindNoteItemHover(item, entry.path);
				}
			});
		}
	}

	private styleMenuItem(
		item: MenuItem, title: string, icon: string | undefined, fallback: string, ctx: MenuTreeContext
	): void {
		if (ctx.displayMode === "icon-only") {
			const fragment = createFragment();
			fragment.createSpan({ cls: "ribbon-folder-visually-hidden", text: title });
			item.setTitle(fragment);
		} else {
			item.setTitle(title);
		}
		if (ctx.displayMode === "label-only") return;
		item.setIcon(fallback);
		if (icon?.trim() && icon.trim() !== fallback) {
			void resolveIconId(this.app, ctx.iconFolder, icon, fallback).then((id) => {
				item.setIcon(id);
				const { iconEl } = item as MenuItem & { iconEl?: HTMLElement };
				if (iconEl) applyWideIconSize(iconEl, id, "var(--icon-size)");
			});
		}
	}

	private showFolderMenu(folder: RibbonFolder, evt: MouseEvent, openByHover = false): void {
		if (!openByHover && this.skipNextOpenFolderId === folder.id) {
			this.skipNextOpenFolderId = null;
			return;
		}
		const folderRibbonEl = this.ribbonEls.get(folder.id);
		const menu = new Menu();
		// 由 Ribbon 按钮触发时交给核心标记 has-active-menu：菜单打开期间按钮保持高亮，
		// 且按钮被移除（重建 / 卸载）时核心会自动关闭菜单。命令面板触发没有按钮，跳过。
		const openedFromRibbon =
			!!folderRibbonEl &&
			(openByHover || (evt.target instanceof Node && folderRibbonEl.contains(evt.target)));
		if (openedFromRibbon) menu.setParentElement(folderRibbonEl);

		const elements = new Set<HTMLElement>();
		this.populateMenu(menu, folder.commands, {
			displayMode: folder.menuDisplay ?? "both",
			iconFolder: this.settings.iconFolder ?? "",
			elements,
		});
		const mainDoc = this.getMainDoc();
		const mainWin = this.getMainWin();
		const leftOffset = getCssVarPx("--size-4-2");
		/** 不可见（未挂载 / display:none）的元素矩形全为 0，不能用于定位 */
		const visibleRect = (el: Element | null | undefined): DOMRect | null => {
			const r = el?.getBoundingClientRect();
			return r && r.width > 0 && r.height > 0 ? r : null;
		};
		const br = visibleRect(folderRibbonEl);
		// 从自身按钮反查 Ribbon 容器：1.14 起容器修饰类由 mod-left 改为 mod-primary，不能依赖修饰类
		const ribbonRect = visibleRect(folderRibbonEl?.closest(".workspace-ribbon"));
		// 锚点固定取 Ribbon（或按钮）右缘，不随鼠标落点变化；仅在按钮不可见时退回事件坐标
		const anchorRight = ribbonRect?.right ?? br?.right;
		const x = anchorRight !== undefined ? anchorRight - leftOffset : evt.clientX;
		const y = br ? br.top : evt.clientY;
		menu.showAtPosition({ x, y }, mainDoc);

		if (!folderRibbonEl) return;
		const onRibbonPress = (event: PointerEvent) => {
			if (!folderRibbonEl.contains(event.targetNode)) return;
			if (!openByHover) this.skipNextOpenFolderId = folder.id;
			menu.close();
		};
		let closeTimer: number | undefined;
		const onMouseMove = (event: MouseEvent) => {
			const target = event.targetNode;
			const panel = target?.instanceOf(Element) ? target.closest<HTMLElement>(".menu") : null;
			if (folderRibbonEl.contains(target) || (panel && elements.has(panel))) {
				mainWin.clearTimeout(closeTimer);
				closeTimer = undefined;
			} else if (closeTimer === undefined) {
				closeTimer = mainWin.setTimeout(() => menu.close(), 120);
			}
		};
		mainDoc.addEventListener("pointerdown", onRibbonPress, true);
		if (openByHover) mainDoc.addEventListener("mousemove", onMouseMove);
		menu.onHide(() => {
			mainDoc.removeEventListener("pointerdown", onRibbonPress, true);
			mainDoc.removeEventListener("mousemove", onMouseMove);
			mainWin.clearTimeout(closeTimer);
		});
	}

	getAllCommands(): CommandListItem[] {
		return listCommandsWithIcons(this.app);
	}
}
