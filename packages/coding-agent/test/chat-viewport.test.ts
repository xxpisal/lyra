import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";

describe("chat viewport", () => {
	test("keeps status directly above the editor without adding dock rows, with or without a widget", () => {
		const widgetsAbove = new Container();
		widgetsAbove.addChild(new Spacer(1));
		const { root } = createChatViewport({
			document: new Text("chat", 0, 0),
			pendingMessages: new Container(),
			widgetsAbove,
			status: new Text("working", 0, 0),
			editor: new Text("top\ninput\nbottom", 0, 0),
			footer: new Text("footer", 0, 0),
		});
		const rows = () => root.render(80).map((line) => line.trimEnd());

		expect(rows()).toEqual(["chat", "", "working", "top", "input", "bottom", "footer"]);
		widgetsAbove.addChild(new Text("widget", 0, 0));
		expect(rows()).toEqual(["chat", "", "widget", "working", "top", "input", "bottom", "footer"]);
	});

	test("defaults the transcript scrollbar to auto and accepts overrides", () => {
		const automatic = createChatViewport({
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
		});
		const hidden = createChatViewport({
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
			scrollbar: "hidden",
		});

		expect(automatic.transcript.scrollbar).toBe("auto");
		expect(hidden.transcript.scrollbar).toBe("hidden");
	});
});
