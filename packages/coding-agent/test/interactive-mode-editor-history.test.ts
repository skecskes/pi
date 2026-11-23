// Exercise history transfer through real extension reload and runtime session replacement.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import type { ExtensionFactory } from "../src/index.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

// Startup must stay offline: these optional helpers normally discover/download tools.
vi.mock("../src/utils/tools-manager.ts", () => ({ ensureTool: async () => undefined }));
vi.mock("../src/utils/image-convert.ts", () => ({ ensurePngTranscoder: () => {} }));
vi.mock("../src/utils/syntax-highlight.ts", () => ({ loadAllHighlightLanguages: async () => {} }));

describe("InteractiveMode editor history across fresh extension instances", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		while (cleanups.length) await cleanups.pop()?.();
	});

	async function createRuntime(extraExtension?: ExtensionFactory) {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-editor-history-"));
		writeFileSync(
			join(tempDir, "settings.json"),
			JSON.stringify({ quietStartup: true, theme: "dark", enableInstallTelemetry: false }),
		);
		const faux = registerFauxProvider();
		faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(tempDir, "models.json"),
			modelsStore: new InMemoryCodingAgentModelsStore(),
		});
		const editors: CustomEditor[] = [];
		const instances: object[] = [];
		const extension: ExtensionFactory = (pi) => {
			// This state is deliberately fresh on every factory invocation. No closure-local history survives.
			const instance = {};
			extraExtension?.(pi);
			pi.registerProvider(faux.getModel().provider, {
				baseUrl: faux.getModel().baseUrl,
				apiKey: "faux-key",
				api: faux.api,
				models: faux.models.map((model) => ({
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
				})),
			});
			pi.on("session_start", (_event, ctx) => {
				instances.push(instance);
				ctx.ui.setEditorComponent((tui, theme, keys) => {
					const editor = new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
					editors.push(editor);
					return editor;
				});
			});
		};
		const create: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: tempDir,
				modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: [extension],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(create, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(tempDir, join(tempDir, "sessions")),
		});
		initTheme("dark");
		const terminal = new VirtualTerminal(100, 30);
		const mode = new InteractiveMode(runtime, { terminal });
		cleanups.push(async () => {
			mode.stop();
			await runtime.dispose();
			faux.unregister();
			rmSync(tempDir, { recursive: true, force: true });
		});
		await mode.init();
		return { runtime, terminal, editors, instances, mode };
	}

	it("holds an owner bash command before awaited interception and releases it after recording the result", async () => {
		let release!: () => void;
		let entered = false;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { runtime, editors } = await createRuntime((pi) => {
			pi.on("user_bash", async (_event, ctx) => {
				entered = true;
				expect(ctx.getPendingInputs()).toMatchObject([{ source: "interactive", stage: "preflight" }]);
				await gate;
				return { result: { output: "owner output\n", exitCode: 0, cancelled: false, truncated: false } };
			});
		});
		const command = editors.at(-1)!.onSubmit!("!offline owner command");
		try {
			expect(runtime.session.getPendingInputs()).toMatchObject([{ source: "interactive", stage: "preflight" }]);
			await vi.waitFor(() => expect(entered).toBe(true));
			release();
			await command;
			expect(runtime.session.getPendingInputs()).toEqual([]);
			expect(runtime.session.messages.filter((message) => message.role === "user")).toEqual([]);
			expect(
				runtime.session.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "message" && entry.message.role === "bashExecution"),
			).toMatchObject([{ message: { output: "owner output\n", command: "offline owner command" } }]);
		} finally {
			release();
			await command;
		}
	});

	it("preserves a not-yet-drained owner submission through session replacement", async () => {
		const startSnapshots: string[][] = [];
		const consumed: string[] = [];
		const { runtime, mode, editors } = await createRuntime((pi) => {
			pi.on("session_start", (_event, ctx) => {
				startSnapshots.push(ctx.getPendingInputs().map((input) => input.inputId));
			});
			pi.on("message_start", (event) => {
				if (event.message.role === "user" && event.input) consumed.push(event.input.inputId);
			});
		});
		await editors.at(-1)!.onSubmit?.("queued before replacement");
		const [original] = runtime.session.getPendingInputs();
		expect(original).toMatchObject({ source: "interactive", stage: "preflight" });
		expect((await runtime.newSession()).cancelled).toBe(false);
		expect(runtime.session.getPendingInputs().map((input) => input.inputId)).toEqual([original!.inputId]);
		expect(startSnapshots).toEqual([[], [original!.inputId]]);
		const submission = await mode.getUserInput();
		expect(submission.input.inputId).toBe(original!.inputId);
		await runtime.session.prompt(submission.text, { input: submission.input });
		expect(consumed).toEqual([original!.inputId]);
		expect(runtime.session.getPendingInputs()).toEqual([]);
		const saved = SessionManager.open(runtime.session.sessionFile!)
			.getEntries()
			.filter((entry) => entry.type === "message" && entry.message.role === "user");
		expect(saved).toHaveLength(1);
		expect(
			saved[0]?.type === "message" && saved[0].message.role === "user" && contentText(saved[0].message.content, ""),
		).toBe("queued before replacement");
	});

	it("cancels compaction transfers during an earlier hook without resurrecting either duplicate", async () => {
		let release!: () => void;
		let entered = false;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { runtime, mode, editors } = await createRuntime((pi) => {
			pi.on("input", async (event) => {
				if (event.text === "duplicate") {
					entered = true;
					await gate;
				}
			});
		});
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(options: { willRetry: boolean }): Promise<void>;
			restoreQueuedMessagesToEditor(): number;
		};
		probe.queueCompactionMessage("duplicate", "steer");
		probe.queueCompactionMessage("duplicate", "followUp");
		const initial = runtime.session.getPendingInputs();
		expect(initial.map((entry) => entry.stage)).toEqual(["compaction", "compaction"]);
		expect(new Set(initial.map((entry) => entry.inputId)).size).toBe(2);
		const flush = probe.flushCompactionQueue({ willRetry: true });
		try {
			await vi.waitFor(() => expect(entered).toBe(true));
			expect(runtime.session.getPendingInputs().map((entry) => entry.stage)).toEqual(["preflight", "compaction"]);
			expect(probe.restoreQueuedMessagesToEditor()).toBe(2);
			expect(editors.at(-1)!.getText()).toBe("duplicate\n\nduplicate");
			expect(runtime.session.getPendingInputs()).toEqual([]);
			release();
			await flush;
			expect(runtime.session.agent.hasQueuedMessages()).toBe(false);
			expect(runtime.session.getPendingInputs()).toEqual([]);
		} finally {
			release();
			await flush;
		}
	});

	it("restores an accepted compaction transfer only once while an observer is awaiting", async () => {
		let release!: () => void;
		let entered = false;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { runtime, mode, editors } = await createRuntime((pi) => {
			pi.on("queued_input_added", async (event, ctx) => {
				if (ctx.getPendingInputs().some((input) => input.inputId === event.inputId && input.stage === "queued")) {
					entered = true;
					await gate;
				}
			});
		});
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(options: { willRetry: boolean }): Promise<void>;
			restoreQueuedMessagesToEditor(): number;
		};
		probe.queueCompactionMessage("accepted once", "steer");
		const flush = probe.flushCompactionQueue({ willRetry: true });
		try {
			await vi.waitFor(() => expect(entered).toBe(true));
			expect(probe.restoreQueuedMessagesToEditor()).toBe(1);
			expect(editors.at(-1)!.getText()).toBe("accepted once");
			expect(runtime.session.getPendingInputs()).toEqual([]);
			release();
			await flush;
			expect(runtime.session.agent.hasQueuedMessages()).toBe(false);
		} finally {
			release();
			await flush;
		}
	});

	it("preserves IDs through compaction, transforms, acceptance and actual user-message consumption", async () => {
		const started: Array<{ inputId?: string; text: string }> = [];
		const consumed: string[] = [];
		const { runtime, mode } = await createRuntime((pi) => {
			pi.on("input", (event) => {
				started.push({ inputId: event.inputId, text: event.text });
				return { action: "transform", text: `T:${event.text}` };
			});
			pi.on("message_start", (event) => {
				if (event.message.role === "user" && event.input) consumed.push(event.input.inputId);
			});
		});
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(options: { willRetry: boolean }): Promise<void>;
		};
		probe.queueCompactionMessage("duplicate", "steer");
		probe.queueCompactionMessage("duplicate", "followUp");
		const ids = runtime.session.getPendingInputs().map((entry) => entry.inputId);
		await probe.flushCompactionQueue({ willRetry: false });
		await vi.waitFor(() => expect(consumed).toEqual(ids));
		expect(started).toEqual(ids.map((inputId) => ({ inputId, text: "duplicate" })));
		expect(runtime.session.messages.filter((message) => message.role === "user")).toHaveLength(2);
		expect(runtime.session.getPendingInputs()).toEqual([]);
	});

	it("starts a later compaction input when the first run settles during its slow hook", async () => {
		let release!: () => void;
		let entered = false;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { runtime, mode } = await createRuntime((pi) => {
			pi.on("input", async (event) => {
				if (event.text === "slow second") {
					entered = true;
					await gate;
				}
			});
		});
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(options: { willRetry: boolean }): Promise<void>;
		};
		probe.queueCompactionMessage("fast first", "steer");
		probe.queueCompactionMessage("slow second", "followUp");
		const flush = probe.flushCompactionQueue({ willRetry: false });
		try {
			await vi.waitFor(() => expect(entered).toBe(true));
			await vi.waitFor(() => expect(runtime.session.isIdle).toBe(true));
			expect(runtime.session.messages.filter((message) => message.role === "user")).toHaveLength(1);
			release();
			await flush;
			await vi.waitFor(() =>
				expect(runtime.session.messages.filter((message) => message.role === "user")).toHaveLength(2),
			);
			await runtime.session.waitForIdle();
			expect(runtime.session.getPendingInputs()).toEqual([]);
		} finally {
			release();
			await flush;
		}
	});

	it.each(["steer", "followUp"] as const)(
		"drains a re-entrant compaction flush that adds a later %s input during a slow hook",
		async (queue) => {
			let release!: () => void;
			let entered = false;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const consumed: string[] = [];
			const { runtime, mode } = await createRuntime((pi) => {
				pi.on("input", async (event) => {
					if (event.text === "slow first") {
						entered = true;
						await gate;
					}
				});
				pi.on("message_start", (event) => {
					if (event.message.role === "user" && event.input) consumed.push(event.input.inputId);
				});
			});
			const probe = mode as unknown as {
				queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
				flushCompactionQueue(options: { willRetry: boolean }): Promise<void>;
			};
			probe.queueCompactionMessage("slow first", "steer");
			const flush = probe.flushCompactionQueue({ willRetry: false });
			try {
				await vi.waitFor(() => expect(entered).toBe(true));
				// onSubmit and a second compaction_end take these same paths while the first flush awaits.
				probe.queueCompactionMessage("late second", queue);
				const ids = runtime.session.getPendingInputs().map((input) => input.inputId);
				await probe.flushCompactionQueue({ willRetry: false });
				release();
				await flush;
				await vi.waitFor(() => expect(consumed).toEqual(ids));
				await runtime.session.waitForIdle();
				const saved = SessionManager.open(runtime.session.sessionFile!).getEntries();
				expect(
					saved.flatMap((entry) =>
						entry.type === "message" && entry.message.role === "user"
							? [contentText(entry.message.content, "")]
							: [],
					),
				).toEqual(["slow first", "late second"]);
				expect(runtime.session.getPendingInputs()).toEqual([]);
			} finally {
				release();
				await flush;
			}
		},
	);

	it("keeps nextTurn context and run options when an owner restores a transfer during before_agent_start", async () => {
		let release!: () => void;
		let entered = false;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { runtime, mode, editors } = await createRuntime((pi) => {
			pi.on("before_agent_start", async (event) => {
				if (entered) return;
				entered = true;
				event.systemPromptOptions.forceSystemPrompt = "Cancelled run only";
				event.systemPromptOptions.selectedTools = [];
				await gate;
			});
		});
		const session = runtime.session;
		const tools = session.getActiveToolNames();
		const systemPrompt = session.systemPrompt;
		const errors = vi.spyOn(mode, "showError");
		await session.sendCustomMessage(
			{ customType: "retained-next-turn", content: "Keep this exact context", display: false },
			{ deliverAs: "nextTurn" },
		);
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(options: { willRetry: boolean }): Promise<void>;
			restoreQueuedMessagesToEditor(): number;
		};
		probe.queueCompactionMessage("restore this owner input", "steer");
		const flush = probe.flushCompactionQueue({ willRetry: false });
		try {
			await vi.waitFor(() => expect(entered).toBe(true));
			expect(probe.restoreQueuedMessagesToEditor()).toBe(1);
			expect(editors.at(-1)!.getText()).toBe("restore this owner input");
			release();
			await flush;
			await session.waitForIdle();
			expect(session.getPendingInputs()).toEqual([]);
			expect(session.messages.filter((message) => message.role === "user")).toEqual([]);
			expect(session.systemPrompt).toBe(systemPrompt);
			expect(session.getActiveToolNames()).toEqual(tools);
			expect(errors).not.toHaveBeenCalled();
			await session.prompt("next owner prompt");
			const saved = SessionManager.open(session.sessionFile!).getEntries();
			expect(
				saved.filter((entry) => entry.type === "custom_message" && entry.customType === "retained-next-turn"),
			).toMatchObject([{ content: "Keep this exact context", display: false }]);
			expect(
				saved.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "user"
						? [contentText(entry.message.content, "")]
						: [],
				),
			).toEqual(["next owner prompt"]);
		} finally {
			release();
			await flush;
			errors.mockRestore();
		}
	});

	it("retains only a failed compaction suffix and never clears an unrelated session queue", async () => {
		const { runtime, mode } = await createRuntime();
		const session = runtime.session;
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(options: { willRetry: boolean }): Promise<void>;
		};
		await session.followUp("unrelated extension", undefined, { source: "extension" });
		for (const text of ["first", "second", "third"]) probe.queueCompactionMessage(text, "steer");
		const ids = session.getPendingInputs().map((entry) => entry.inputId);
		const original = session.steer.bind(session);
		const spy = vi.spyOn(session, "steer").mockImplementation((text, images, options) => {
			if (text === "second") return Promise.reject(new Error("injected transfer failure"));
			return original(text, images, options);
		});
		try {
			await probe.flushCompactionQueue({ willRetry: true });
			expect(session.getSteeringMessages()).toEqual(["first"]);
			expect(session.getFollowUpMessages()).toEqual(["unrelated extension"]);
			expect(session.getPendingInputs().map((entry) => entry.inputId)).toEqual(ids);
		} finally {
			spy.mockRestore();
		}
		await probe.flushCompactionQueue({ willRetry: true });
		expect(session.getSteeringMessages()).toEqual(["first", "second", "third"]);
		expect(session.getFollowUpMessages()).toEqual(["unrelated extension"]);
		expect(session.getPendingInputs().map((entry) => entry.inputId)).toEqual(ids);
		session.clearQueue();
		expect(session.getPendingInputs()).toEqual([]);
	});

	it("keeps unsaved history, order, navigation, draft and embedded status through a real reload", async () => {
		const { runtime, terminal, editors, instances } = await createRuntime();
		const first = editors.at(-1)!;
		await runtime.session.prompt("persisted owner prompt");
		first.addToHistory("persisted owner prompt");
		first.addToHistory("/session"); // Not in the transcript, so reconstruction alone cannot restore it.
		first.setText("untouched owner draft");
		await runtime.session.extensionRunner.createCommandContext().reload();
		const reloaded = editors.at(-1)!;
		expect(reloaded).not.toBe(first);
		expect(instances).toHaveLength(2);
		expect(instances[0]).not.toBe(instances[1]);
		expect(reloaded.getHistory()).toEqual(["/session", "persisted owner prompt"]);
		expect(reloaded.getText()).toBe("untouched owner draft");
		expect(reloaded.embedWorkingStatus).toBe(true);
		reloaded.setText("");
		terminal.sendInput("\x1b[A");
		expect(reloaded.getText()).toBe("/session");
		terminal.sendInput("\x1b[A");
		expect(reloaded.getText()).toBe("persisted owner prompt");
	});

	it("transfers history into new, resumed and forked sessions, each with a fresh extension factory", async () => {
		const { runtime, editors, instances } = await createRuntime();
		await runtime.session.prompt("first owner prompt");
		await runtime.session.prompt("second owner prompt");
		editors.at(-1)!.addToHistory("first owner prompt");
		editors.at(-1)!.addToHistory("second owner prompt");
		editors.at(-1)!.addToHistory("/session");
		const originalFile = runtime.session.sessionFile!;
		const expected = ["/session", "second owner prompt", "first owner prompt"];
		const previous = editors.at(-1)!;
		expect((await runtime.newSession()).cancelled).toBe(false);
		expect(editors.at(-1)).not.toBe(previous);
		expect(editors.at(-1)!.getHistory()).toEqual(expected);
		expect((await runtime.switchSession(originalFile)).cancelled).toBe(false);
		// Pi 1.6.0 re-adds nonconsecutive history entries on render. Preserve that
		// stock behavior, but do not add any further duplicates from editor swaps.
		expect(editors.at(-1)!.getHistory()).toEqual([
			"second owner prompt",
			"first owner prompt",
			"/session",
			"second owner prompt",
			"first owner prompt",
		]);
		const secondUser = runtime.session.getUserMessagesForForking()[1]!;
		expect((await runtime.fork(secondUser.entryId)).cancelled).toBe(false);
		expect(editors.at(-1)!.getHistory()).toEqual([
			"first owner prompt",
			"second owner prompt",
			"first owner prompt",
			"/session",
			"second owner prompt",
			"first owner prompt",
		]);
		expect(instances).toHaveLength(4);
		expect(new Set(instances).size).toBe(4);
		expect(new Set(editors).size).toBe(4);
	});
});
