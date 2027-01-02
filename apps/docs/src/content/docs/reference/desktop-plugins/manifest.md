---
title: Desktop plugin manifest
description: The fields of plugin.json, the slots of the window, and the names that desktop plugins can use.
---

This page is generated from `contract.json`, `manifest.json`, and `ui.json` in `apps/rune/crates/plugin-contract`.

## Contract version

`0.11`

## Fields

### `EntryDeclaration`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `id` | Yes | The entry's name, which the app puts after the plugin's own. |
| `position` | `position` | No | Where the entry shows, lowest first. |

### `SectionDeclaration`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `id` | Yes | The section's name, which the app puts after the plugin's own. |
| `title` | `text` | Yes | The heading of the section. |
| `position` | `position` | No | Where the section shows, lowest first. |

### `CardDeclaration`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `id` | Yes | The card's name, which the app puts after the plugin's own. |
| `title` | `text` | Yes | The heading over the card. |
| `position` | `position` | No | Where the card shows, lowest first. |

### `SlotDeclarations`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `sidebar` | `SectionDeclaration[]` | No | The sections that the plugin adds to the sidebar. |
| `status_bar` | `EntryDeclaration[]` | No | The entries that the plugin adds to the status bar. |
| `inspector.agent` | `SectionDeclaration[]` | No | The sections that the plugin adds to the inspector of an agent. |
| `inspector.worker` | `SectionDeclaration[]` | No | The sections that the plugin adds to the inspector of a worker. |
| `overview` | `CardDeclaration[]` | No | The cards that the plugin adds to the Overview page. |

### `CommandDeclaration`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `id` | Yes | The command's name, which the app puts after the plugin's own. |
| `title` | `text` | Yes | What the palette shows. |
| `key` | `text` | No | A default key chord, such as `mod+shift+u`. |

### `PageDeclaration`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `id` | Yes | The page's name, which the app puts after the plugin's own. `page.open:<plugin>.<id>` opens the page. |
| `title` | `text` | Yes | The heading of the page. |
| `icon` | `icon` | Yes | The icon in the palette and on the tab. The names are those of `ui.icon`. |

### `Contributes`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `commands` | `CommandDeclaration[]` | No | The commands that the plugin adds to the palette. |
| `slots` | `SlotDeclarations` | No | What the plugin adds to each place of the window. |
| `pages` | `PageDeclaration[]` | No | The pages that the plugin adds to the app. At most 32. |

### `HostDeclaration`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `host` | `host` | Yes | A lowercase host name, such as `ci.example.com`, or `*.` and a name for every host below it, such as `*.example.com`. It has no scheme, port, or path. Every port is allowed. |
| `methods` | `method[]` | No | Which methods the host is for: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, or `DELETE`. `GET` and `HEAD` unless set. |

### `Manifest`

What `plugin.json` holds.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `$schema` | `text` | No | The JSON schema that an editor checks the file with. |
| `id` | `id` | Yes | The name of the plugin's folder. |
| `name` | `text` | Yes | What the app calls the plugin. |
| `version` | `text` | Yes | The version that shows beside the name. |
| `contract` | `text` | Yes | The version of the contract that the plugin is made for. |
| `contributes` | `Contributes` | No | What the plugin adds to the app. |
| `egress` | `(host \| HostDeclaration)[]` | No | The hosts for the requests of the plugin, at most 32. An item can also be a text with only the host. In this version, plugins can't send requests. |

## Slots

| Slot | Shape |
| --- | --- |
| `sidebar` | `rows` |
| `sidebar.bottom` | Not available yet |
| `status_bar` | `status` |
| `inspector.agent` | `view` |
| `inspector.worker` | `view` |
| `overview` | `view` |
| `app_settings` | Not available yet |
| `menu_bar` | Not available yet |

## Icons

`alert`, `archive`, `bell`, `board`, `book`, `chart`, `check`, `circle`, `clock`, `code`, `conversations`, `external`, `eye`, `folder`, `gear`, `git-branch`, `git-commit`, `history`, `info`, `issue`, `key`, `layers`, `link`, `loops`, `overview`, `pause`, `play`, `plug`, `pull-request`, `refresh`, `robot`, `search`, `server`, `shield`, `sparkles`, `tag`, `tasks`, `terminal`, `user`, `users`

## Tones

`neutral`, `good`, `waiting`, `attention`, `bad`

## Colors

`sunken`, `panel`, `canvas`, `surface`, `surface-hover`, `surface-active`, `text`, `text-secondary`, `text-muted`, `text-faint`, `ink-on-accent`, `accent`, `info`, `run-active`, `run-waiting`, `needs-you`, `run-failed`, `run-succeeded`, `run-canceled`, `warning`, `border-subtle`, `border-input`, `border-strong`, `border-overlay`, `hover-subtle`, `hover-strong`, `overlay-scrim`, `shadow`, `note-fill`, `brand-tile-bg`, `chart-series-1`, `chart-series-2`, `chart-series-3`, `chart-series-4`, `chart-series-5`, `chart-series-6`

## Text styles

`heading-xl`, `heading-lg`, `document`, `body`, `body-medium`, `body-sm`, `ui`, `ui-medium`, `small`, `small-medium`, `mono-md`, `mono-sm`, `mono-table`, `tabular-sm`, `tabular-ui`

## Roles

`alert`, `article`, `blockquote`, `button`, `cell`, `code`, `columnheader`, `figure`, `grid`, `gridcell`, `group`, `heading`, `image`, `link`, `list`, `listitem`, `note`, `paragraph`, `region`, `row`, `rowheader`, `separator`, `status`, `table`, `text`
