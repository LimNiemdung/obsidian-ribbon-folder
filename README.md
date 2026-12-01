# Ribbon Folder

Organize Obsidian’s left Ribbon: pin commands, files, and web links as one-click shortcuts, or tuck them into group buttons with pop-up menus.

![Ribbon Folder](assets/screenshot.png)

## Features

### Shortcuts
- Pin **commands**, **vault files**, or **web links** directly on the Ribbon
- Each pin is a single button that runs immediately (no menu)
- Drag to reorder; customize tooltip and icon

### Groups
- Create group buttons that open a pop-up menu
- Nest submenus inside a group to organize commands, files, web links, and separators
- Per-group options:
  - **Menu display**: icon only / label only / both
  - **Trigger**: click or hover
- Custom display names and icons per item

### Icons
- Lucide icon names (e.g. `folder`, `globe`)
- Custom `.svg` files via an icon folder, relative path, or full vault path
- For web links, choose **Site icon** to use the website’s favicon, or **Custom icon** to enter a Lucide name or select a vault SVG. In Site icon mode, use the refresh button to fetch the icon on demand.

### Other
- Global setting for where files open: new tab / current tab / split
- Toggle automatic favicon fetching; manual fetching still works when disabled

## Installation

### Community plugins (recommended)

1. Settings → Community plugins → Browse
2. Search for **Ribbon Folder**
3. Install → Enable

### Manual

1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/LimNiemdung/obsidian-ribbon-folder/releases)
2. Put them in `VaultFolder/.obsidian/plugins/ribbon-folder/`
3. Enable **Ribbon Folder** under Community plugins

Requires Obsidian **1.13.0** or newer.

## Usage

### Shortcuts

1. Open **Settings → Ribbon Folder → Shortcuts**
2. Add a command, file, or web link
3. Optionally set a tooltip and icon
4. The button appears on the Ribbon; click to run / open

### Groups

1. Open **Settings → Ribbon Folder → Groups**
2. Create a group; set name, icon, menu display, and trigger
3. Use **Add menu item → Add submenu** to create a level. Open its settings row to name it, choose an icon, and add items or another submenu.
4. To organize existing items, use **Move to…** to move an item into a submenu or up one level. Drag within the current list to reorder.
5. Open the group from the Ribbon. On desktop, hover over a submenu to expand it beside its parent, or use the right and left arrow keys to enter and leave it. On mobile, tap a submenu and use the back arrow in Obsidian’s menu sheet to return. Each level follows the group's menu display setting.

### Custom icons

1. Set **Icon folder** (e.g. `.obsidian/icons` or `scripts/icons`)
2. In any icon field, use a Lucide name, a file under that folder (e.g. `add.svg`), or a full vault path

## Privacy

In Site icon mode, Ribbon Folder can fetch a missing favicon when you leave the URL field, switch to Site icon, or save the link. You can disable automatic fetching in settings and still fetch an icon with the refresh button. Ribbon Folder requests the page and its icon and caches the image under `plugins/ribbon-folder/favicons/` in your vault’s configuration folder.

## Feedback

Issues and suggestions: [GitHub Issues](https://github.com/LimNiemdung/obsidian-ribbon-folder/issues)
