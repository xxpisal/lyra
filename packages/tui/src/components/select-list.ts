import { getKeybindings, getSelectPageIndex } from "../keybindings.ts";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "../tui.ts";
import { truncateToWidth, visibleWidth } from "../utils.ts";

const DEFAULT_PRIMARY_COLUMN_WIDTH = 32;
const PRIMARY_COLUMN_GAP = 2;
const MIN_DESCRIPTION_WIDTH = 10;

const normalizeToSingleLine = (text: string): string => text.replace(/[\r\n]+/g, " ").trim();
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max));

export interface SelectItem {
	value: string;
	label: string;
	description?: string;
	/** Nonselectable heading above each visible run of items in this group. */
	group?: string;
	/** Extend the heading with a thin rule to the right edge. */
	groupDivider?: boolean;
	/** Opt the list into browsing one contiguous group at a time. */
	categoryNavigation?: boolean;
	/** Customize one display line without replacing list navigation or hit testing. */
	renderRow?: (context: {
		label: string;
		description?: string;
		isSelected: boolean;
		width: number;
		primaryColumnWidth: number;
		theme: SelectListTheme;
	}) => string;
}

export interface SelectListTheme {
	selectedPrefix: (text: string) => string;
	selectedText: (text: string) => string;
	description: (text: string) => string;
	scrollInfo: (text: string) => string;
	noMatch: (text: string) => string;
}

export interface SelectListTruncatePrimaryContext {
	text: string;
	maxWidth: number;
	columnWidth: number;
	item: SelectItem;
	isSelected: boolean;
}

export interface SelectListLayoutOptions {
	minPrimaryColumnWidth?: number;
	maxPrimaryColumnWidth?: number;
	truncatePrimary?: (context: SelectListTruncatePrimaryContext) => string;
}

function getCategoryStarts(items: SelectItem[]): number[] {
	const starts: number[] = [];
	for (const [index, item] of items.entries()) {
		if (!item.categoryNavigation || !item.group) return [];
		if (item.group !== items[index - 1]?.group) starts.push(index);
	}
	return starts;
}

export class SelectList implements Component {
	readonly capturesViewportInput: boolean = true;
	private items: SelectItem[] = [];
	private filteredItems: SelectItem[] = [];
	private selectedIndex: number = 0;
	private categoryStarts: number[];
	private mousePress?: { row: number; index: number };
	private maxVisible: number = 5;
	private theme: SelectListTheme;
	private layout: SelectListLayoutOptions;

	public onSelect?: (item: SelectItem) => void;
	public onCancel?: () => void;
	public onSelectionChange?: (item: SelectItem) => void;

	constructor(items: SelectItem[], maxVisible: number, theme: SelectListTheme, layout: SelectListLayoutOptions = {}) {
		this.items = items;
		this.filteredItems = items;
		this.categoryStarts = getCategoryStarts(items);
		this.maxVisible = maxVisible;
		this.theme = theme;
		this.layout = layout;
	}

	setFilter(filter: string): void {
		this.mousePress = undefined;
		this.filteredItems = this.items.filter((item) => item.value.toLowerCase().startsWith(filter.toLowerCase()));
		this.categoryStarts = filter ? [] : getCategoryStarts(this.items);
		this.selectedIndex = 0;
	}

	setSelectedIndex(index: number): void {
		this.selectedIndex = Math.max(0, Math.min(index, this.filteredItems.length - 1));
	}

	/** Jump to the first item of the adjacent category, wrapping at either end. */
	moveCategory(direction: -1 | 1): boolean {
		const count = this.categoryStarts.length;
		if (!count) return false;
		const { category } = this.selectionBounds();
		this.mousePress = undefined;
		this.selectedIndex = this.categoryStarts[(category + direction + count) % count];
		this.notifySelectionChange();
		return true;
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(width: number): string[] {
		const lines: string[] = [];

		// If no items match filter, show message
		if (this.filteredItems.length === 0) {
			lines.push(this.theme.noMatch("  No matching commands"));
			return lines;
		}

		const primaryColumnWidth = this.getPrimaryColumnWidth();

		const bounds = this.selectionBounds();
		const { startIndex, endIndex } = this.getVisibleRange(bounds);

		// Render visible items
		for (let i = startIndex; i < endIndex; i++) {
			const item = this.filteredItems[i];
			if (!item) continue;

			const group = this.getGroupHeading(i, startIndex);
			if (group && bounds.category >= 0) {
				lines.push(this.renderCategoryHeading(group, bounds.category, width));
			} else if (group) {
				const title = truncateToWidth(`  ${normalizeToSingleLine(group)}`, width, "…");
				const remaining = item.groupDivider ? width - visibleWidth(title) : 0;
				lines.push(this.theme.description(remaining > 1 ? `${title} ${"─".repeat(remaining - 1)}` : title));
			}
			const isSelected = i === this.selectedIndex;
			const descriptionSingleLine = item.description ? normalizeToSingleLine(item.description) : undefined;
			lines.push(this.renderItem(item, isSelected, width, descriptionSingleLine, primaryColumnWidth));
		}

		// Add scroll indicators if needed
		if (bounds.category >= 0) {
			lines.push(this.renderCategoryFooter(bounds.start, bounds.end, width));
		} else if (startIndex > 0 || endIndex < this.filteredItems.length) {
			const scrollText = `  (${this.selectedIndex + 1}/${this.filteredItems.length})`;
			// Truncate if too long for terminal
			lines.push(this.theme.scrollInfo(truncateToWidth(scrollText, width - 2, "")));
		}

		return lines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.filteredItems.length === 0) return undefined;
		if (event.type === "wheel" && event.wheelDelta) {
			const delta = event.wheelDelta < 0 ? -1 : 1;
			const previousIndex = this.selectedIndex;
			const { start, end } = this.selectionBounds();
			this.selectedIndex = clamp(this.selectedIndex + delta, start, end - 1);
			if (this.selectedIndex !== previousIndex) this.notifySelectionChange();
			return { handled: true, render: this.selectedIndex !== previousIndex };
		}
		// Hover must not change selection: the visible range is centered on it.
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
		// A press can recenter the list so the same cell becomes a heading or falls below the items.
		const press = this.mousePress;
		this.mousePress = undefined;
		const itemIndex =
			event.type === "click" && press?.row === event.y ? press.index : this.getItemIndexAtRow(event.y);
		if (itemIndex === undefined) return undefined;

		if (event.type === "press") this.mousePress = { row: event.y, index: itemIndex };
		if (this.selectedIndex !== itemIndex) {
			this.selectedIndex = itemIndex;
			this.notifySelectionChange();
		}
		if (event.type === "press") return { handled: true, focus: true };
		this.onSelect?.(this.filteredItems[itemIndex]);
		return { handled: true };
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		const { start, end } = this.selectionBounds();
		const pageIndex = getSelectPageIndex(kb, keyData, this.selectedIndex - start, end - start, this.maxVisible);
		// Up arrow - wrap to bottom when at top
		if (kb.matches(keyData, "tui.select.up")) {
			this.selectedIndex = this.selectedIndex === start ? end - 1 : this.selectedIndex - 1;
			this.notifySelectionChange();
		}
		// Down arrow - wrap to top when at bottom
		else if (kb.matches(keyData, "tui.select.down")) {
			this.selectedIndex = this.selectedIndex === end - 1 ? start : this.selectedIndex + 1;
			this.notifySelectionChange();
		}
		// Page up/down - move by one visible page, clamped to the list bounds
		else if (pageIndex !== undefined) {
			if (this.filteredItems.length === 0 || start + pageIndex === this.selectedIndex) return;
			this.selectedIndex = start + pageIndex;
			this.notifySelectionChange();
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm")) {
			const selectedItem = this.filteredItems[this.selectedIndex];
			if (selectedItem && this.onSelect) {
				this.onSelect(selectedItem);
			}
		}
		// Escape or Ctrl+C
		else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.onCancel) {
				this.onCancel();
			}
		}
	}

	private selectionBounds() {
		const category = this.categoryStarts.findLastIndex((start) => start <= this.selectedIndex);
		return {
			category,
			start: this.categoryStarts[category] ?? 0,
			end: this.categoryStarts[category + 1] ?? this.filteredItems.length,
		};
	}

	private getVisibleRange({ start, end } = this.selectionBounds()) {
		const startIndex = clamp(this.selectedIndex - Math.floor(this.maxVisible / 2), start, end - this.maxVisible);
		return { startIndex, endIndex: Math.min(startIndex + this.maxVisible, end) };
	}

	private renderCategoryHeading(group: string, category: number, width: number): string {
		const current = String(category + 1).padStart(2, "0");
		const total = String(this.categoryStarts.length).padStart(2, "0");
		const counter = `${current}/${total}`;
		if (width < counter.length + 6) return this.theme.description(truncateToWidth(counter, width, ""));
		const title = truncateToWidth(`  ${normalizeToSingleLine(group)}`, width - counter.length - 3, "…");
		const rule = "─".repeat(width - visibleWidth(title) - counter.length - 2);
		return this.theme.selectedText(title) + this.theme.description(` ${rule} ${counter}`);
	}

	private renderCategoryFooter(start: number, end: number, width: number): string {
		const position = `${this.selectedIndex - start + 1}/${end - start}`;
		const hints = [
			"  ↑↓ Navigate  ←→ Category  Enter Select  Esc Back",
			"  ↑↓ Move  ←→ Category  Enter  Esc",
			"  ↑↓  ←→ Category",
			"↑↓ ←→",
		];
		const available = width - position.length;
		const hint = hints.find((text) => visibleWidth(text) + 2 <= available) ?? "";
		const gap = " ".repeat(Math.max(0, available - visibleWidth(hint)));
		return this.theme.scrollInfo(hint + gap + truncateToWidth(position, width, ""));
	}

	private getGroupHeading(index: number, startIndex: number): string | undefined {
		const group = this.filteredItems[index].group;
		return index === startIndex || group !== this.filteredItems[index - 1].group ? group : undefined;
	}

	private getItemIndexAtRow(row: number): number | undefined {
		const { startIndex, endIndex } = this.getVisibleRange();
		let y = 0;
		for (let i = startIndex; i < endIndex; i++) {
			if (this.getGroupHeading(i, startIndex)) y++;
			if (y === row) return i;
			y++;
		}
		return undefined;
	}

	private renderItem(
		item: SelectItem,
		isSelected: boolean,
		width: number,
		descriptionSingleLine: string | undefined,
		primaryColumnWidth: number,
	): string {
		if (item.renderRow) {
			return item.renderRow({
				label: this.getDisplayValue(item),
				description: descriptionSingleLine,
				isSelected,
				width,
				primaryColumnWidth,
				theme: this.theme,
			});
		}

		const prefix = isSelected ? "→ " : "  ";
		const prefixWidth = visibleWidth(prefix);
		if (prefixWidth > width) return truncateToWidth(prefix, width, "");

		if (descriptionSingleLine && width > 40) {
			const effectivePrimaryColumnWidth = Math.max(1, Math.min(primaryColumnWidth, width - prefixWidth - 4));
			const maxPrimaryWidth = Math.max(1, effectivePrimaryColumnWidth - PRIMARY_COLUMN_GAP);
			const truncatedValue = this.truncatePrimary(item, isSelected, maxPrimaryWidth, effectivePrimaryColumnWidth);
			const truncatedValueWidth = visibleWidth(truncatedValue);
			const spacing = " ".repeat(Math.max(1, effectivePrimaryColumnWidth - truncatedValueWidth));
			const descriptionStart = prefixWidth + truncatedValueWidth + spacing.length;
			const remainingWidth = width - descriptionStart - 2; // -2 for safety

			if (remainingWidth > MIN_DESCRIPTION_WIDTH) {
				const truncatedDesc = truncateToWidth(descriptionSingleLine, remainingWidth, "");
				if (isSelected) {
					return this.theme.selectedText(`${prefix}${truncatedValue}${spacing}${truncatedDesc}`);
				}

				const descText = this.theme.description(spacing + truncatedDesc);
				return prefix + truncatedValue + descText;
			}
		}

		const maxWidth = width - prefixWidth - 2;
		const truncatedValue = this.truncatePrimary(item, isSelected, maxWidth, maxWidth);
		if (isSelected) {
			return this.theme.selectedText(`${prefix}${truncatedValue}`);
		}

		return prefix + truncatedValue;
	}

	private getPrimaryColumnWidth(): number {
		const { min, max } = this.getPrimaryColumnBounds();
		const widestPrimary = this.filteredItems.reduce((widest, item) => {
			return Math.max(widest, visibleWidth(this.getDisplayValue(item)) + PRIMARY_COLUMN_GAP);
		}, 0);

		return clamp(widestPrimary, min, max);
	}

	private getPrimaryColumnBounds(): { min: number; max: number } {
		const rawMin =
			this.layout.minPrimaryColumnWidth ?? this.layout.maxPrimaryColumnWidth ?? DEFAULT_PRIMARY_COLUMN_WIDTH;
		const rawMax =
			this.layout.maxPrimaryColumnWidth ?? this.layout.minPrimaryColumnWidth ?? DEFAULT_PRIMARY_COLUMN_WIDTH;

		return {
			min: Math.max(1, Math.min(rawMin, rawMax)),
			max: Math.max(1, Math.max(rawMin, rawMax)),
		};
	}

	private truncatePrimary(item: SelectItem, isSelected: boolean, maxWidth: number, columnWidth: number): string {
		const displayValue = this.getDisplayValue(item);
		const truncatedValue = this.layout.truncatePrimary
			? this.layout.truncatePrimary({
					text: displayValue,
					maxWidth,
					columnWidth,
					item,
					isSelected,
				})
			: truncateToWidth(displayValue, maxWidth, "");

		return truncateToWidth(truncatedValue, maxWidth, "");
	}

	private getDisplayValue(item: SelectItem): string {
		return item.label || item.value;
	}

	private notifySelectionChange(): void {
		const selectedItem = this.filteredItems[this.selectedIndex];
		if (selectedItem && this.onSelectionChange) {
			this.onSelectionChange(selectedItem);
		}
	}

	getSelectedItem(): SelectItem | null {
		const item = this.filteredItems[this.selectedIndex];
		return item || null;
	}
}
