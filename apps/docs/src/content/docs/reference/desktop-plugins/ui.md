---
title: Desktop plugin nodes
description: The nodes of @usine/desktop/ui that draw a card, an inspector section, or a page, and their properties.
---

This page is generated from `contract.json`, `manifest.json`, and `ui.json` in `apps/rune/crates/plugin-contract`.

The parts of a card, an inspector section, or a page, for the function that draws it.

## Nodes

### `row`

```ts wrap
row(props?: BoxProps | readonly Child[] | null, children?: readonly Child[]): View
```

Puts its children side by side.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `pad` | `number` | No | The room inside the node: on every side, or on the sides that `px`, `py`, `pt`, `pr`, `pb`, and `pl` name. |
| `px` | `number` | No | The room on the left and on the right. |
| `py` | `number` | No | The room at the top and at the bottom. |
| `pt` | `number` | No | The room at the top. |
| `pr` | `number` | No | The room on the right. |
| `pb` | `number` | No | The room at the bottom. |
| `pl` | `number` | No | The room on the left. |
| `gap` | `number` | No | The room between the children. |
| `align` | `"start" \| "center" \| "end" \| "stretch"` | No | Places the children across the container. |
| `justify` | `"start" \| "center" \| "end" \| "between"` | No | Places the children along the container. |
| `center` | `boolean` | No | Centers the children both ways. |
| `wrap` | `boolean` | No | Continues on another line when the children don't fit. |
| `cols` | `number` | No | Lays the children out in this many columns of the same width. |
| `fill` | `Color` | No | The color of the background. |
| `hover` | `Color` | No | The fill under the pointer. The app applies it without the script. |
| `press` | `Color` | No | The fill during a press. |
| `border` | `Color` | No | The color of the border. |
| `borderWidth` | `number` | No | The width of the border, in points. 1 unless set. |
| `radius` | `number` | No | The radius of the corners, in points. |
| `clip` | `boolean` | No | Cuts off what doesn't fit. |
| `opacity` | `number` | No | From 0 for invisible to 1 for solid. |
| `hoverGroup` | `boolean` | No | Has the nodes inside answer to the pointer together. |
| `scrollX` | `boolean` | No | Lets the user scroll to what doesn't fit in the width. |
| `scrollY` | `boolean` | No | Lets the user scroll to what doesn't fit in the height. |
| `onPress` | `() => unknown` | No | Makes the container a button. Give it a `label` unless it has text. |
| `disabled` | `boolean` | No | Ignores presses. |
| `cursor` | `"default" \| "pointer"` | No | The shape of the pointer over the container. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin), [`reveal`](#group.reveal), [`spoken`](#group.spoken), [`tooltip`](#group.tooltip)

### `col`

```ts wrap
col(props?: BoxProps | readonly Child[] | null, children?: readonly Child[]): View
```

Puts its children under one another.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `pad` | `number` | No | The room inside the node: on every side, or on the sides that `px`, `py`, `pt`, `pr`, `pb`, and `pl` name. |
| `px` | `number` | No | The room on the left and on the right. |
| `py` | `number` | No | The room at the top and at the bottom. |
| `pt` | `number` | No | The room at the top. |
| `pr` | `number` | No | The room on the right. |
| `pb` | `number` | No | The room at the bottom. |
| `pl` | `number` | No | The room on the left. |
| `gap` | `number` | No | The room between the children. |
| `align` | `"start" \| "center" \| "end" \| "stretch"` | No | Places the children across the container. |
| `justify` | `"start" \| "center" \| "end" \| "between"` | No | Places the children along the container. |
| `center` | `boolean` | No | Centers the children both ways. |
| `wrap` | `boolean` | No | Continues on another line when the children don't fit. |
| `cols` | `number` | No | Lays the children out in this many columns of the same width. |
| `fill` | `Color` | No | The color of the background. |
| `hover` | `Color` | No | The fill under the pointer. The app applies it without the script. |
| `press` | `Color` | No | The fill during a press. |
| `border` | `Color` | No | The color of the border. |
| `borderWidth` | `number` | No | The width of the border, in points. 1 unless set. |
| `radius` | `number` | No | The radius of the corners, in points. |
| `clip` | `boolean` | No | Cuts off what doesn't fit. |
| `opacity` | `number` | No | From 0 for invisible to 1 for solid. |
| `hoverGroup` | `boolean` | No | Has the nodes inside answer to the pointer together. |
| `scrollX` | `boolean` | No | Lets the user scroll to what doesn't fit in the width. |
| `scrollY` | `boolean` | No | Lets the user scroll to what doesn't fit in the height. |
| `onPress` | `() => unknown` | No | Makes the container a button. Give it a `label` unless it has text. |
| `disabled` | `boolean` | No | Ignores presses. |
| `cursor` | `"default" \| "pointer"` | No | The shape of the pointer over the container. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin), [`reveal`](#group.reveal), [`spoken`](#group.spoken), [`tooltip`](#group.tooltip)

### `box`

```ts wrap
box(props?: BoxProps | readonly Child[] | null, children?: readonly Child[]): View
```

A container that neither lines up nor stacks its children.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `pad` | `number` | No | The room inside the node: on every side, or on the sides that `px`, `py`, `pt`, `pr`, `pb`, and `pl` name. |
| `px` | `number` | No | The room on the left and on the right. |
| `py` | `number` | No | The room at the top and at the bottom. |
| `pt` | `number` | No | The room at the top. |
| `pr` | `number` | No | The room on the right. |
| `pb` | `number` | No | The room at the bottom. |
| `pl` | `number` | No | The room on the left. |
| `gap` | `number` | No | The room between the children. |
| `align` | `"start" \| "center" \| "end" \| "stretch"` | No | Places the children across the container. |
| `justify` | `"start" \| "center" \| "end" \| "between"` | No | Places the children along the container. |
| `center` | `boolean` | No | Centers the children both ways. |
| `wrap` | `boolean` | No | Continues on another line when the children don't fit. |
| `cols` | `number` | No | Lays the children out in this many columns of the same width. |
| `fill` | `Color` | No | The color of the background. |
| `hover` | `Color` | No | The fill under the pointer. The app applies it without the script. |
| `press` | `Color` | No | The fill during a press. |
| `border` | `Color` | No | The color of the border. |
| `borderWidth` | `number` | No | The width of the border, in points. 1 unless set. |
| `radius` | `number` | No | The radius of the corners, in points. |
| `clip` | `boolean` | No | Cuts off what doesn't fit. |
| `opacity` | `number` | No | From 0 for invisible to 1 for solid. |
| `hoverGroup` | `boolean` | No | Has the nodes inside answer to the pointer together. |
| `scrollX` | `boolean` | No | Lets the user scroll to what doesn't fit in the width. |
| `scrollY` | `boolean` | No | Lets the user scroll to what doesn't fit in the height. |
| `onPress` | `() => unknown` | No | Makes the container a button. Give it a `label` unless it has text. |
| `disabled` | `boolean` | No | Ignores presses. |
| `cursor` | `"default" \| "pointer"` | No | The shape of the pointer over the container. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin), [`reveal`](#group.reveal), [`spoken`](#group.spoken), [`tooltip`](#group.tooltip)

### `spacer`

```ts wrap
spacer(props?: BoxProps | null): View
```

Takes the room that is left in a `row` or a `col`.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `pad` | `number` | No | The room inside the node: on every side, or on the sides that `px`, `py`, `pt`, `pr`, `pb`, and `pl` name. |
| `px` | `number` | No | The room on the left and on the right. |
| `py` | `number` | No | The room at the top and at the bottom. |
| `pt` | `number` | No | The room at the top. |
| `pr` | `number` | No | The room on the right. |
| `pb` | `number` | No | The room at the bottom. |
| `pl` | `number` | No | The room on the left. |
| `gap` | `number` | No | The room between the children. |
| `align` | `"start" \| "center" \| "end" \| "stretch"` | No | Places the children across the container. |
| `justify` | `"start" \| "center" \| "end" \| "between"` | No | Places the children along the container. |
| `center` | `boolean` | No | Centers the children both ways. |
| `wrap` | `boolean` | No | Continues on another line when the children don't fit. |
| `cols` | `number` | No | Lays the children out in this many columns of the same width. |
| `fill` | `Color` | No | The color of the background. |
| `hover` | `Color` | No | The fill under the pointer. The app applies it without the script. |
| `press` | `Color` | No | The fill during a press. |
| `border` | `Color` | No | The color of the border. |
| `borderWidth` | `number` | No | The width of the border, in points. 1 unless set. |
| `radius` | `number` | No | The radius of the corners, in points. |
| `clip` | `boolean` | No | Cuts off what doesn't fit. |
| `opacity` | `number` | No | From 0 for invisible to 1 for solid. |
| `hoverGroup` | `boolean` | No | Has the nodes inside answer to the pointer together. |
| `scrollX` | `boolean` | No | Lets the user scroll to what doesn't fit in the width. |
| `scrollY` | `boolean` | No | Lets the user scroll to what doesn't fit in the height. |
| `onPress` | `() => unknown` | No | Makes the container a button. Give it a `label` unless it has text. |
| `disabled` | `boolean` | No | Ignores presses. |
| `cursor` | `"default" \| "pointer"` | No | The shape of the pointer over the container. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin), [`reveal`](#group.reveal), [`spoken`](#group.spoken), [`tooltip`](#group.tooltip)

### `text`

```ts wrap
text(content: string | number, props?: TextProps | null): View
```

A text in one style. The app cuts it after 200,000 characters.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `style` | `TextStyle` | No | `body-sm` unless set, as in the app's own rows. |
| `color` | `Color` | No | The color of the text. |
| `wrap` | `boolean` | No | Continues on another line when the text doesn't fit. |
| `truncate` | `boolean` | No | Ends the text with an ellipsis when it doesn't fit. |
| `maxLines` | `number` | No | The largest number of lines that the text takes. |
| `textAlign` | `"start" \| "center" \| "end"` | No | Places the lines in the width of the node. |
| `selectable` | `boolean` | No | Lets the user select the text. |
| `opacity` | `number` | No | From 0 for invisible to 1 for solid. |
| `hoverGroupColor` | `Color` | No | The color while the pointer is over the nearest `hoverGroup`. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin), [`reveal`](#group.reveal), [`spoken`](#group.spoken), [`tooltip`](#group.tooltip)

### `rich`

```ts wrap
rich(parts: readonly (string | number | RichPart)[], props?: TextProps | null): View
```

A text whose parts look different.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `style` | `TextStyle` | No | `body-sm` unless set, as in the app's own rows. |
| `color` | `Color` | No | The color of the text. |
| `wrap` | `boolean` | No | Continues on another line when the text doesn't fit. |
| `truncate` | `boolean` | No | Ends the text with an ellipsis when it doesn't fit. |
| `maxLines` | `number` | No | The largest number of lines that the text takes. |
| `textAlign` | `"start" \| "center" \| "end"` | No | Places the lines in the width of the node. |
| `selectable` | `boolean` | No | Lets the user select the text. |
| `opacity` | `number` | No | From 0 for invisible to 1 for solid. |
| `hoverGroupColor` | `Color` | No | The color while the pointer is over the nearest `hoverGroup`. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin), [`reveal`](#group.reveal), [`spoken`](#group.spoken), [`tooltip`](#group.tooltip)

### `each`

```ts wrap
each<T>(items: readonly T[], key: keyof T | ((item: T, index: number) => string | number), version: keyof T | ((item: T, index: number) => Version), draw: (item: T, index: number) => View): View[]
```

Draws a node for each item, and keeps the nodes whose `version` is the same. Use `virtualList` for more than 200 items.

### `virtualList`

```ts wrap
virtualList(props: ListProps): View
```

A list of any length, which draws only the rows on screen. A page that returns one keeps its header in place, and the list scrolls in the room below it, whatever its `h`, `maxH`, and `grow`.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `count` | `number` | Yes | The number of rows. |
| `estimatedRowHeight` | `number` | No | The height of a row before it was drawn. |
| `renderRow` | `(index: number) => View \| null` | Yes | Draws one row, after the card, the section, or the page itself. Read data before the list, because `data` can't be read here. |
| `rowKey` | `(index: number) => string \| number` | No | Tells a row from the others when they change places. |
| `version` | `Version` | No | Draws the rows again when it changes. New data and code of the script that ran do so without it. |
| `rowVersions` | `readonly Version[]` | No | The version of each row, so that only the rows that changed are drawn again. |
| `scrollToIndex` | `number` | No | Scrolls to this row when the number changes. The first row is 0. |
| `gap` | `number` | No | The room between the rows. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin), [`spoken`](#group.spoken)

### `icon`

```ts wrap
icon(name: Icon, props?: IconProps | null): View
```

An icon of the app.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `size` | `number` | No | 14 unless set. |
| `color` | `Color` | No | `text-muted` unless set. |
| `label` | `string` | No | What assistive technology reads. Without it, the icon is decoration. |

Shared properties: [`identity`](#group.identity), [`flex`](#group.flex), [`tooltip`](#group.tooltip)

### `pill`

```ts wrap
pill(label: string | number, props?: PillProps | null): View
```

A short label in a rounded frame.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `tone` | `Tone` | No | The color of the pill. |
| `icon` | `Icon` | No | The icon before the label. |
| `compact` | `boolean` | No | Makes the pill smaller. |
| `code` | `boolean` | No | For an identifier or a path. |

Shared properties: [`identity`](#group.identity), [`flex`](#group.flex), [`tooltip`](#group.tooltip)

### `status`

```ts wrap
status(state: RunState, props?: StatusProps | null): View
```

The pill that the app shows for the state of a run.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `label` | `string` | No | Text in place of the state's own. |

Shared properties: [`identity`](#group.identity), [`flex`](#group.flex), [`tooltip`](#group.tooltip)

### `heading`

```ts wrap
heading(title: string, props?: HeadingProps | null, children?: readonly Child[]): View
```

A heading inside a card, an inspector section, or a page, with its children at the end of the line.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `count` | `number` | No | A whole number in a pill after the title. |

Shared properties: [`identity`](#group.identity), [`flex`](#group.flex)

### `callout`

```ts wrap
callout(text: string, props?: CalloutProps | null, children?: readonly Child[]): View
```

A notice in a frame. Its children are the buttons.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `title` | `string` | No | A heading over the text. |
| `tone` | `Tone` | No | The color of the notice. `neutral` unless set. |

Shared properties: [`identity`](#group.identity), [`flex`](#group.flex)

### `empty`

```ts wrap
empty(message: string, props?: EmptyProps | null): View
```

The line that the app shows in place of an empty list.

Shared properties: [`identity`](#group.identity), [`flex`](#group.flex)

### `button`

```ts wrap
button(label: string, props: ButtonProps): View
```

A button. The card, the section, or the page is drawn again right after a press.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `onPress` | `() => unknown` | Yes | Runs when the user presses the button. |
| `icon` | `Icon` | No | The icon before the label. |
| `variant` | `ButtonVariant` | No | `neutral` unless set. |

Shared properties: [`identity`](#group.identity), [`flex`](#group.flex), [`control`](#group.control), [`tooltip`](#group.tooltip)

### `iconButton`

```ts wrap
iconButton(icon: Icon, props: IconButtonProps): View
```

A button that shows only an icon.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `label` | `string` | Yes | What assistive technology reads, and the tooltip. |
| `onPress` | `() => unknown` | Yes | Runs when the user presses the button. |
| `variant` | `ButtonVariant` | No | `ghost` unless set. |

Shared properties: [`identity`](#group.identity), [`flex`](#group.flex), [`control`](#group.control)

### `link`

```ts wrap
link(label: string, props: LinkProps): View
```

A text to press, with either `href` or `onPress`.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `href` | `string` | No | An `http` or `https` address, which opens in the browser. |
| `onPress` | `() => unknown` | No | Runs in place of `href`. |
| `icon` | `Icon` | No | The icon before the label. |

Shared properties: [`identity`](#group.identity), [`flex`](#group.flex), [`tooltip`](#group.tooltip)

### `table`

```ts wrap
table(props: TableProps): View
```

A table with a header row, as the app has them. It scrolls sideways when its columns need more width than it has, and up and down when it's higher than `h` or `maxH`. For more than 200 rows, use `virtualList`.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `columns` | `readonly TableColumn[]` | Yes | The columns, from left to right. |
| `rows` | `readonly TableRow[]` | Yes | The rows, from top to bottom. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin)

### `markdown`

```ts wrap
markdown(text: string, props?: MarkdownProps | null): View
```

A text in Markdown, drawn as the app draws the report of an agent. A link opens in the browser, or in the app when it leads to a page of the instance. HTML shows as text. The text scrolls when it's higher than `h` or `maxH`. The app cuts it after 200,000 characters.

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin)

### `code`

```ts wrap
code(text: string, props?: CodeProps | null): View
```

Lines of code with their numbers. They scroll when they're higher than `h` or `maxH`, or than 384 points without these. The app cuts the text after 200,000 characters.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `language` | `string` | No | The language that colors the code, such as `rust`, `ts`, or `json`. Without it, or with one that the app doesn't know, the code has one color. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin)

### `diff`

```ts wrap
diff(patch: string, props?: DiffProps | null): View
```

The changes in a unified diff, such as the output of `git diff`. The names of the files set the colors of the code. A text without a hunk shows as `code`. The lines scroll when they're higher than `h` or `maxH`, or than 384 points without these. The app cuts the text after 200,000 characters.

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin)

### `meter`

```ts wrap
meter(props: MeterProps): View
```

How much of a whole is in use, such as the slots of a worker. Whole numbers up to a `max` of 24 show as one bar for each unit, and others as a single bar with the share filled.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `value` | `number` | Yes | How much is in use. More than `max` fills the meter. |
| `max` | `number` | Yes | How much there is. The meter is empty when it's 0. |
| `label` | `string` | No | What assistive technology reads, such as `2 of 6 slots`. The two numbers unless set. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin)

### `sparkline`

```ts wrap
sparkline(values: readonly number[], props?: ChartProps | null): View
```

A line from the first number to the last, between the lowest and the highest. Without a number, it draws nothing. It has at most 500 values.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `color` | `Color` | No | The color of the line or the bars. `accent` unless set. |
| `label` | `string` | No | What assistive technology reads. Without it, the chart is hidden from it. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin)

### `bars`

```ts wrap
bars(values: readonly number[], props?: ChartProps | null): View
```

A bar for each number, from zero to the highest. A number below zero counts as zero. Without a number, it draws nothing. It has at most 100 values.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `color` | `Color` | No | The color of the line or the bars. `accent` unless set. |
| `label` | `string` | No | What assistive technology reads. Without it, the chart is hidden from it. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin)

### `elapsed`

```ts wrap
elapsed(since: number | string, props?: ElapsedProps | null): View
```

The time since `since`, such as `25s` or `1 h 4 min`. The app counts on without a call into the script. `since` is a number of milliseconds since 1970, such as `Date.now()`, or an ISO 8601 time, such as the `startedAt` of a run. A time in the future shows `0s`.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `until` | `number \| string \| null` | No | The end, in the formats of `since`. With it, the node shows the time between the two and doesn't count. |

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin)

### `relativeTime`

```ts wrap
relativeTime(at: number | string, props?: RelativeTimeProps | null): View
```

The age of `at`, such as `5m ago`. The app keeps it current without a call into the script. From 30 days on, it's a date. `at` is a number of milliseconds since 1970 or an ISO 8601 time. A time in the future shows `just now`.

Shared properties: [`identity`](#group.identity), [`size`](#group.size), [`flex`](#group.flex), [`margin`](#group.margin)

### `switch`

```ts wrap
switch(state: SwitchState, props: SwitchProps): View
```

A switch with its label, which shows and changes a value of `state`. The key of the state is also the key of the node. Two switches with the same state always show the same. The app leaves out a switch that has too many nodes around it. When one of them is a `table`, six more fit on a card, eight on a page, and one in an inspector section, in the cell and around the table together. This counts `row`, `col`, and `box` nodes. A `heading` counts as two of them, and a `callout` as three.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `label` | `string` | Yes | The text before the switch, which assistive technology reads too. |
| `disabled` | `boolean` | No | Shows the switch as unavailable, and ignores presses. The script can still change the value. |
| `onChange` | `(on: boolean) => unknown` | No | Runs after the user moves the switch. The state has the new value already. |

Shared properties: [`flex`](#group.flex), [`margin`](#group.margin)

## Shared properties

### <a id="group.control"></a>`control` properties

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `size` | `"small" \| "regular"` | No | `regular` unless set. |
| `disabled` | `boolean` | No | Shows the button as unavailable, and ignores presses. |

### <a id="group.flex"></a>`flex` properties

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `grow` | `number` | No | The share of the room that is left in the container. |
| `shrink` | `boolean` | No | Lets the node get narrower than its content. |

### <a id="group.identity"></a>`identity` properties

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `key` | `string \| number` | No | Tells this node from its siblings when they change places. |

### <a id="group.margin"></a>`margin` properties

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `m` | `number` | No | The room around the node: on every side, or on the sides that `mx`, `my`, `mt`, `mr`, `mb`, and `ml` name. |
| `mx` | `number` | No | The room on the left and on the right. |
| `my` | `number` | No | The room at the top and at the bottom. |
| `mt` | `number` | No | The room at the top. |
| `mr` | `number` | No | The room on the right. |
| `mb` | `number` | No | The room at the bottom. |
| `ml` | `number` | No | The room on the left. |

### <a id="group.reveal"></a>`reveal` properties

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `revealOnHover` | `boolean` | No | Shows the node only while the pointer is over the nearest `hoverGroup`. |

### <a id="group.size"></a>`size` properties

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `w` | `Size` | No | The width. |
| `h` | `Size` | No | The height. |
| `minW` | `number` | No | The smallest width, in points. |
| `minH` | `number` | No | The smallest height, in points. |
| `maxW` | `number` | No | The largest width, in points. |
| `maxH` | `number` | No | The largest height, in points. |

### <a id="group.spoken"></a>`spoken` properties

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `role` | `Role` | No | What the node is to assistive technology. |
| `label` | `string` | No | What assistive technology reads. |

### <a id="group.tooltip"></a>`tooltip` properties

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `help` | `string` | No | The tooltip. |

## Types

### `View`

A node, which the functions of `@usine/desktop/ui` return while a card, an inspector section, or a page is drawn.

```ts wrap
type View = { readonly __view: never };
```

### `Child`

```ts wrap
type Child = View | null | undefined | boolean | readonly Child[];
```

### `Version`

What a row shows. The app draws the row again when this changes.

```ts wrap
type Version = string | number | boolean | null | undefined | readonly Version[];
```

### `Size`

Points, all the room of the container, or a share of it.

```ts wrap
type Size = number | "full" | `${number}%`;
```

### `Color`

A color of the theme that the user chose.

```ts wrap
type Color =
  | "sunken"
  | "panel"
  | "canvas"
  | "surface"
  | "surface-hover"
  | "surface-active"
  | "text"
  | "text-secondary"
  | "text-muted"
  | "text-faint"
  | "ink-on-accent"
  | "accent"
  | "info"
  | "run-active"
  | "run-waiting"
  | "needs-you"
  | "run-failed"
  | "run-succeeded"
  | "run-canceled"
  | "warning"
  | "border-subtle"
  | "border-input"
  | "border-strong"
  | "border-overlay"
  | "hover-subtle"
  | "hover-strong"
  | "overlay-scrim"
  | "shadow"
  | "note-fill"
  | "brand-tile-bg"
  | "chart-series-1"
  | "chart-series-2"
  | "chart-series-3"
  | "chart-series-4"
  | "chart-series-5"
  | "chart-series-6";
```

### `TextStyle`

A text style of the app.

```ts wrap
type TextStyle =
  | "heading-xl"
  | "heading-lg"
  | "document"
  | "body"
  | "body-medium"
  | "body-sm"
  | "ui"
  | "ui-medium"
  | "small"
  | "small-medium"
  | "mono-md"
  | "mono-sm"
  | "mono-table"
  | "tabular-sm"
  | "tabular-ui";
```

### `Role`

What a node is to assistive technology.

```ts wrap
type Role =
  | "alert"
  | "article"
  | "blockquote"
  | "button"
  | "cell"
  | "code"
  | "columnheader"
  | "figure"
  | "grid"
  | "gridcell"
  | "group"
  | "heading"
  | "image"
  | "link"
  | "list"
  | "listitem"
  | "note"
  | "paragraph"
  | "region"
  | "row"
  | "rowheader"
  | "separator"
  | "status"
  | "table"
  | "text";
```

### `RichPart`

Part of a text with a look of its own.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `text` | `string \| number` | Yes | What the part says. |
| `color` | `Color` | No | The color of the part. |
| `bold` | `boolean` | No | Makes the part bold. |
| `italic` | `boolean` | No | Makes the part italic. |
| `underline` | `boolean` | No | Draws a line under the part. |
| `strike` | `boolean` | No | Draws a line through the part. |
| `mono` | `boolean` | No | Uses the font for code. |

### `ButtonVariant`

```ts wrap
type ButtonVariant =
  | "neutral"
  | "primary"
  | "ghost"
  | "danger";
```

### `TableColumn`

A column of a `table`. Without `w` and `grow`, it shares the room that is left equally with the other columns that grow.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `title` | `string` | Yes | The text in the header row. |
| `w` | `number` | No | The width, in points. With `grow`, the smallest width, which is 96 unless set. |
| `grow` | `number` | No | The share of the room that the other columns leave. |
| `align` | `"start" \| "center" \| "end"` | No | Places the title and the cells in the width of the column. `start` unless set. |

### `TableRow`

A row of a `table`.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `cells` | `readonly TableCell[]` | Yes | A cell for each column, from left to right. A row can have fewer cells than columns, but not more. |
| `onPress` | `() => unknown` | No | Makes the row a button, which the app highlights under the pointer. |

### `TableCell`

A text, which ends with an ellipsis when it doesn't fit, or a node. `null`, `undefined`, and `false` leave the cell empty.

```ts wrap
type TableCell = string | number | View | null | undefined | false;
```
