// Exercise history transfer through real extension reload and runtime session replacement.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSessionEvent, PromptOptions } from "../src/core/agent-session.ts";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { BeforeAgentStartTrigger } from "../src/core/extensions/runner.ts";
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
		writeFileSync(join(tempDir, "settings.json"), JSON.stringify({ quietStartup: true, theme: "dark" }));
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

	it("moves an owner bash reservation into a replacement session during awaited interception", async () => {
		let release!: () => void;
		let entered = false;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { runtime, editors } = await createRuntime((pi) => {
			pi.on("user_bash", async () => {
				entered = true;
				await gate;
				return { result: { output: "owner output\n", exitCode: 0, cancelled: false, truncated: false } };
			});
		});
		const original = runtime.session;
		const command = editors.at(-1)!.onSubmit!("!offline owner command");
		try {
			await vi.waitFor(() => expect(entered).toBe(true));
			const [reservation] = original.getPendingInputs();
			expect(reservation).toMatchObject({ source: "interactive", stage: "preflight" });
			expect((await runtime.newSession()).cancelled).toBe(false);
			expect(runtime.session).not.toBe(original);
			expect(runtime.session.getPendingInputs().map((input) => input.inputId)).toEqual([reservation!.inputId]);
			release();
			await command;
			expect(runtime.session.getPendingInputs()).toEqual([]);
			expect(original.getPendingInputs()).toEqual([]);
		} finally {
			release();
			await command;
		}
	});

	it("moves every overlapping owner bash reservation into a replacement session", async () => {
		let release!: () => void;
		let entered = 0;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { runtime, editors } = await createRuntime((pi) => {
			pi.on("user_bash", async () => {
				entered++;
				await gate;
				return { result: { output: "owner output\n", exitCode: 0, cancelled: false, truncated: false } };
			});
		});
		const original = runtime.session;
		const editor = editors.at(-1)!;
		const first = editor.onSubmit!("!first command");
		await vi.waitFor(() => expect(entered).toBe(1));
		// Interception does not count as running bash, so a second command is accepted meanwhile.
		const second = editor.onSubmit!("!second command");
		try {
			await vi.waitFor(() => expect(entered).toBe(2));
			const reserved = original.getPendingInputs().map((input) => input.inputId);
			expect(reserved).toHaveLength(2);
			expect((await runtime.newSession()).cancelled).toBe(false);
			expect(runtime.session.getPendingInputs().map((input) => input.inputId)).toEqual(reserved);
			release();
			await first;
			await second;
			expect(runtime.session.getPendingInputs()).toEqual([]);
			expect(original.getPendingInputs()).toEqual([]);
		} finally {
			release();
			await first;
			await second;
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
			flushCompactionQueue(): Promise<void>;
			restoreQueuedMessagesToEditor(): number;
		};
		probe.queueCompactionMessage("duplicate", "steer");
		probe.queueCompactionMessage("duplicate", "followUp");
		const initial = runtime.session.getPendingInputs();
		expect(initial.map((entry) => entry.stage)).toEqual(["compaction", "compaction"]);
		expect(new Set(initial.map((entry) => entry.inputId)).size).toBe(2);
		const flush = probe.flushCompactionQueue();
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
		let releaseRun!: () => void;
		let runEntered = false;
		const runGate = new Promise<void>((resolve) => {
			releaseRun = resolve;
		});
		const { runtime, mode, editors } = await createRuntime((pi) => {
			pi.on("before_agent_start", async () => {
				if (runEntered) return;
				runEntered = true;
				await runGate;
			});
			pi.on("queued_input_added", async (event, ctx) => {
				if (ctx.getPendingInputs().some((input) => input.inputId === event.inputId && input.stage === "queued")) {
					entered = true;
					await gate;
				}
			});
		});
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(): Promise<void>;
			restoreQueuedMessagesToEditor(): number;
		};
		// A transfer reaches a session queue only while a run is active.
		const running = runtime.session.prompt("active run");
		await vi.waitFor(() => expect(runEntered).toBe(true));
		const runId = runtime.session.getPendingInputs()[0]!.inputId;
		probe.queueCompactionMessage("accepted once", "steer");
		const flush = probe.flushCompactionQueue();
		try {
			await vi.waitFor(() => expect(entered).toBe(true));
			expect(probe.restoreQueuedMessagesToEditor()).toBe(1);
			expect(editors.at(-1)!.getText()).toBe("accepted once");
			expect(runtime.session.getPendingInputs().map((input) => input.inputId)).toEqual([runId]);
			release();
			await flush;
			expect(runtime.session.agent.hasQueuedMessages()).toBe(false);
		} finally {
			release();
			releaseRun();
			await flush;
			await running;
		}
	});

	it("a paused queued_input_added observer does not hold back the next compaction transfer", async () => {
		let openRun!: () => void;
		let openObserver!: () => void;
		let runEntered = false;
		let observerEntered = false;
		const runGate = new Promise<void>((resolve) => {
			openRun = resolve;
		});
		const observerGate = new Promise<void>((resolve) => {
			openObserver = resolve;
		});
		const { runtime, mode } = await createRuntime((pi) => {
			pi.on("before_agent_start", async () => {
				if (runEntered) return;
				runEntered = true;
				await runGate;
			});
			pi.on("queued_input_added", async (event, ctx) => {
				const queued = ctx.getPendingInputs().some((e) => e.inputId === event.inputId && e.stage === "queued");
				if (event.text !== "transfer one" || !queued) return;
				observerEntered = true;
				await observerGate;
			});
		});
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(): Promise<void>;
			getAllQueuedMessages(): { steering: string[]; followUp: string[] };
		};
		const running = runtime.session.prompt("running");
		let flush: Promise<void> | undefined;
		try {
			await vi.waitFor(() => expect(runEntered).toBe(true));
			probe.queueCompactionMessage("transfer one", "steer");
			probe.queueCompactionMessage("transfer two", "followUp");
			let flushed = false;
			flush = probe.flushCompactionQueue().then(() => {
				flushed = true;
			});
			await vi.waitFor(() => expect(observerEntered).toBe(true));
			// Both transfers reach the session queue and the flush finishes while the first observer is paused.
			await vi.waitFor(() => expect(flushed).toBe(true));
			expect(runtime.session.getSteeringMessages()).toEqual(["transfer one"]);
			expect(runtime.session.getFollowUpMessages()).toEqual(["transfer two"]);
			expect(probe.getAllQueuedMessages()).toEqual({ steering: ["transfer one"], followUp: ["transfer two"] });
			expect(runtime.session.getPendingInputs().map((e) => e.stage)).toEqual(["preflight", "queued", "queued"]);
		} finally {
			openObserver();
			await flush;
			openRun();
			await running;
		}
	});

	for (const queue of ["steer", "followUp"] as const) {
		it(`a throwing queue_update subscriber cannot make a committed ${queue} transfer deliver twice`, async () => {
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let runEntered = false;
			const delivered: Array<string | undefined> = [];
			const { runtime, mode } = await createRuntime((pi) => {
				pi.on("message_start", (event) => {
					if (event.message.role === "user" && contentText(event.message.content, "") === "transfer")
						delivered.push(event.input?.inputId);
				});
				pi.on("before_agent_start", async () => {
					if (runEntered) return;
					runEntered = true;
					await gate;
				});
			});
			const probe = mode as unknown as {
				queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
				flushCompactionQueue(): Promise<void>;
				getAllQueuedMessages(): { steering: string[]; followUp: string[] };
			};
			const queued = () =>
				queue === "steer" ? runtime.session.getSteeringMessages() : runtime.session.getFollowUpMessages();
			const shown = () => {
				const all = probe.getAllQueuedMessages();
				return queue === "steer" ? all.steering : all.followUp;
			};
			const errors = vi.spyOn(mode, "showError" as never);
			const running = runtime.session.prompt("running");
			const unsubscribe = runtime.session.subscribe((event) => {
				const list = event.type === "queue_update" ? (queue === "steer" ? event.steering : event.followUp) : [];
				if (list.includes("transfer")) throw new Error("synthetic listener failure");
			});
			try {
				await vi.waitFor(() => expect(runEntered).toBe(true));
				probe.queueCompactionMessage("transfer", queue);
				const inputId = runtime.session.getPendingInputs().find((e) => e.stage === "compaction")!.inputId;
				await probe.flushCompactionQueue();
				// Committed and accepted: the transfer left the compaction list and shows once.
				expect(queued()).toEqual(["transfer"]);
				expect(shown()).toEqual(["transfer"]);
				// The late notification failure is reported once, after acceptance.
				await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1));
				unsubscribe();
				await probe.flushCompactionQueue();
				// A direct resubmission of the same ID reports acceptance without enqueueing it again.
				let disposition: string | undefined;
				await runtime.session.prompt("transfer", {
					input: { inputId, source: "interactive" },
					streamingBehavior: queue,
					preflightResult: (result) => {
						disposition = result;
					},
				});
				expect(disposition).toBe("queued");
				const again = queue === "steer" ? runtime.session.steer : runtime.session.followUp;
				expect(
					await again.call(runtime.session, "transfer", undefined, { input: { inputId, source: "interactive" } }),
				).toBe("queued");
				expect(queued()).toEqual(["transfer"]);
				release();
				await running;
				await runtime.session.waitForIdle();
				expect(delivered).toEqual([inputId]);
			} finally {
				unsubscribe();
				release();
				await running;
			}
		});
	}

	for (const order of ["steer first", "prompt first"] as const) {
		it(`overlapping submissions of one reservation commit and deliver it once (${order})`, async () => {
			let releaseRun!: () => void;
			let releaseInput!: () => void;
			const runGate = new Promise<void>((resolve) => {
				releaseRun = resolve;
			});
			const inputGate = new Promise<void>((resolve) => {
				releaseInput = resolve;
			});
			let runEntered = false;
			let inputEntered = 0;
			const delivered: Array<string | undefined> = [];
			const { runtime } = await createRuntime((pi) => {
				pi.on("before_agent_start", async () => {
					if (runEntered) return;
					runEntered = true;
					await runGate;
				});
				pi.on("input", async (event) => {
					if (event.text !== "same reservation") return;
					inputEntered++;
					await inputGate;
				});
				pi.on("message_start", (event) => {
					if (event.message.role === "user" && contentText(event.message.content, "") === "same reservation")
						delivered.push(event.input?.inputId);
				});
			});
			const session = runtime.session;
			const running = session.prompt("running");
			try {
				await vi.waitFor(() => expect(runEntered).toBe(true));
				const input = session.beginInput("interactive");
				const viaSteer = () => session.steer("same reservation", undefined, { input });
				const viaPrompt = () => session.prompt("same reservation", { input, streamingBehavior: "followUp" });
				const [first, second] = order === "steer first" ? [viaSteer(), viaPrompt()] : [viaPrompt(), viaSteer()];
				await vi.waitFor(() => expect(inputEntered).toBe(1));
				// The second call is refused at once, without touching the first call's reservation.
				await expect(second).rejects.toThrow(`Input ${input.inputId} is already being submitted`);
				expect(session.getPendingInputs().find((e) => e.inputId === input.inputId)?.stage).toBe("preflight");
				releaseInput();
				await first;
				expect(inputEntered).toBe(1);
				expect(session.getSteeringMessages().length + session.getFollowUpMessages().length).toBe(1);
				// Once committed, a later submission of the same ID reports queued and adds nothing.
				expect(await session.followUp("same reservation", undefined, { input })).toBe("queued");
				expect(session.getSteeringMessages().length + session.getFollowUpMessages().length).toBe(1);
				releaseRun();
				await running;
				await session.waitForIdle();
				expect(delivered).toEqual([input.inputId]);
			} finally {
				releaseInput();
				releaseRun();
				await running;
			}
		});
	}

	it("beginInput refuses an ID still pending or queued in the session, so it is delivered once; a spent ID can be reused", async () => {
		let releaseRun!: () => void;
		const runGate = new Promise<void>((resolve) => {
			releaseRun = resolve;
		});
		let runEntered = false;
		const delivered: Array<string | undefined> = [];
		const { runtime } = await createRuntime((pi) => {
			pi.on("before_agent_start", async () => {
				if (runEntered) return;
				runEntered = true;
				await runGate;
			});
			pi.on("message_start", (event) => {
				if (event.message.role === "user" && contentText(event.message.content, "") === "reused")
					delivered.push(event.input?.inputId);
			});
		});
		const session = runtime.session;
		const running = session.prompt("running");
		try {
			await vi.waitFor(() => expect(runEntered).toBe(true));
			const reserved = session.beginInput("interactive");
			expect(() => session.beginInput("interactive", "preflight", reserved.inputId)).toThrow(
				`Input ${reserved.inputId} is already reserved in this session`,
			);
			expect(await session.steer("reused", undefined, { input: reserved })).toBe("queued");
			expect(() => session.beginInput("interactive", "compaction", reserved.inputId)).toThrow("already reserved");
			expect(session.getPendingInputs().find((e) => e.inputId === reserved.inputId)?.stage).toBe("queued");
			expect(await session.followUp("reused", undefined, { input: reserved })).toBe("queued");
			expect(session.getSteeringMessages().length + session.getFollowUpMessages().length).toBe(1);
			releaseRun();
			await running;
			await session.waitForIdle();
			expect(delivered).toEqual([reserved.inputId]);
			// Delivered and spent: the ID may be reserved again.
			expect(session.beginInput("interactive", "preflight", reserved.inputId)).toEqual(reserved);
		} finally {
			releaseRun();
			await running;
		}
	});

	it("a reservation cannot start at stage queued, and a queued stage without an entry never reports acceptance", async () => {
		const { runtime } = await createRuntime();
		const session = runtime.session;
		expect(() => session.beginInput("interactive", "queued" as never)).toThrow(
			"Cannot reserve an input at stage queued",
		);
		expect(session.getPendingInputs()).toEqual([]);
		// Simulate a broken invariant: the stage says queued but no queue holds the entry.
		const input = session.beginInput("interactive");
		const pending = Reflect.get(session, "_pendingInputs") as Map<string, { stage: string }>;
		pending.get(input.inputId)!.stage = "queued";
		let disposition: string | undefined;
		await expect(
			session.prompt("phantom", {
				input,
				preflightResult: (result) => {
					disposition = result;
				},
			}),
		).rejects.toThrow(`Input ${input.inputId} is marked queued but has no queue entry`);
		expect(disposition).toBeUndefined();
		await expect(session.steer("phantom", undefined, { input })).rejects.toThrow("has no queue entry");
		expect(session.pendingMessageCount).toBe(0);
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
			flushCompactionQueue(): Promise<void>;
		};
		probe.queueCompactionMessage("duplicate", "steer");
		probe.queueCompactionMessage("duplicate", "followUp");
		const ids = runtime.session.getPendingInputs().map((entry) => entry.inputId);
		await probe.flushCompactionQueue();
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
			flushCompactionQueue(): Promise<void>;
		};
		probe.queueCompactionMessage("fast first", "steer");
		probe.queueCompactionMessage("slow second", "followUp");
		const flush = probe.flushCompactionQueue();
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
				flushCompactionQueue(): Promise<void>;
			};
			probe.queueCompactionMessage("slow first", "steer");
			const flush = probe.flushCompactionQueue();
			try {
				await vi.waitFor(() => expect(entered).toBe(true));
				// onSubmit and a second compaction_end take these same paths while the first flush awaits.
				probe.queueCompactionMessage("late second", queue);
				const ids = runtime.session.getPendingInputs().map((input) => input.inputId);
				await probe.flushCompactionQueue();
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

	it("sends a transfer whose run is already starting, with its nextTurn context, instead of withdrawing it", async () => {
		let release!: () => void;
		let entered = false;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { runtime, mode, editors } = await createRuntime((pi) => {
			pi.on("before_agent_start", async () => {
				if (entered) return;
				entered = true;
				await gate;
			});
		});
		const session = runtime.session;
		const errors = vi.spyOn(mode, "showError");
		await session.sendCustomMessage(
			{ customType: "retained-next-turn", content: "Keep this exact context", display: false },
			{ deliverAs: "nextTurn" },
		);
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(): Promise<void>;
			restoreQueuedMessagesToEditor(): number;
		};
		probe.queueCompactionMessage("starting owner input", "steer");
		const flush = probe.flushCompactionQueue();
		try {
			await vi.waitFor(() => expect(entered).toBe(true));
			// Other submissions may already be queued into this starting run, as in Pi 1.6.0.
			expect(probe.restoreQueuedMessagesToEditor()).toBe(0);
			expect(editors.at(-1)!.getText()).toBe("");
			release();
			await flush;
			await session.waitForIdle();
			expect(session.getPendingInputs()).toEqual([]);
			expect(errors).not.toHaveBeenCalled();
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
			).toEqual(["starting owner input"]);
		} finally {
			release();
			await flush;
			errors.mockRestore();
		}
	});

	it.each(["steer", "followUp"] as const)(
		"sends an owner %s submitted after a refused dequeue into the starting transfer's run",
		async (queue) => {
			let release!: () => void;
			let entered = false;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const consumed: string[] = [];
			const { runtime, mode, editors } = await createRuntime((pi) => {
				pi.on("before_agent_start", async () => {
					if (entered) return;
					entered = true;
					await gate;
				});
				pi.on("message_start", (event) => {
					if (event.message.role === "user" && event.input) consumed.push(event.input.inputId);
				});
			});
			const session = runtime.session;
			const probe = mode as unknown as {
				queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
				flushCompactionQueue(): Promise<void>;
				restoreQueuedMessagesToEditor(): number;
			};
			probe.queueCompactionMessage("transfer A", "steer");
			const flush = probe.flushCompactionQueue();
			try {
				await vi.waitFor(() => expect(entered).toBe(true));
				expect(probe.restoreQueuedMessagesToEditor()).toBe(0);
				expect(session.isStreaming).toBe(true);
				// The owner edits and resubmits while the transfer's run is still starting.
				if (queue === "steer") await editors.at(-1)!.onSubmit!("owner B");
				else await session.prompt("owner B", { streamingBehavior: "followUp" });
				const ids = session.getPendingInputs().map((input) => input.inputId);
				expect(ids).toHaveLength(2);
				release();
				await flush;
				await vi.waitFor(() => expect(consumed).toEqual(ids));
				await session.waitForIdle();
				expect(session.getPendingInputs()).toEqual([]);
				expect(session.getSteeringMessages()).toEqual([]);
				expect(session.getFollowUpMessages()).toEqual([]);
				expect(
					SessionManager.open(session.sessionFile!)
						.getEntries()
						.flatMap((entry) =>
							entry.type === "message" && entry.message.role === "user"
								? [contentText(entry.message.content, "")]
								: [],
						),
				).toEqual(["transfer A", "owner B"]);
			} finally {
				release();
				await flush;
			}
		},
	);

	it.each([
		["fails", "steer"],
		["succeeds", "followUp"],
	] as const)(
		"keeps a deferred compaction transfer visible until its deferred preflight %s",
		async (outcome, queue) => {
			let releaseSettle!: () => void;
			let settling = false;
			let fired = false;
			const settleGate = new Promise<void>((resolve) => {
				releaseSettle = resolve;
			});
			const { runtime, mode, editors } = await createRuntime((pi) => {
				pi.on("agent_settled", async () => {
					if (fired) return;
					fired = true;
					settling = true;
					await settleGate;
				});
			});
			const session = runtime.session;
			const errors = vi.spyOn(mode, "showError");
			// Simulate an auth or model preflight failure of the deferred transfer only.
			const internal = session as unknown as {
				_preparePrompt(text: string, options?: PromptOptions): Promise<BeforeAgentStartTrigger | undefined>;
			};
			const prepare = internal._preparePrompt.bind(session);
			const spy = vi.spyOn(internal, "_preparePrompt").mockImplementation((text, options) => {
				if (outcome === "fails" && text === "deferred owner input")
					return Promise.reject(new Error("deferred preflight failure"));
				return prepare(text, options);
			});
			const probe = mode as unknown as {
				queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
				flushCompactionQueue(): Promise<void>;
				restoreQueuedMessagesToEditor(): number;
				compactionQueuedMessages: unknown[];
			};
			const first = session.prompt("finish").then(
				() => undefined,
				(error: unknown) => error,
			);
			let flush: Promise<void> | undefined;
			try {
				await vi.waitFor(() => expect(settling).toBe(true));
				// compaction_end flushes while another extension's agent_settled handler still runs.
				probe.queueCompactionMessage("deferred owner input", queue);
				flush = probe.flushCompactionQueue();
				await new Promise((resolve) => setTimeout(resolve, 10));
				expect(probe.compactionQueuedMessages).toHaveLength(1);
				releaseSettle();
				// The deferred transfer's outcome belongs to the owner's submission, not the settling run.
				expect(await first).toBeUndefined();
				await flush;
				await session.waitForIdle();
				const users = SessionManager.open(session.sessionFile!)
					.getEntries()
					.flatMap((entry) =>
						entry.type === "message" && entry.message.role === "user"
							? [contentText(entry.message.content, "")]
							: [],
					);
				if (outcome === "succeeds") {
					expect(users).toEqual(["finish", "deferred owner input"]);
					expect(probe.compactionQueuedMessages).toEqual([]);
					expect(session.getPendingInputs()).toEqual([]);
					expect(errors).not.toHaveBeenCalled();
					return;
				}
				expect(users).toEqual(["finish"]);
				expect(errors).toHaveBeenCalledWith("Failed to send queued message: deferred preflight failure");
				expect(probe.compactionQueuedMessages).toHaveLength(1);
				expect(session.getPendingInputs()).toMatchObject([{ source: "interactive", stage: "compaction" }]);
				expect(probe.restoreQueuedMessagesToEditor()).toBe(1);
				expect(editors.at(-1)!.getText()).toBe("deferred owner input");
				expect(session.getPendingInputs()).toEqual([]);
			} finally {
				releaseSettle();
				await first;
				await flush;
				spy.mockRestore();
				errors.mockRestore();
			}
		},
	);

	it("starts a new run for a retry-mode transfer whose input hook outlasts the retried run", async () => {
		let releaseRun!: () => void;
		let releaseHook!: () => void;
		let runEntered = false;
		let hookEntered = false;
		const runGate = new Promise<void>((resolve) => {
			releaseRun = resolve;
		});
		const hookGate = new Promise<void>((resolve) => {
			releaseHook = resolve;
		});
		const { runtime, mode } = await createRuntime((pi) => {
			pi.on("before_agent_start", async () => {
				if (runEntered) return;
				runEntered = true;
				await runGate;
			});
			pi.on("input", async (event) => {
				if (event.text !== "slow transfer") return;
				hookEntered = true;
				await hookGate;
			});
		});
		const session = runtime.session;
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			handleEvent(event: AgentSessionEvent): Promise<void>;
		};
		const running = session.prompt("retried run");
		try {
			await vi.waitFor(() => expect(runEntered).toBe(true));
			probe.queueCompactionMessage("slow transfer", "followUp");
			// An overflow compaction that retries this run ends while the run is still active.
			await probe.handleEvent({
				type: "compaction_end",
				reason: "overflow",
				result: undefined,
				aborted: false,
				willRetry: true,
			});
			await vi.waitFor(() => expect(hookEntered).toBe(true));
			releaseRun();
			await running;
			await session.waitForIdle();
			expect(session.isIdle).toBe(true);
			releaseHook();
			await vi.waitFor(() =>
				expect(
					SessionManager.open(session.sessionFile!)
						.getEntries()
						.flatMap((entry) =>
							entry.type === "message" && entry.message.role === "user"
								? [contentText(entry.message.content, "")]
								: [],
						),
				).toEqual(["retried run", "slow transfer"]),
			);
			await session.waitForIdle();
			expect(session.getPendingInputs()).toEqual([]);
			expect(session.getSteeringMessages()).toEqual([]);
			expect(session.getFollowUpMessages()).toEqual([]);
		} finally {
			releaseRun();
			releaseHook();
			await running;
		}
	});

	it("keeps a refused-dequeue transfer visible and removable when its run's preparation then fails", async () => {
		let release!: () => void;
		let entered = false;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { runtime, mode, editors } = await createRuntime((pi) => {
			pi.on("before_agent_start", async (event) => {
				if (entered) return;
				entered = true;
				await gate;
				// A real post-hook preparation failure: buildSystemPromptSections rejects this name.
				(event.systemPromptOptions.sections as Record<string, string>)["bad name!"] = "x";
			});
		});
		const session = runtime.session;
		const errors = vi.spyOn(mode, "showError");
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(): Promise<void>;
			restoreQueuedMessagesToEditor(): number;
			compactionQueuedMessages: unknown[];
		};
		probe.queueCompactionMessage("transfer A", "steer");
		const flush = probe.flushCompactionQueue();
		try {
			await vi.waitFor(() => expect(entered).toBe(true));
			expect(probe.restoreQueuedMessagesToEditor()).toBe(0);
			// The starting run still owns it, so it stays visible rather than disappearing.
			expect(probe.compactionQueuedMessages).toHaveLength(1);
			release();
			await flush;
			await session.waitForIdle();
			expect(errors).toHaveBeenCalledWith(
				"Failed to send queued message: Invalid system prompt section name: bad name!",
			);
			expect(session.messages.filter((message) => message.role === "user")).toEqual([]);
			expect(probe.compactionQueuedMessages).toHaveLength(1);
			expect(session.getPendingInputs()).toMatchObject([{ source: "interactive", stage: "compaction" }]);
			expect(probe.restoreQueuedMessagesToEditor()).toBe(1);
			expect(editors.at(-1)!.getText()).toBe("transfer A");
			expect(session.getPendingInputs()).toEqual([]);
		} finally {
			release();
			await flush;
			errors.mockRestore();
		}
	});

	it.each(["fails", "succeeds"] as const)(
		"keeps a transfer deferred by two settling runs visible until its deferred preflight %s",
		async (outcome) => {
			let settleCount = 0;
			let inFirstSettle = false;
			let inSecondSettle = false;
			let releaseFirst!: () => void;
			let releaseSecond!: () => void;
			const firstGate = new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			const secondGate = new Promise<void>((resolve) => {
				releaseSecond = resolve;
			});
			const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
			const { runtime, mode, editors } = await createRuntime((pi) => {
				pi.on("agent_settled", async () => {
					settleCount++;
					if (settleCount === 1) {
						inFirstSettle = true;
						await firstGate;
					} else if (settleCount === 2) {
						inSecondSettle = true;
						await secondGate;
					}
				});
				// A deferred command that starts a detached run, which settles while the transfer is deferred.
				pi.registerCommand("detach", {
					description: "start a detached run and wait until it settles",
					handler: async () => {
						pi.sendMessage(
							{ customType: "detached", content: "detached run", display: false },
							{ triggerTurn: true },
						);
						for (let i = 0; i < 500 && !inSecondSettle; i++) await sleep(5);
					},
				});
			});
			const session = runtime.session;
			const errors = vi.spyOn(mode, "showError");
			const internal = session as unknown as {
				_preparePrompt(text: string, options?: PromptOptions): Promise<BeforeAgentStartTrigger | undefined>;
			};
			const prepare = internal._preparePrompt.bind(session);
			const spy = vi.spyOn(internal, "_preparePrompt").mockImplementation((text, options) => {
				if (outcome === "fails" && text === "deferred owner input")
					return Promise.reject(new Error("deferred preflight failure"));
				return prepare(text, options);
			});
			const probe = mode as unknown as {
				queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
				flushCompactionQueue(): Promise<void>;
				restoreQueuedMessagesToEditor(): number;
				compactionQueuedMessages: unknown[];
			};
			const first = session.prompt("finish").then(
				() => undefined,
				(error: unknown) => error,
			);
			let flush: Promise<void> | undefined;
			try {
				await vi.waitFor(() => expect(inFirstSettle).toBe(true));
				const command = session.prompt("/detach");
				probe.queueCompactionMessage("deferred owner input", "steer");
				flush = probe.flushCompactionQueue();
				await command;
				releaseFirst();
				await vi.waitFor(() => expect(inSecondSettle).toBe(true), { timeout: 5000 });
				await sleep(20);
				// Deferred again by the detached run's settle: still not accepted, so still visible.
				expect(probe.compactionQueuedMessages).toHaveLength(1);
				releaseSecond();
				expect(await first).toBeUndefined();
				await flush;
				await session.waitForIdle();
				const sent = session.messages.flatMap((message) =>
					message.role === "user" ? [contentText(message.content, "")] : [],
				);
				if (outcome === "succeeds") {
					expect(sent.filter((text) => text === "deferred owner input")).toHaveLength(1);
					expect(probe.compactionQueuedMessages).toEqual([]);
					expect(session.getPendingInputs()).toEqual([]);
					expect(errors).not.toHaveBeenCalled();
					return;
				}
				expect(sent).not.toContain("deferred owner input");
				expect(errors).toHaveBeenCalledWith("Failed to send queued message: deferred preflight failure");
				expect(probe.compactionQueuedMessages).toHaveLength(1);
				expect(probe.restoreQueuedMessagesToEditor()).toBe(1);
				expect(editors.at(-1)!.getText()).toBe("deferred owner input");
				expect(session.getPendingInputs()).toEqual([]);
			} finally {
				releaseFirst();
				releaseSecond();
				await first;
				await flush;
				spy.mockRestore();
				errors.mockRestore();
			}
		},
	);

	it("retains only a failed compaction suffix and never clears an unrelated session queue", async () => {
		let releaseRun!: () => void;
		let runEntered = false;
		const runGate = new Promise<void>((resolve) => {
			releaseRun = resolve;
		});
		const { runtime, mode } = await createRuntime((pi) => {
			pi.on("before_agent_start", async () => {
				if (runEntered) return;
				runEntered = true;
				await runGate;
			});
		});
		const session = runtime.session;
		const errors = vi.spyOn(mode, "showError");
		const probe = mode as unknown as {
			queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
			flushCompactionQueue(): Promise<void>;
		};
		// Keep a run active so accepted transfers stay in the session queue.
		const running = session.prompt("active run");
		try {
			await vi.waitFor(() => expect(runEntered).toBe(true));
			const runId = session.getPendingInputs()[0]!.inputId;
			await session.followUp("unrelated extension", undefined, { source: "extension" });
			for (const text of ["first", "second", "third"]) probe.queueCompactionMessage(text, "steer");
			const ids = session.getPendingInputs().map((entry) => entry.inputId);
			const original = session.prompt.bind(session);
			const spy = vi.spyOn(session, "prompt").mockImplementation((text, options) => {
				if (text === "second") return Promise.reject(new Error("injected transfer failure"));
				return original(text, options);
			});
			try {
				await probe.flushCompactionQueue();
				expect(errors).toHaveBeenCalledWith("Failed to send queued message: injected transfer failure");
				expect(session.getSteeringMessages()).toEqual(["first"]);
				expect(session.getFollowUpMessages()).toEqual(["unrelated extension"]);
				expect(session.getPendingInputs().map((entry) => entry.inputId)).toEqual(ids);
			} finally {
				spy.mockRestore();
			}
			await probe.flushCompactionQueue();
			expect(session.getSteeringMessages()).toEqual(["first", "second", "third"]);
			expect(session.getFollowUpMessages()).toEqual(["unrelated extension"]);
			expect(session.getPendingInputs().map((entry) => entry.inputId)).toEqual(ids);
			session.clearQueue();
			expect(session.getPendingInputs().map((entry) => entry.inputId)).toEqual([runId]);
		} finally {
			releaseRun();
			await running;
			errors.mockRestore();
		}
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
		// Since Pi 1.6.1, rendering a session moves its prompts that are already in
		// history to the most recent position instead of adding them again. Editor
		// swaps must not add any duplicates on top of that.
		expect(editors.at(-1)!.getHistory()).toEqual(["second owner prompt", "first owner prompt", "/session"]);
		const secondUser = runtime.session.getUserMessagesForForking()[1]!;
		expect((await runtime.fork(secondUser.entryId)).cancelled).toBe(false);
		expect(editors.at(-1)!.getHistory()).toEqual(["first owner prompt", "second owner prompt", "/session"]);
		expect(instances).toHaveLength(4);
		expect(new Set(instances).size).toBe(4);
		expect(new Set(editors).size).toBe(4);
	});
});
