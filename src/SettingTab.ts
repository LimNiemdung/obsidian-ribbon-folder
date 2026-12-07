import {
	App,
	ExtraButtonComponent,
	Menu,
	Plugin,
	PluginSettingTab,
	Setting,
	setIcon,
	type SettingDefinition,
	type SettingDefinitionItem,
	type SettingDefinitionList,
	type SettingDefinitionPage,
} from "obsidian";
import type {
	IRibbonFolderPlugin,
	RibbonFolder,
	MenuDisplayMode,
	MenuTriggerMode,
	RibbonFolderEntry,
	RibbonFolderSubmenuEntry,
	RibbonFolderCommandEntry,
	RibbonFolderNoteEntry,
	RibbonFolderWebEntry,
	RibbonPin,
	FileOpenLocation,
	OpenLocation,
} from "./types";
import {
	isRibbonCommandEntry,
	isRibbonNoteEntry,
	isRibbonSeparatorEntry,
	isRibbonWebEntry,
} from "./types";
import { getEntryDefaultIcon, getEntryIconRaw, getEntryLabel, getPathExtension } from "./utils/entry";
import { CommandPickerModal } from "./CommandPickerModal";
import { openDeleteConfirm } from "./ConfirmModal";
import { EditCommandModal } from "./EditCommandModal";
import { EditNoteModal } from "./EditNoteModal";
import { EditWebModal } from "./EditWebModal";
import { NotePickerModal } from "./NotePickerModal";
import { resolveIconId, applyWideIconSize } from "./utils/icon";
import { addSelectSvgExtraButton } from "./utils/selectSvgButton";
import {
	FILE_OPEN_LOCATION_KEYS,
	isWebViewerAvailable,
	OPEN_LOCATION_KEYS,
	openLocationLabel,
} from "./utils/openLocation";
import { t } from "./i18n";
import { normalizeExternalUrl } from "./utils/url";

type MenuContainer = RibbonFolder | RibbonFolderSubmenuEntry;
type MoveTargets = ReadonlyMap<MenuContainer, string>;

const REBUILD_DEBOUNCE_MS = 300;

const MENU_DISPLAY_OPTIONS: Record<MenuDisplayMode, string> = {
	"icon-only": t("folder.menuDisplayOptions.icon-only"),
	"label-only": t("folder.menuDisplayOptions.label-only"),
	both: t("folder.menuDisplayOptions.both"),
};
const TRIGGER_MODE_OPTIONS: Record<MenuTriggerMode, string> = {
	click: t("folder.triggerModeOptions.click"),
	hover: t("folder.triggerModeOptions.hover"),
};
const OPEN_LOCATION_OPTIONS: Record<OpenLocation, string> = Object.fromEntries(
	OPEN_LOCATION_KEYS.map((key) => [key, openLocationLabel(key)])
) as Record<OpenLocation, string>;
const FILE_OPEN_LOCATION_OPTIONS: Record<FileOpenLocation, string> = Object.fromEntries(
	FILE_OPEN_LOCATION_KEYS.map((key) => [key, openLocationLabel(key)])
) as Record<FileOpenLocation, string>;

function showMenuAtEl(menu: Menu, el: HTMLElement): void {
	const rect = el.getBoundingClientRect();
	menu.showAtPosition({ x: rect.left, y: rect.bottom }, el.ownerDocument);
}

export class RibbonFolderSettingTab extends PluginSettingTab {
	plugin: IRibbonFolderPlugin;
	private rebuildRibbonsTimer: number | null = null;
	private refreshFolderTimers = new Map<string, number>();

	constructor(app: App, plugin: Plugin) {
		super(app, plugin);
		this.plugin = plugin as unknown as IRibbonFolderPlugin;
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		(this.plugin.settings as unknown as Record<string, unknown>)[key] = value;
		await this.plugin.saveSettings();
		if (key === "iconFolder") this.scheduleRebuildRibbons();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const definitions: SettingDefinitionItem[] = [
			{
				name: t("settings.iconFolder.name"),
				desc: t("settings.iconFolder.description"),
				control: {
					type: "text",
					key: "iconFolder",
					placeholder: t("settings.iconFolder.placeholder"),
				},
			},
			{
				name: t("settings.fetchWebFavicons.name"),
				desc: t("settings.fetchWebFavicons.description"),
				control: {
					type: "toggle",
					key: "fetchWebFavicons",
					defaultValue: true,
				},
			},
			{
				name: t("settings.defaultFileOpenLocation.name"),
				desc: t("settings.defaultFileOpenLocation.description"),
				control: {
					type: "dropdown",
					key: "defaultFileOpenLocation",
					defaultValue: "tab",
					options: FILE_OPEN_LOCATION_OPTIONS,
				},
			},
		];
		definitions.push({
			name: t("settings.defaultWebOpenLocation.name"),
			desc: t("settings.defaultWebOpenLocation.description"),
			visible: () => isWebViewerAvailable(this.app),
			control: {
				type: "dropdown",
				key: "defaultWebOpenLocation",
				defaultValue: "tab",
				options: OPEN_LOCATION_OPTIONS,
			},
		});
		definitions.push(this.pinsPage(), this.groupsPage());
		return definitions;
	}

	private get pins(): RibbonPin[] {
		if (!this.plugin.settings.pins) {
			this.plugin.settings.pins = [];
		}
		return this.plugin.settings.pins;
	}

	private scheduleRebuildRibbons(): void {
		if (this.rebuildRibbonsTimer != null) window.clearTimeout(this.rebuildRibbonsTimer);
		this.rebuildRibbonsTimer = window.setTimeout(() => {
			this.rebuildRibbonsTimer = null;
			void this.plugin.rebuildRibbons();
		}, REBUILD_DEBOUNCE_MS);
	}

	private scheduleRefreshRibbonForFolder(folder: RibbonFolder): void {
		const id = folder.id;
		const existing = this.refreshFolderTimers.get(id);
		if (existing != null) window.clearTimeout(existing);
		this.refreshFolderTimers.set(
			id,
			window.setTimeout(() => {
				this.refreshFolderTimers.delete(id);
				void this.refreshRibbonForFolder(folder);
			}, REBUILD_DEBOUNCE_MS)
		);
	}

	private async refreshRibbonForFolder(folder: RibbonFolder): Promise<void> {
		this.plugin.removeRibbonForFolder(folder.id);
		await this.plugin.addRibbonForFolder(folder);
	}

	private scheduleRefreshRibbonForPin(pin: RibbonPin): void {
		const id = pin.id;
		const existing = this.refreshFolderTimers.get(id);
		if (existing != null) window.clearTimeout(existing);
		this.refreshFolderTimers.set(
			id,
			window.setTimeout(() => {
				this.refreshFolderTimers.delete(id);
				void this.refreshRibbonForPin(pin);
			}, REBUILD_DEBOUNCE_MS)
		);
	}

	private async refreshRibbonForPin(pin: RibbonPin): Promise<void> {
		this.plugin.removeRibbonForPin(pin.id);
		await this.plugin.addRibbonForPin(pin);
	}

	private async saveAndUpdate(): Promise<void> {
		await this.plugin.saveSettings();
		this.update();
	}

	private entryLabel(entry: Exclude<RibbonFolderEntry, RibbonFolderSubmenuEntry>): string {
		if (isRibbonSeparatorEntry(entry)) return t("folder.separatorLabel");
		return getEntryLabel(entry, this.plugin.app);
	}

	private entryKindLabel(entry: RibbonFolderCommandEntry | RibbonFolderNoteEntry | RibbonFolderWebEntry): string {
		if (isRibbonNoteEntry(entry)) return getPathExtension(entry.path) || t("folder.itemKind.file");
		if (isRibbonWebEntry(entry)) return t("folder.itemKind.web");
		return t("folder.itemKind.command");
	}

	private openEditEntryModal(
		entry: RibbonFolderCommandEntry | RibbonFolderNoteEntry | RibbonFolderWebEntry,
		onSaved: () => void,
		forPin = false
	): void {
		const iconFolder = this.plugin.settings.iconFolder ?? "";
		if (isRibbonNoteEntry(entry)) {
			new EditNoteModal(
				this.app,
				entry,
				iconFolder,
				(result) => {
					entry.path = result.path;
					entry.displayName = result.displayName;
					entry.icon = result.icon;
					entry.openLocation = result.openLocation;
					onSaved();
				},
				forPin
			).open();
		} else if (isRibbonWebEntry(entry)) {
			new EditWebModal(
				this.app,
				entry,
				iconFolder,
				(result) => {
					entry.url = result.url;
					entry.displayName = result.displayName;
					entry.icon = result.icon;
					entry.openLocation = result.openLocation;
					onSaved();
				},
				forPin,
				this.plugin.settings.fetchWebFavicons ?? true
			).open();
		} else {
			new EditCommandModal(
				this.app,
				entry,
				iconFolder,
				(result) => {
					entry.id = result.id;
					entry.displayName = result.displayName;
					entry.icon = result.icon;
					onSaved();
				},
				forPin
			).open();
		}
	}

	private pinsPage(): SettingDefinitionPage {
		return {
			type: "page",
			name: t("settings.pinsPage.name"),
			desc: t("settings.pinsPage.description"),
			displayValue: () => t("folder.itemsCount", { count: this.pins.length }),
			items: [
				{
					type: "list",
					emptyState: t("settings.pinsPage.empty"),
					addItem: {
						name: t("settings.pinsPage.add"),
						action: (el) => this.showAddPinMenu(el),
					},
					onReorder: (oldIndex, newIndex) => {
						const [moved] = this.pins.splice(oldIndex, 1);
						this.pins.splice(newIndex, 0, moved);
						void (async () => {
							await this.plugin.saveSettings();
							await this.plugin.rebuildRibbons();
						})();
					},
					onDelete: (index) => {
						const pin = this.pins[index];
						if (!pin) return;
						this.plugin.settings.pins = this.pins.filter((_, i) => i !== index);
						this.plugin.removeRibbonForPin(pin.id);
						void this.saveAndUpdate();
					},
					items: this.pins.map((pin) => this.pinRow(pin)),
				},
			],
		};
	}

	private pinRow(pin: RibbonPin): SettingDefinition {
		const entry = pin.entry;
		const label = getEntryLabel(entry, this.plugin.app);
		return {
			name: label,
			searchable: false,
			render: (setting) => {
				this.renderEntryLeading(setting, entry);
				setting.nameEl.createSpan({
					cls: "ribbon-folder-setting-kind",
					text: this.entryKindLabel(entry),
				});
				setting.addExtraButton((btn) =>
					btn
						.setIcon("pencil")
						.setTooltip(t("commands.editBtn"))
						.onClick(() => {
							this.openEditEntryModal(
								entry,
								() => {
									void (async () => {
										await this.plugin.saveSettings();
										this.plugin.updatePinRibbonDisplay(pin);
										this.scheduleRefreshRibbonForPin(pin);
										this.update();
									})();
								},
								true
							);
						})
				);
			},
		};
	}

	private showAddPinMenu(el: HTMLElement): void {
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle(t("folder.addCommand"))
				.setIcon("terminal")
				.onClick(() => {
					new CommandPickerModal(this.app, (chosenId) => {
						if (this.pins.some((p) => isRibbonCommandEntry(p.entry) && p.entry.id === chosenId)) {
							return;
						}
						const pin: RibbonPin = { id: "pin-" + Date.now(), entry: { id: chosenId } };
						this.pins.push(pin);
						void (async () => {
							await this.plugin.addRibbonForPin(pin);
							await this.saveAndUpdate();
						})();
					}).open();
				})
		);
		menu.addItem((item) =>
			item
				.setTitle(t("folder.addNote"))
				.setIcon("file")
				.onClick(() => {
					new NotePickerModal(this.app, (file) => {
						if (this.pins.some((p) => isRibbonNoteEntry(p.entry) && p.entry.path === file.path)) {
							return;
						}
						const pin: RibbonPin = { id: "pin-" + Date.now(), entry: { kind: "note", path: file.path } };
						this.pins.push(pin);
						void (async () => {
							await this.plugin.addRibbonForPin(pin);
							await this.saveAndUpdate();
						})();
					}).open();
				})
		);
		menu.addItem((item) =>
			item
				.setTitle(t("folder.addWeb"))
				.setIcon("globe")
				.onClick(() => {
					const draft: RibbonFolderWebEntry = { kind: "web", url: "" };
					new EditWebModal(
						this.app,
						draft,
						this.plugin.settings.iconFolder ?? "",
						(result) => {
							const normalized = normalizeExternalUrl(result.url);
							if (!normalized) return;
							if (
								this.pins.some(
									(p) => isRibbonWebEntry(p.entry) && normalizeExternalUrl(p.entry.url) === normalized
								)
							) {
								return;
							}
							const pin: RibbonPin = {
								id: "pin-" + Date.now(),
								entry: {
									kind: "web",
									url: result.url.trim(),
									displayName: result.displayName,
									icon: result.icon,
									openLocation: result.openLocation,
								},
							};
							this.pins.push(pin);
							void (async () => {
								await this.plugin.addRibbonForPin(pin);
								await this.saveAndUpdate();
							})();
						},
						true,
						this.plugin.settings.fetchWebFavicons ?? true
					).open();
				})
		);
		showMenuAtEl(menu, el);
	}

	private groupsPage(): SettingDefinitionPage {
		return {
			type: "page",
			name: t("settings.groupsPage.name"),
			desc: t("settings.groupsPage.description"),
			displayValue: () => t("folder.itemsCount", { count: this.plugin.settings.folders.length }),
			items: [
				{
					type: "list",
					emptyState: t("settings.groupsPage.empty"),
					addItem: {
						name: t("settings.groupsPage.add"),
						action: () => void this.addNewFolder(),
					},
					onReorder: (oldIndex, newIndex) => {
						const folders = this.plugin.settings.folders;
						const [moved] = folders.splice(oldIndex, 1);
						folders.splice(newIndex, 0, moved);
						void (async () => {
							await this.plugin.saveSettings();
							await this.plugin.rebuildRibbons();
						})();
					},
					// page 项不会渲染列表自带的删除按钮，删除入口在各分组子页内
					items: this.plugin.settings.folders.map((folder, index) => this.folderPage(folder, index)),
				},
			],
		};
	}

	private folderPageName(folder: RibbonFolder, index: number): string {
		const base = folder.name || t("folder.unnamed");
		const same = this.plugin.settings.folders.filter((f) => (f.name || t("folder.unnamed")) === base);
		if (same.length <= 1) return base;
		return `${base} (${index + 1})`;
	}

	private confirmDeleteFolder(folder: RibbonFolder, origin: HTMLElement): void {
		openDeleteConfirm(this.app, {
			title: t("folder.deleteConfirmTitle"),
			message: t("folder.deleteConfirm", { name: folder.name || t("folder.unnamed") }),
			onConfirm: () => {
				this.plugin.settings.folders = this.plugin.settings.folders.filter((f) => f.id !== folder.id);
				this.plugin.removeRibbonForFolder(folder.id);
				void (async () => {
					await this.plugin.saveSettings();
					this.clickSettingsBack(origin);
					this.update();
				})();
			},
		});
	}

	/** 点击设置子页标题栏返回，避免删除后停在空页面 */
	private clickSettingsBack(origin: HTMLElement): void {
		origin.closest(".setting-page")?.querySelector<HTMLElement>(".setting-page-back-button")?.click();
	}

	private menuNameAndIcon(folder: MenuContainer): SettingDefinition[] {
		return [
			{
				name: t("folder.name"),
				render: (setting) => {
					// Page links have no render callback. Decorate them once Obsidian has built this page's list.
					queueMicrotask(() => this.renderSubmenuRows(setting.settingEl, folder));
					setting.addText((text) => {
						text
							.setPlaceholder(t("id" in folder ? "folder.namePlaceholder" : "folder.submenu"))
							.setValue(folder.name)
							.onChange((value) => {
								folder.name = value || t("folder.unnamed");
								void (async () => {
									await this.plugin.saveSettings();
									if ("id" in folder) this.plugin.updateRibbonDisplay(folder);
								})();
							});
						// 避免每键 update() 重建子页路径；失焦后再刷新父级列表名称
						text.inputEl.addEventListener("blur", () => this.update());
					});
				},
			},
			{
				name: t("folder.icon"),
				desc: t("folder.iconDescription"),
				render: (setting) => {
					let iconInput: HTMLInputElement;
					addSelectSvgExtraButton(
						setting,
						this.plugin.app,
						() => this.plugin.settings.iconFolder ?? "",
						(path) => {
							iconInput.value = path;
							folder.icon = path;
							void (async () => {
								await this.plugin.saveSettings();
								if ("id" in folder) await this.refreshRibbonForFolder(folder);
							})();
						}
					);
					setting.addText((text) => {
						iconInput = text.inputEl;
						text
							.setPlaceholder(t("folder.iconPlaceholder"))
							.setValue(folder.icon)
							.onChange((value) => {
								folder.icon = value || "folder";
								void (async () => {
									await this.plugin.saveSettings();
									if ("id" in folder) this.scheduleRefreshRibbonForFolder(folder);
								})();
							});
					});
				},
			},
		];
	}

	private folderPage(folder: RibbonFolder, index: number): SettingDefinitionPage {
		return {
			type: "page",
			name: this.folderPageName(folder, index),
			displayValue: () => t("folder.itemsCount", { count: folder.commands.length }),
			items: [
				...this.menuNameAndIcon(folder),
				{
					name: t("folder.menuDisplay"),
					desc: t("folder.menuDisplayDescription"),
					render: (setting) => {
						setting.addDropdown((dropdown) => {
							(Object.keys(MENU_DISPLAY_OPTIONS) as MenuDisplayMode[]).forEach((k) => {
								void dropdown.addOption(k, MENU_DISPLAY_OPTIONS[k]);
							});
							dropdown.setValue(folder.menuDisplay ?? "both");
							dropdown.onChange((value) => {
								folder.menuDisplay = value as MenuDisplayMode;
								void this.plugin.saveSettings();
							});
						});
					},
				},
				{
					name: t("folder.triggerMode"),
					desc: t("folder.triggerModeDescription"),
					render: (setting) => {
						setting.addDropdown((dropdown) => {
							(Object.keys(TRIGGER_MODE_OPTIONS) as MenuTriggerMode[]).forEach((k) => {
								void dropdown.addOption(k, TRIGGER_MODE_OPTIONS[k]);
							});
							dropdown.setValue(folder.triggerMode ?? "click");
							dropdown.onChange((value) => {
								folder.triggerMode = value as MenuTriggerMode;
								void (async () => {
									await this.plugin.saveSettings();
									await this.refreshRibbonForFolder(folder);
								})();
							});
						});
					},
				},
				{
					name: t("folder.delete"),
					desc: t("folder.deleteDescription"),
					render: (setting) => {
						setting.addButton((btn) =>
							btn
								.setButtonText(t("folder.deleteConfirmDelete"))
								.setDestructive()
								.onClick(() => this.confirmDeleteFolder(folder, setting.settingEl))
						);
					},
				},
				this.menuEntriesList(folder),
			],
		};
	}

	private menuEntriesList(container: MenuContainer, parent?: MenuContainer): SettingDefinitionList {
		const { commands } = container;
		const targets = new Map<MenuContainer, string>();
		const names = new Set<string>();
		if (parent) targets.set(parent, t("folder.moveUp", { name: parent.name }));
		for (const entry of commands) {
			if (entry.kind !== "submenu") continue;
			const base = entry.name || t("folder.unnamed");
			let name = base;
			let suffix = 2;
			while (names.has(name)) name = `${base} (${suffix++})`;
			names.add(name);
			targets.set(entry, name);
		}
		return {
			type: "list",
			cls: "ribbon-folder-menu-entries",
			heading: t("folder.itemsSection"),
			emptyState: t("folder.noItems"),
			addItem: {
				name: t("settings.folderItems.add"),
				action: (el) => this.showAddFolderEntryMenu(el, container),
			},
			onReorder: (from, to) => {
				const [moved] = commands.splice(from, 1);
				commands.splice(to, 0, moved);
				void this.saveAndUpdate();
			},
			onDelete: (index) => {
				const entry = commands[index];
				if (entry) this.deleteMenuEntry(container, entry);
			},
			items: commands.map((entry) => entry.kind === "submenu"
				? this.submenuPage(entry, container, targets)
				: this.folderEntryRow(container, entry, targets)),
		};
	}

	private submenuPage(
		entry: RibbonFolderSubmenuEntry,
		container: MenuContainer,
		targets: MoveTargets
	): SettingDefinitionPage {
		return {
			type: "page",
			name: targets.get(entry) ?? entry.name,
			displayValue: () => entry.hidden ? t("folder.submenuHidden") : t("folder.itemsCount", { count: entry.commands.length }),
			items: [
				...this.menuNameAndIcon(entry),
				{
					name: t("folder.showSubmenu"),
					render: (setting) => {
						setting.addToggle((toggle) =>
							toggle.setValue(!entry.hidden).onChange((visible) => {
								entry.hidden = !visible;
								void this.saveAndUpdate();
							})
						);
					},
				},
				{
					name: t("folder.moveEntry"),
					visible: targets.size > 1,
					render: (setting) => this.addMoveButton(setting, container, entry, targets),
				},
				{
					name: t("folder.deleteSubmenu"),
					render: (setting) => {
						setting.addButton((btn) =>
							btn.setButtonText(t("folder.deleteConfirmDelete")).setDestructive()
								.onClick(() => this.deleteMenuEntry(container, entry, setting.settingEl))
						);
					},
				},
				this.menuEntriesList(entry, container),
			],
		};
	}

	private deleteMenuEntry(container: MenuContainer, entry: RibbonFolderEntry, origin?: HTMLElement): void {
		const remove = () => {
			const index = container.commands.indexOf(entry);
			if (index < 0) return;
			container.commands.splice(index, 1);
			if (origin) this.clickSettingsBack(origin);
			void this.saveAndUpdate();
		};
		if (entry.kind === "submenu") {
			openDeleteConfirm(this.app, {
				title: t("folder.deleteSubmenu"),
				message: t("folder.deleteSubmenuConfirm", { name: entry.name }),
				onConfirm: remove,
			});
		} else {
			remove();
		}
	}

	private addMoveButton(
		setting: Setting,
		container: MenuContainer,
		entry: RibbonFolderEntry,
		targets: MoveTargets
	): void {
		if (targets.size === 0) return;
		setting.addExtraButton((btn) => {
			btn.setIcon("folder-input").setTooltip(t("folder.moveEntry")).onClick(async () => {
				const destinations = await Promise.all([...targets].filter(([target]) => target !== entry).map(async ([target, label]) => ({
					target,
					label,
					icon: await resolveIconId(this.app, this.plugin.settings.iconFolder ?? "", target.icon, "folder"),
				})));
				const menu = new Menu();
				for (const { target, label, icon } of destinations) {
					menu.addItem((item) => item.setTitle(label).setIcon(icon).onClick(() => {
						const index = container.commands.indexOf(entry);
						if (index < 0) return;
						container.commands.splice(index, 1);
						target.commands.push(entry);
						if (entry.kind === "submenu") this.clickSettingsBack(setting.settingEl);
						void this.saveAndUpdate();
					}));
				}
				showMenuAtEl(menu, btn.extraSettingsEl);
			});
		});
	}

	private folderEntryRow(
		container: MenuContainer,
		entry: Exclude<RibbonFolderEntry, RibbonFolderSubmenuEntry>,
		targets: MoveTargets
	): SettingDefinition {
		const label = this.entryLabel(entry);
		return {
			name: label,
			searchable: false,
			render: (setting) => {
				if (isRibbonSeparatorEntry(entry)) {
					setting.settingEl.addClass("ribbon-folder-setting-separator");
				} else {
					this.renderEntryLeading(setting, entry);
					setting.nameEl.createSpan({
						cls: "ribbon-folder-setting-kind",
						text: this.entryKindLabel(entry),
					});
					setting.addExtraButton((btn) =>
						btn
							.setIcon("pencil")
							.setTooltip(t("commands.editBtn"))
							.onClick(() => {
								this.openEditEntryModal(entry, () => {
									void this.saveAndUpdate();
								});
							})
					);
				}

				this.addMoveButton(setting, container, entry, targets);
				setting.addToggle((toggle) =>
					toggle.setValue(!entry.hidden).onChange((visible) => {
						entry.hidden = !visible;
						void this.saveAndUpdate();
					})
				);
			},
		};
	}

	private renderSubmenuRows(origin: HTMLElement, container: MenuContainer): void {
		const page = origin.closest(".setting-page");
		if (!page?.isConnected) return;
		const names = page.querySelectorAll<HTMLElement>(".ribbon-folder-menu-entries .mod-navigable .setting-item-name");
		const submenus = container.commands.filter((entry) => entry.kind === "submenu");
		names.forEach((nameEl, index) => {
			const submenu = submenus[index];
			if (!submenu) return;
			this.renderLeadingIcon(nameEl, submenu.icon, "folder");
			const controls = nameEl.closest(".setting-item")?.querySelector<HTMLElement>(".setting-item-control");
			if (!controls || controls.querySelector(".mod-drag-handle")) return;
			// Page links skip list affordances. The native sorter already handles this class.
			const handle = new ExtraButtonComponent(controls)
				.setIcon("menu")
				.setTooltip(t("folder.dragToReorder"));
			handle.extraSettingsEl.addClass("mod-drag-handle");
			handle.extraSettingsEl.tabIndex = -1;
			handle.extraSettingsEl.addEventListener("click", (event) => event.stopPropagation());
		});
	}

	private renderEntryLeading(
		setting: Setting,
		entry: RibbonFolderCommandEntry | RibbonFolderNoteEntry | RibbonFolderWebEntry
	): void {
		this.renderLeadingIcon(setting.nameEl, getEntryIconRaw(entry, this.app), getEntryDefaultIcon(entry, this.app));
	}

	private renderLeadingIcon(nameEl: HTMLElement, raw: string, fallback: string): void {
		nameEl.addClass("ribbon-folder-entry-row");
		nameEl.querySelector(".ribbon-folder-entry-row-icon")?.remove();
		const iconWrap = nameEl.createSpan({ cls: "ribbon-folder-entry-row-icon", attr: { "aria-hidden": "true" } });
		nameEl.prepend(iconWrap);
		const iconFolder = this.plugin.settings.iconFolder ?? "";
		void (async () => {
			const iconId = await resolveIconId(this.app, iconFolder, raw, fallback);
			setIcon(iconWrap, iconId);
			applyWideIconSize(iconWrap, iconId);
		})();
	}

	private showAddFolderEntryMenu(el: HTMLElement, folder: MenuContainer): void {
		const menu = new Menu();
		menu.addItem((item) =>
			item.setTitle(t("folder.addSubmenu")).setIcon("folder-plus").onClick(() => {
				folder.commands.push({ kind: "submenu", name: t("folder.submenu"), icon: "folder", commands: [] });
				void this.saveAndUpdate();
			})
		);
		menu.addItem((item) =>
			item
				.setTitle(t("folder.addCommand"))
				.setIcon("terminal")
				.onClick(() => {
					new CommandPickerModal(this.app, (chosenId) => {
						if (!folder.commands.some((c) => isRibbonCommandEntry(c) && c.id === chosenId)) {
							folder.commands.push({ id: chosenId });
							void this.saveAndUpdate();
						}
					}).open();
				})
		);
		menu.addItem((item) =>
			item
				.setTitle(t("folder.addNote"))
				.setIcon("file")
				.onClick(() => {
					new NotePickerModal(this.app, (file) => {
						if (!folder.commands.some((c) => isRibbonNoteEntry(c) && c.path === file.path)) {
							folder.commands.push({ kind: "note", path: file.path });
							void this.saveAndUpdate();
						}
					}).open();
				})
		);
		menu.addItem((item) =>
			item
				.setTitle(t("folder.addWeb"))
				.setIcon("globe")
				.onClick(() => {
					const draft: RibbonFolderWebEntry = { kind: "web", url: "" };
					new EditWebModal(this.app, draft, this.plugin.settings.iconFolder ?? "", (result) => {
						const normalized = normalizeExternalUrl(result.url);
						if (!normalized) return;
						if (
							folder.commands.some(
								(c) => isRibbonWebEntry(c) && normalizeExternalUrl(c.url) === normalized
							)
						) {
							return;
						}
						folder.commands.push({
							kind: "web",
							url: result.url.trim(),
							displayName: result.displayName,
							icon: result.icon,
							openLocation: result.openLocation,
						});
						void this.saveAndUpdate();
					},
					false,
					this.plugin.settings.fetchWebFavicons ?? true
				).open();
				})
		);
		menu.addItem((item) =>
			item
				.setTitle(t("folder.addSeparator"))
				.setIcon("minus")
				.onClick(() => {
					folder.commands.push({ kind: "separator" });
					void this.saveAndUpdate();
				})
		);
		showMenuAtEl(menu, el);
	}

	private async addNewFolder(): Promise<void> {
		const id = "folder-" + Date.now();
		const folder: RibbonFolder = {
			id,
			name: t("settings.addFolder.name"),
			icon: "folder",
			commands: [],
			menuDisplay: "both",
		};
		this.plugin.settings.folders.push(folder);
		await this.plugin.addRibbonForFolder(folder);
		await this.saveAndUpdate();
	}
}
