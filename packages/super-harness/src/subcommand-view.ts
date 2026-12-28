import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	fuzzyFilter,
	Input,
	type Keybinding,
	type KeybindingsManager,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { iconPrefix } from "./icons.ts";
import { type SubAction, subcommands } from "./subcommand-actions.ts";

/** Only intercept bare interactive commands. Typed arguments always reach their original handler. */
export function withSubcommandMenus(
	api: ExtensionAPI,
	status: (name: string, ctx: ExtensionCommandContext) => string[],
): ExtensionAPI {
	return {
		...api,
		registerCommand(name, command) {
			const actions = subcommands.get(name);
			if (!actions) return api.registerCommand(name, command);
			api.registerCommand(name, {
				...command,
				async handler(args, ctx) {
					if (args.trim() || ctx.mode !== "tui" || !ctx.hasUI) return command.handler(args, ctx);
					const selected = await chooseSubcommand(ctx, `/${name}`, actions, status(name, ctx));
					if (selected !== undefined) await command.handler(selected, ctx);
				},
			});
		},
	};
}

type Choice = Exclude<SubAction, { kind: "group" }>;

/** Collect arguments without dispatching the command. Only undefined means cancellation. */
export async function chooseSubcommand(
	ctx: ExtensionCommandContext,
	title: string,
	actions: readonly SubAction[],
	status: readonly string[] = [],
): Promise<string | undefined> {
	const action = await ctx.ui.custom<Choice | undefined>((tui, theme, kb, done) => {
		const path = [menuLevel(title, actions)];
		const hints = navigationHints(kb);

		return {
			capturesViewportInput: true,
			invalidate() {},
			handleInput(data) {
				const level = path[path.length - 1];
				const { items, index, filter } = level;
				const confirm = kb.matches(data, "tui.select.confirm");
				if (kb.matches(data, "tui.select.cancel") || kb.matches(data, "tui.editor.cursorLeft")) {
					if (path.length === 1) return done(undefined);
					path.pop();
				} else if (kb.matches(data, "tui.select.up")) {
					level.index = index === 0 ? Math.max(0, items.length - 1) : index - 1;
				} else if (kb.matches(data, "tui.select.down")) {
					level.index = index + 1 < items.length ? index + 1 : 0;
				} else if (confirm || kb.matches(data, "tui.editor.cursorRight")) {
					const item = items[index];
					if (!item) return;
					if (item.kind === "group") path.push(menuLevel(item.label, item.children));
					else if (confirm) return done(item);
				} else {
					const before = filter.getValue();
					filter.handleInput(data);
					if (filter.getValue() !== before) {
						level.items = fuzzyFilter(level.actions, filter.getValue(), (item) => item.label);
						level.index = 0;
					}
				}
				tui.requestRender();
			},
			render(width) {
				const { items, index, filter, label } = path[path.length - 1];
				const count = `${items.length ? index + 1 : 0}/${items.length}`;
				const trail = iconPrefix(title.slice(1)) + path.map((level) => level.label).join(" / ");
				const room = width - count.length - 6;
				const heading = truncateToWidth(`  ${visibleWidth(trail) <= room ? trail : label}`, width, "…");
				const gap = width - visibleWidth(heading) - count.length - 2;
				const lines = [
					theme.fg("accent", heading) + (gap > 0 ? theme.fg("dim", ` ${"─".repeat(gap)} ${count}`) : ""),
				];
				for (const line of status) lines.push(theme.fg("muted", truncateToWidth(`  ${line}`, width, "…")));
				if (filter.getValue()) lines.push(...filter.render(width));

				const size = Math.max(1, Math.min(10, tui.terminal.rows - lines.length - 3));
				const start = Math.max(0, Math.min(index - Math.floor(size / 2), items.length - size));
				for (let i = start; i < Math.min(start + size, items.length); i++) {
					const item = items[i];
					const suffix = item.kind === "group" ? "  ›" : item.kind === "input" ? "…" : "";
					const row = truncateToWidth(`${i === index ? "›" : " "} ${item.label}${suffix}`, width, "…");
					lines.push(i === index ? theme.fg("accent", row) : row);
				}
				if (!items.length) lines.push(theme.fg("muted", truncateToWidth("  No matches", width, "…")));
				const hint = hints.find((text) => visibleWidth(text) <= width) ?? truncateToWidth(hints[2], width, "");
				lines.push(theme.fg("dim", "─".repeat(width)), theme.fg("muted", hint));
				return lines;
			},
		};
	});

	if (!action) return undefined;
	let args: string;
	if (action.kind === "input") {
		const value = (await ctx.ui.input(action.prompt))?.trim();
		if (!value) return undefined;
		if (action.validate && !action.validate(value)) {
			ctx.ui.notify(`Invalid input: ${action.prompt}. No action taken.`, "warning");
			return undefined;
		}
		args = action.prefix + value;
	} else {
		args = action.args;
	}
	if (action.confirm !== undefined && !(await ctx.ui.confirm(action.label, action.confirm))) return undefined;
	return args;
}

const keyLabels = new Map<string, string>([
	["up", "↑"],
	["down", "↓"],
	["left", "←"],
	["right", "→"],
	["escape", "Esc"],
	["enter", "Enter"],
]);

function navigationHints(kb: KeybindingsManager): string[] {
	const key = (binding: Keybinding) => {
		const name = kb.getKeys(binding)[0];
		return keyLabels.get(name) ?? name ?? "";
	};
	const move = `${key("tui.select.up")}/${key("tui.select.down")}`;
	const open = key("tui.editor.cursorRight");
	const select = key("tui.select.confirm");
	const back = `${key("tui.editor.cursorLeft")}/${key("tui.select.cancel")}`;
	return [
		`  ${move} Navigate   ${open} Open   ${select} Select   ${back} Back   Type to filter`,
		`  ${move} Move   ${select} Select   ${back} Back`,
		`  ${move}  ${select}  ${back}`,
	];
}

function menuLevel(label: string, children: readonly SubAction[]) {
	const actions = [...children];
	return { label, actions, items: actions, index: 0, filter: new Input({ prompt: "  Filter  " }) };
}
