import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

describe("Editor history transfer", () => {
	it("exports newest first and cannot be changed through the returned array", () => {
		const editor = new Editor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme);
		editor.addToHistory("older prompt");
		editor.addToHistory("newer prompt");
		const history = editor.getHistory();
		assert.deepEqual(history, ["newer prompt", "older prompt"]);
		history.length = 0;
		assert.deepEqual(editor.getHistory(), ["newer prompt", "older prompt"]);
	});

	it("replaces existing history exactly without mutating the supplied snapshot", () => {
		const editor = new Editor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme);
		editor.addToHistory("stale default entry");
		const snapshot = ["newest", "older", "newest"];
		editor.setHistory(snapshot);
		snapshot.length = 0;
		assert.deepEqual(editor.getHistory(), ["newest", "older", "newest"]);
		editor.setHistory(Array.from({ length: 105 }, (_, i) => `history ${i}`));
		assert.equal(editor.getHistory().length, 100);
		editor.handleInput("\x1b[A");
		assert.equal(editor.getText(), "history 0");
	});

	it("replays into a new editor without changing order, draft, or Up-arrow behavior", () => {
		const original = new Editor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme);
		for (let i = 0; i < 105; i++) original.addToHistory(`prompt ${i}`);
		assert.equal(original.getHistory().length, 100);
		const replacement = new Editor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme);
		for (const text of original.getHistory().reverse()) replacement.addToHistory(text);
		assert.deepEqual(replacement.getHistory(), original.getHistory());
		replacement.handleInput("\x1b[A");
		assert.equal(replacement.getText(), "prompt 104");
		replacement.handleInput("\x1b[A");
		assert.equal(replacement.getText(), "prompt 103");
	});
});
