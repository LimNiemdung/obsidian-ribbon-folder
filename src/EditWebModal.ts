import {
	App,
	Modal,
	Notice,
	Setting,
	setIcon,
	type ButtonComponent,
} from "obsidian";
import type { RibbonFolderWebEntry, EntryOpenLocation } from "./types";
import { DEFAULT_WEB_MENU_ICON } from "./types";
import { addSelectSvgExtraButton } from "./utils/selectSvgButton";
import { fetchAndCacheFavicon, isFaviconCachePath } from "./utils/favicon";
import { applyWideIconSize, resolveIconId } from "./utils/icon";
import { normalizeExternalUrl } from "./utils/url";
import {
	isWebViewerAvailable,
	WEB_ENTRY_OPEN_LOCATION_KEYS,
	normalizeEntryOpenLocation,
	openLocationLabel,
} from "./utils/openLocation";
import { t } from "./i18n";
import { entryDisplayLabelKeys } from "./utils/editLabels";

export type EditWebResult = {
	url: string;
	displayName?: string;
	icon?: string;
	openLocation?: EntryOpenLocation;
};

export class EditWebModal extends Modal {
	private previewTimer: number | null = null;
	private urlBlurTimer: number | null = null;
	/** 关闭标记：手机上关闭动画期间 contentEl 仍在文档中，不能只靠 isConnected 判断 */
	private closed = false;

	constructor(
		app: App,
		private entry: RibbonFolderWebEntry,
		private iconFolder: string,
		private onConfirm: (result: EditWebResult) => void,
		private forPin = false,
		private autoFetchIcon = true
	) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.createEl("h2", { text: t("web.edit.title") });

		const fields = contentEl.createDiv();
		let urlInput: HTMLInputElement;
		new Setting(fields)
			.setName(t("web.edit.url"))
			.setDesc(t("web.edit.urlDescription"))
			.addText((text) => {
				urlInput = text.inputEl;
				text.setPlaceholder(t("web.edit.urlPlaceholder")).setValue(this.entry.url?.trim() ?? "");
				text.onChange(() => updateSiteControls());
				text.inputEl.addEventListener("blur", () => {
					if (this.urlBlurTimer != null) window.clearTimeout(this.urlBlurTimer);
					this.urlBlurTimer = window.setTimeout(() => {
						this.urlBlurTimer = null;
						maybeAutoFetchFromUrl();
					}, 350);
				});
			});

		const displayLabels = entryDisplayLabelKeys(this.forPin, "web");
		let displayNameInput: HTMLInputElement;
		new Setting(fields)
			.setName(t(displayLabels.name))
			.setDesc(t(displayLabels.description))
			.addText((text) => {
				displayNameInput = text.inputEl;
				text.setPlaceholder(t(displayLabels.placeholder)).setValue(this.entry.displayName?.trim() ?? "");
			});

		const entryIcon = this.entry.icon?.trim() ?? "";
		const isCached = isFaviconCachePath(this.app, entryIcon);
		let useSite = !entryIcon || isCached;
		let siteIcon = isCached ? entryIcon : "";
		const currentUrl = () => normalizeExternalUrl(urlInput.value);
		let siteUrl = isCached ? currentUrl() : null;
		let failedUrl: string | null = null;
		let pending: { url: string; done: Promise<void> } | null = null;
		let previewSeq = 0;
		let iconInput: HTMLInputElement;
		let fetchButton: ButtonComponent;
		const iconSetting = new Setting(fields).setName(t("web.edit.icon"));
		const previewEl = iconSetting.controlEl.createSpan({ cls: "ribbon-folder-web-icon-preview" });

		const currentIcon = () => {
			if (!useSite) return iconInput.value.trim();
			return siteUrl === currentUrl() ? siteIcon : "";
		};
		const renderPreview = async (): Promise<void> => {
			const seq = ++previewSeq;
			const iconId = await resolveIconId(this.app, this.iconFolder, currentIcon(), DEFAULT_WEB_MENU_ICON);
			if (seq !== previewSeq || this.closed) return;
			previewEl.empty();
			setIcon(previewEl, iconId);
			applyWideIconSize(previewEl, iconId);
		};

		const customSetting = new Setting(fields)
			.setName(t("web.edit.customValue"))
			.setDesc(t("web.edit.customDescription"));
		addSelectSvgExtraButton(customSetting, this.app, () => this.iconFolder, (path) => {
			iconInput.value = path;
			void renderPreview();
		});
		customSetting.addText((text) => {
			iconInput = text.inputEl;
			text.setPlaceholder(t("web.edit.iconPlaceholder")).setValue(isCached ? "" : entryIcon);
			text.inputEl.setAttribute("aria-label", t("web.edit.customValue"));
			text.onChange(() => {
				if (this.previewTimer != null) window.clearTimeout(this.previewTimer);
				this.previewTimer = window.setTimeout(() => {
					this.previewTimer = null;
					void renderPreview();
				}, 200);
			});
		});

		const fetchIcon = async (force: boolean): Promise<void> => {
			const url = currentUrl();
			if (!useSite || this.closed || !url || !/^https?:\/\//i.test(url)) return;
			if (pending?.url === url) return pending.done;
			if (!force && (!this.autoFetchIcon || failedUrl === url || currentIcon())) return;
			const done = fetchAndCacheFavicon(this.app, url, { force }).catch(() => null).then((path) => {
				if (this.closed || !useSite || url !== currentUrl()) return;
				if (path) {
					siteIcon = path;
					siteUrl = url;
					failedUrl = null;
				} else {
					failedUrl = url;
					if (force) new Notice(t("web.edit.fetchIconFailed"));
				}
			});
			pending = { url, done };
			updateSiteControls();
			try {
				await done;
			} finally {
				if (pending?.done === done) pending = null;
				if (!this.closed) updateSiteControls();
			}
		};
		const maybeAutoFetchFromUrl = () => { void fetchIcon(false); };

		iconSetting.addDropdown((drop) => {
			drop.selectEl.setAttribute("aria-label", t("web.edit.icon"));
			drop.addOption("site", t("web.edit.siteIcon"))
				.addOption("custom", t("web.edit.customIcon"))
				.setValue(useSite ? "site" : "custom")
				.onChange((value) => {
					useSite = value === "site";
					updateSiteControls();
					if (useSite) maybeAutoFetchFromUrl();
					else iconInput.focus();
				});
		});
		iconSetting.addButton((btn) => {
			fetchButton = btn.setButtonText(t("web.edit.refresh")).onClick(() => fetchIcon(true));
		});
		const updateSiteControls = (): void => {
			const url = currentUrl();
			const busy = !!pending && pending.url === url;
			customSetting.settingEl.toggle(!useSite);
			fetchButton.buttonEl.toggle(useSite);
			fetchButton.setDisabled(busy || !url || !/^https?:\/\//i.test(url));
			iconSetting.setDesc(useSite
				? t(busy ? "web.edit.fetchingIcon" : this.autoFetchIcon ? "web.edit.siteAuto" : "web.edit.siteManual")
				: "");
			void renderPreview();
		};
		updateSiteControls();

		let openLocation: EntryOpenLocation = this.entry.openLocation ?? "default";
		if (isWebViewerAvailable(this.app)) {
			new Setting(fields)
				.setName(t("openLocation.name"))
				.setDesc(t("openLocation.entryDescription"))
				.addDropdown((drop) => {
					for (const key of WEB_ENTRY_OPEN_LOCATION_KEYS) {
						drop.addOption(key, openLocationLabel(key));
					}
					drop.setValue(openLocation).onChange((value) => {
						openLocation = value as EntryOpenLocation;
					});
				});
		}

		new Setting(contentEl)
			.addButton((btn) =>
				btn.setButtonText(t("commands.edit.cancel")).onClick(() => {
					this.close();
				})
			)
			.addButton((btn) => {
				btn.setButtonText(t("commands.edit.save")).setCta().onClick(async () => {
					const url = urlInput.value.trim();
					if (!url || fields.inert) return;
					if (!useSite && !currentIcon()) {
						new Notice(t("web.edit.customRequired"));
						iconInput.focus();
						return;
					}
					fields.inert = true;
					btn.setDisabled(true);
					try {
						if (useSite) {
							const cached = currentIcon();
							if (cached && !(await this.app.vault.adapter.exists(cached, true).catch(() => true))) {
								siteIcon = "";
							}
							btn.setButtonText(t("web.edit.savingWithIcon"));
							await fetchIcon(false);
						}
						if (this.closed || !contentEl.isConnected) return;
						this.onConfirm({
							url,
							displayName: displayNameInput.value.trim() || undefined,
							icon: currentIcon() || undefined,
							openLocation: normalizeEntryOpenLocation(openLocation),
						});
						this.close();
					} finally {
						fields.inert = false;
						btn.setDisabled(false).setButtonText(t("commands.edit.save"));
					}
				});
			});
	}

	close(): void {
		this.closed = true;
		super.close();
	}

	onClose() {
		if (this.previewTimer != null) {
			window.clearTimeout(this.previewTimer);
			this.previewTimer = null;
		}
		if (this.urlBlurTimer != null) {
			window.clearTimeout(this.urlBlurTimer);
			this.urlBlurTimer = null;
		}
		this.contentEl.empty();
	}
}
