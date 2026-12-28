import type { Component } from "@earendil-works/pi-tui";

/** Centers idle startup content in the empty transcript and hides it once the session has output. */
export class IdleSplash implements Component {
	private readonly content: Component;
	private readonly viewportHeight: () => number;
	private readonly visible: () => boolean;

	constructor(content: Component, viewportHeight: () => number, visible: () => boolean) {
		this.content = content;
		this.viewportHeight = viewportHeight;
		this.visible = visible;
	}

	invalidate(): void {
		this.content.invalidate();
	}

	render(width: number): readonly string[] {
		if (!this.visible()) return [];
		const lines = this.content.render(width);
		const height = this.viewportHeight();
		if (height <= lines.length) return lines;
		const top = Math.floor((height - lines.length) / 2);
		const bottom = height - lines.length - top;
		return [...Array<string>(top).fill(""), ...lines, ...Array<string>(bottom).fill("")];
	}
}
