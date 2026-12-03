/**
 * Tests for queued-input observation: the queued_input_added and
 * queued_input_restored extension events and the submitted-text tracking
 * they rely on.
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import { type AssistantMessage, createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession, type PromptOptions } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { BeforeAgentStartTrigger } from "../src/core/extensions/runner.ts";
import type {
	ExtensionFactory,
	InputIdentity,
	QueuedInputAddedEvent,
	QueuedInputRestoredEvent,
} from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

type AddedEvent = QueuedInputAddedEvent;

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function userTextsOf(messages: AgentMessage[]): string[] {
	return messages.flatMap((message) => (message.role === "user" ? [contentText(message.content, "\n")] : []));
}

describe("queued input observation", () => {
	let session: AgentSession;
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-queued-input-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		session?.dispose();
		vi.restoreAllMocks();
		if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true });
	});

	async function createSession(
		agent: Agent,
		addedEvents: AddedEvent[],
		transform = false,
		extraExtensions: ExtensionFactory[] = [],
	): Promise<AgentSession> {
		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));

		const extensions: ExtensionFactory[] = [
			...extraExtensions,
			(pi) => {
				pi.on("queued_input_added", (event) => {
					addedEvents.push(event);
				});
			},
		];
		if (transform) {
			extensions.push((pi) => {
				pi.on("input", async (event) => ({ action: "transform", text: `T:${event.text}` }));
			});
		}
		const extensionsResult = await createTestExtensionsResult(extensions);

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader({ extensionsResult }),
		});
		return session;
	}

	/** A stream that completes once it sees `marker` among the user texts, otherwise stays open. */
	function markerCompletingAgent(marker: string): Agent {
		const model = getModel("anthropic", "claude-sonnet-4-6")!;
		return new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [] },
			streamFn: (_model, context, options) => {
				const abortSignal = options?.signal;
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					if (userTextsOf(context.messages).includes(marker)) {
						stream.push({ type: "start", partial: createAssistantMessage("") });
						stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Done") });
						return;
					}
					stream.push({ type: "start", partial: createAssistantMessage("") });
					const checkAbort = () => {
						if (abortSignal?.aborted) {
							stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") });
						} else {
							setTimeout(checkAbort, 5);
						}
					};
					checkAbort();
				});
				return stream;
			},
		});
	}

	async function waitForStreaming(): Promise<void> {
		for (let i = 0; i < 200 && !session.isStreaming; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(session.isStreaming).toBe(true);
	}

	it("emits queued_input_added with the submitted text alongside the queued text", async () => {
		const addedEvents: AddedEvent[] = [];
		await createSession(markerCompletingAgent("not delivered"), addedEvents, true);

		const firstPrompt = session.prompt("First message");
		await waitForStreaming();
		await expect(session.followUp("hello")).resolves.toBe("queued");

		expect(addedEvents).toEqual([
			{
				type: "queued_input_added",
				queue: "followUp",
				text: "hello",
				queuedText: "T:hello",
				inputId: expect.any(String),
				source: "interactive",
			},
		]);
		expect(session.getQueuedSubmittedTexts().followUp).toEqual(["hello"]);
		expect(session.getFollowUpMessages()).toEqual(["T:hello"]);

		await session.abort();
		await firstPrompt.catch(() => {});
	});

	// Upstream #12186: a prompt that loses the start race to another prompt is queued into that run. It must
	// keep its own submission identity through the queue, as a prompt queued into a streaming run does.
	it("queues a prompt that lost the start race with its own identity", async () => {
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getModel("anthropic", "claude-sonnet-4-6")!, systemPrompt: "Test", tools: [] },
			streamFn: () => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: createAssistantMessage("") });
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Done") });
				});
				return stream;
			},
		});
		const addedEvents: AddedEvent[] = [];
		const delivered: Array<{ text: string; inputId: string | undefined }> = [];
		await createSession(agent, addedEvents, false, [
			(pi) => {
				pi.on("message_start", (event) => {
					if (event.message.role === "user")
						delivered.push({ text: userTextsOf([event.message])[0]!, inputId: event.input?.inputId });
				});
			},
		]);
		const first = session.beginInput("interactive");
		const second = session.beginInput("rpc");
		const verdicts: Record<string, string> = {};
		let secondStageAtAcceptance: string | undefined;

		await Promise.all([
			session.prompt("first", {
				input: first,
				streamingBehavior: "followUp",
				preflightResult: (verdict) => {
					verdicts.first = verdict;
				},
			}),
			session.prompt("second", {
				input: second,
				streamingBehavior: "followUp",
				preflightResult: (verdict) => {
					verdicts.second = verdict;
					secondStageAtAcceptance = session
						.getPendingInputs()
						.find((pending) => pending.inputId === second.inputId)?.stage;
				},
			}),
		]);

		expect(verdicts).toEqual({ first: "started", second: "queued" });
		expect(secondStageAtAcceptance).toBe("queued");
		expect(addedEvents).toEqual([
			{
				type: "queued_input_added",
				queue: "followUp",
				text: "second",
				queuedText: "second",
				inputId: second.inputId,
				source: "rpc",
			},
		]);
		expect(delivered).toEqual([
			{ text: "first", inputId: first.inputId },
			{ text: "second", inputId: second.inputId },
		]);
		expect(session.getPendingInputs()).toEqual([]);
	});

	it.each([
		["steer", "one-at-a-time"],
		["steer", "all"],
		["followUp", "one-at-a-time"],
		["followUp", "all"],
	] as const)("does not consume owner %s duplicates from unrelated identical text in %s mode", async (queue, mode) => {
		let releaseFirst!: () => void;
		let firstRequest = true;
		let firstRequestEntered = false;
		const gate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getModel("anthropic", "claude-sonnet-4-6")!, systemPrompt: "Test", tools: [] },
			streamFn: () => {
				const stream = createAssistantMessageEventStream();
				const complete = () => {
					stream.push({ type: "start", partial: createAssistantMessage("") });
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Done") });
				};
				if (firstRequest) {
					firstRequest = false;
					firstRequestEntered = true;
					void gate.then(complete);
				} else queueMicrotask(complete);
				return stream;
			},
		});
		agent.steeringMode = mode;
		agent.followUpMode = mode;
		const identities: Array<InputIdentity | undefined> = [];
		await createSession(agent, [], false, [
			(pi) => {
				pi.on("message_start", (event) => {
					if (event.message.role === "user" && userTextsOf([event.message]).includes("identical"))
						identities.push(event.input);
				});
			},
		]);
		const snapshots: string[][] = [];
		const unsubscribe = session.subscribe((event) => {
			if (
				event.type === "message_start" &&
				event.message.role === "user" &&
				userTextsOf([event.message]).includes("identical")
			) {
				snapshots.push([...(queue === "steer" ? session.getSteeringMessages() : session.getFollowUpMessages())]);
			}
		});
		const firstPrompt = session.prompt("First message");
		try {
			await vi.waitFor(() => expect(firstRequestEntered).toBe(true));
			agent.steer({ role: "user", content: "identical", timestamp: Date.now() });
			await session[queue]("identical");
			await session[queue]("identical");
			const ownerInputs = session.getPendingInputs().map(({ inputId, source }) => ({ inputId, source }));
			expect(ownerInputs).toHaveLength(2);
			expect(ownerInputs[0]!.inputId).not.toBe(ownerInputs[1]!.inputId);
			releaseFirst();
			await firstPrompt;
			expect(snapshots).toEqual([["identical", "identical"], ["identical"], []]);
			expect(userTextsOf(session.messages).filter((text) => text === "identical")).toHaveLength(3);
			expect(identities).toEqual([undefined, ...ownerInputs]);
			expect(session.getPendingInputs()).toEqual([]);
		} finally {
			releaseFirst();
			unsubscribe();
			await session.abort();
			await firstPrompt.catch(() => {});
		}
	});

	it("removes the submitted text when the queued input is consumed", async () => {
		const addedEvents: AddedEvent[] = [];
		await createSession(markerCompletingAgent("T:queued and delivered"), addedEvents, true);

		const firstPrompt = session.prompt("First message");
		await waitForStreaming();
		await expect(session.steer("queued and delivered")).resolves.toBe("queued");
		expect(addedEvents).toHaveLength(1);

		// Abort the open response and verify the queued user input actually enters
		// the transcript, rather than accepting an empty queue as proof of delivery.
		await session.abort();
		await firstPrompt.catch(() => {});
		for (let i = 0; i < 100 && session.getSteeringMessages().length > 0; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}

		expect(session.getSteeringMessages()).toEqual([]);
		expect(session.getQueuedSubmittedTexts().steering).toEqual([]);
		expect(userTextsOf(session.messages).filter((text) => text === "T:queued and delivered")).toHaveLength(1);
	});

	it.each(["steer", "followUp"] as const)(
		"does not resurrect a %s input cleared while an acceptance observer is awaiting",
		async (queue) => {
			let releaseObserver!: () => void;
			let observerEntered = false;
			const gate = new Promise<void>((resolve) => {
				releaseObserver = resolve;
			});
			await createSession(markerCompletingAgent("not delivered"), [], false, [
				(pi) => {
					pi.on("queued_input_added", async () => {
						observerEntered = true;
						await gate;
					});
				},
			]);
			const firstPrompt = session.prompt("First message");
			await waitForStreaming();
			const queued = session[queue]("dequeued while observing");
			try {
				await vi.waitFor(() => expect(observerEntered).toBe(true));
				expect(session.clearQueue()[queue === "steer" ? "steering" : "followUp"]).toEqual([
					"dequeued while observing",
				]);
				releaseObserver();
				await queued;
				expect(session.agent.hasQueuedMessages()).toBe(false);
				expect(session.getSteeringMessages()).toEqual([]);
				expect(session.getFollowUpMessages()).toEqual([]);
			} finally {
				releaseObserver();
				await queued;
				await session.abort();
				await firstPrompt.catch(() => {});
			}
		},
	);

	it.each(["steer", "followUp"] as const)("allows a synchronous queue observer to clear a %s input", async (queue) => {
		await createSession(markerCompletingAgent("not delivered"), []);
		const firstPrompt = session.prompt("First message");
		await waitForStreaming();
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "queue_update" && event.steering.length + event.followUp.length > 0) {
				session.clearQueue();
			}
		});
		try {
			await session[queue]("cleared synchronously");
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(session.pendingMessageCount).toBe(0);
		} finally {
			unsubscribe();
			await session.abort();
			await firstPrompt.catch(() => {});
		}
	});

	it.each(["steer", "followUp"] as const)(
		"keeps duplicate %s identities through out-of-order transformed hooks and direct clear",
		async (queue) => {
			const added: AddedEvent[] = [];
			const removed: QueuedInputRestoredEvent[] = [];
			const inputs: string[] = [];
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			await createSession(markerCompletingAgent("not delivered"), added, false, [
				(pi) => {
					pi.on("input", async (event) => {
						inputs.push(event.inputId!);
						if (inputs.length === 1) await gate;
						return { action: "transform", text: "transformed duplicate" };
					});
					pi.on("queued_input_restored", (event) => {
						removed.push(event);
					});
				},
			]);
			const first = session[queue]("duplicate", undefined, { source: "rpc" });
			try {
				await vi.waitFor(() => expect(inputs).toHaveLength(1));
				await session[queue]("duplicate");
				expect(inputs[0]).not.toBe(inputs[1]);
				expect(added[0]).toMatchObject({
					inputId: inputs[1],
					source: "interactive",
					text: "duplicate",
					queuedText: "transformed duplicate",
				});
				session.clearQueue();
				expect(removed).toEqual([{ ...added[0], type: "queued_input_restored", reason: "cleared" }]);
				release();
				await first;
				expect(added[1]).toMatchObject({ inputId: inputs[0], source: "rpc" });
				session.clearQueue("restored");
				expect(removed[1]).toMatchObject({ inputId: inputs[0], source: "rpc", reason: "restored" });
			} finally {
				release();
				await first;
			}
		},
	);

	it.each(["prompt", "steer", "followUp"] as const)(
		"exposes pending %s before an earlier hook and automatically releases handled input",
		async (method) => {
			let release!: () => void;
			let entered = false;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			await createSession(markerCompletingAgent("not delivered"), [], false, [
				(pi) => {
					pi.on("input", async () => {
						entered = true;
						await gate;
						return { action: "handled" };
					});
				},
			]);
			const pending = session[method]("handled duplicate");
			try {
				// The synchronous snapshot is populated even before this extension's hook runs.
				expect(session.getPendingInputs()).toMatchObject([{ stage: "preflight", source: "interactive" }]);
				await vi.waitFor(() => expect(entered).toBe(true));
				expect(session.extensionRunner.createContext().getPendingInputs()).toHaveLength(1);
				release();
				await pending;
				expect(session.getPendingInputs()).toEqual([]);
			} finally {
				release();
				await pending;
			}
		},
	);

	it("releases a rejected prompt without a manual resume", async () => {
		await createSession(
			new Agent({
				streamFn: () => {
					throw new Error("Provider must not run without a model");
				},
			}),
			[],
		);
		await expect(session.prompt("no model selected")).rejects.toThrow();
		expect(session.getPendingInputs()).toEqual([]);
	});

	it("keeps a deferred settled-handler submission visible until its preflight completes", async () => {
		let snapshotId = "";
		await createSession(markerCompletingAgent("finish"), [], false, [
			(pi) => {
				pi.on("input", (event) => (event.text === "handled next" ? { action: "handled" } : undefined));
				pi.on("agent_settled", async (_event, ctx) => {
					await session.prompt("handled next");
					const snapshot = ctx.getPendingInputs();
					expect(snapshot).toHaveLength(1);
					expect(snapshot[0]).toMatchObject({ source: "interactive", stage: "preflight" });
					snapshotId = snapshot[0]!.inputId;
				});
			},
		]);
		await session.prompt("finish");
		expect(snapshotId).not.toBe("");
		expect(session.getPendingInputs()).toEqual([]);
	});

	it("runs later deferred owner submissions even when the first deferred preflight rejects", async () => {
		let fired = false;
		let deferredIds: string[] = [];
		const consumed: string[] = [];
		await createSession(markerCompletingAgent("finish"), [], false, [
			(pi) => {
				pi.on("agent_settled", async (_event, ctx) => {
					if (fired) return;
					fired = true;
					await session.prompt("first deferred fails");
					await session.prompt("later owner input");
					deferredIds = ctx.getPendingInputs().map((input) => input.inputId);
					expect(deferredIds).toHaveLength(2);
				});
				pi.on("message_start", (event) => {
					if (event.message.role === "user" && event.input) consumed.push(event.input.inputId);
				});
			},
		]);
		// Simulate a first-submission auth/preflight failure without changing the next submission's runtime.
		const probe = session as unknown as {
			_preparePrompt(text: string, options?: PromptOptions): Promise<BeforeAgentStartTrigger | undefined>;
		};
		const prepare = probe._preparePrompt.bind(session);
		vi.spyOn(probe, "_preparePrompt").mockImplementation((text, options) => {
			if (text === "first deferred fails") return Promise.reject(new Error("first deferred auth failure"));
			return prepare(text, options);
		});
		await expect(session.prompt("finish")).rejects.toThrow("first deferred auth failure");
		await session.waitForIdle();
		expect(userTextsOf(session.messages)).toEqual(["finish", "later owner input"]);
		expect(consumed).toHaveLength(2);
		expect(consumed[1]).toBe(deferredIds[1]);
		expect(consumed).not.toContain(deferredIds[0]);
		expect(session.getPendingInputs()).toEqual([]);
		expect(
			session.sessionManager
				.getEntries()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "user"
						? [contentText(entry.message.content, "")]
						: [],
				),
		).toEqual(["finish", "later owner input"]);
	});

	it("reports every failed deferred submission and still runs the later one", async () => {
		let fired = false;
		await createSession(markerCompletingAgent("finish"), [], false, [
			(pi) => {
				pi.on("agent_settled", async () => {
					if (fired) return;
					fired = true;
					await session.prompt("first fails");
					await session.prompt("second fails");
					await session.prompt("later owner input");
				});
			},
		]);
		const probe = session as unknown as {
			_preparePrompt(text: string, options?: PromptOptions): Promise<BeforeAgentStartTrigger | undefined>;
		};
		const prepare = probe._preparePrompt.bind(session);
		vi.spyOn(probe, "_preparePrompt").mockImplementation((text, options) => {
			if (text.endsWith("fails")) return Promise.reject(new Error(`${text} failure`));
			return prepare(text, options);
		});
		const error = await session.prompt("finish").then(
			() => undefined,
			(failure: unknown) => failure,
		);
		await session.waitForIdle();
		expect(error).toBeInstanceOf(AggregateError);
		expect((error as AggregateError).errors.map((failure: Error) => failure.message)).toEqual([
			"first fails failure",
			"second fails failure",
		]);
		expect((error as AggregateError).message).toBe(
			"2 deferred submissions failed: first fails failure; second fails failure",
		);
		expect(userTextsOf(session.messages)).toEqual(["finish", "later owner input"]);
		expect(session.getPendingInputs()).toEqual([]);
	});

	it("cannot hide an accepted queue entry by cancelling only its snapshot", async () => {
		await createSession(markerCompletingAgent("not delivered"), []);
		await session.steer("queued");
		const input = session.getPendingInputs()[0]!;
		expect(() => session.cancelInput(input)).toThrow("Use clearQueue");
		expect(session.getPendingInputs()).toEqual([input]);
		expect(session.getSteeringMessages()).toEqual(["queued"]);
		session.clearQueue();
		expect(session.getPendingInputs()).toEqual([]);
	});

	it("clearQueue clears the submitted texts alongside the queues", async () => {
		const addedEvents: AddedEvent[] = [];
		await createSession(markerCompletingAgent("not delivered"), addedEvents);

		const firstPrompt = session.prompt("First message");
		await waitForStreaming();
		await expect(session.steer("alpha")).resolves.toBe("queued");
		await expect(session.steer("beta")).resolves.toBe("queued");

		const cleared = session.clearQueue();
		expect(cleared).toEqual({ steering: ["alpha", "beta"], followUp: [] });
		expect(session.getQueuedSubmittedTexts()).toEqual({ steering: [], followUp: [] });

		await session.abort();
		await firstPrompt.catch(() => {});
	});
});

describe("InteractiveMode queued-input observation", () => {
	function fakeThis(overrides: {
		submitted?: { steering: readonly string[]; followUp: readonly string[] };
		queues?: { steering: string[]; followUp: string[] };
		compaction?: Array<{ text: string; mode: "steer" | "followUp"; input: InputIdentity }>;
		hasHandlers?: (type: string) => boolean;
	}) {
		const emit = vi.fn(async (_event: QueuedInputAddedEvent | QueuedInputRestoredEvent) => {});
		return {
			emit,
			fake: {
				session: {
					getQueuedSubmittedTexts: () => overrides.submitted ?? { steering: [], followUp: [] },
					beginInput: () => ({ inputId: "new-compaction-input", source: "interactive" as const }),
					cancelInput: vi.fn(() => true),
					getPendingInputs: () =>
						(overrides.compaction ?? []).map((entry) => ({
							...entry.input,
							stage: "compaction" as const,
							since: 0,
						})),
					clearQueue: (reason: "restored") => {
						const queues = overrides.queues ?? { steering: [], followUp: [] };
						if (overrides.hasHandlers?.("queued_input_restored") !== false) {
							for (const [queue, key] of [
								["steer", "steering"],
								["followUp", "followUp"],
							] as const) {
								for (const [i, queuedText] of queues[key].entries())
									void emit({
										type: "queued_input_restored",
										reason,
										queue,
										text: overrides.submitted?.[key][i] ?? queuedText,
										queuedText,
										inputId: queue,
										source: "interactive",
									});
							}
						}
						return queues;
					},
					extensionRunner: {
						hasHandlers:
							overrides.hasHandlers ??
							((type: string) => type === "queued_input_restored" || type === "queued_input_added"),
						emit,
					},
				},
				compactionQueuedMessages: overrides.compaction ?? [],
				editor: { addToHistory: vi.fn(), setText: vi.fn() },
				updatePendingMessagesDisplay: vi.fn(),
				showStatus: vi.fn(),
			},
		};
	}

	it("clearAllQueues reports every restored entry with its submitted text", () => {
		const { emit, fake } = fakeThis({
			submitted: { steering: ["raw a"], followUp: ["raw b"] },
			queues: { steering: ["queued a"], followUp: ["queued b"] },
			compaction: [
				{ text: "compaction text", mode: "followUp", input: { inputId: "compaction", source: "interactive" } },
			],
		});
		const clearAllQueues = Reflect.get(InteractiveMode.prototype, "clearAllQueues") as (this: typeof fake) => {
			steering: string[];
			followUp: string[];
		};

		const restored = clearAllQueues.call(fake);

		expect(restored).toEqual({ steering: ["queued a"], followUp: ["queued b", "compaction text"] });
		expect(emit).toHaveBeenCalledTimes(3);
		expect(emit).toHaveBeenNthCalledWith(1, {
			type: "queued_input_restored",
			queue: "steer",
			text: "raw a",
			queuedText: "queued a",
			reason: "restored",
			inputId: "steer",
			source: "interactive",
		});
		expect(emit).toHaveBeenNthCalledWith(2, {
			type: "queued_input_restored",
			queue: "followUp",
			text: "raw b",
			queuedText: "queued b",
			reason: "restored",
			inputId: "followUp",
			source: "interactive",
		});
		expect(emit).toHaveBeenNthCalledWith(3, {
			type: "queued_input_restored",
			queue: "followUp",
			text: "compaction text",
			queuedText: "compaction text",
			reason: "restored",
			inputId: "compaction",
			source: "interactive",
		});
	});

	it("clearAllQueues emits nothing without handlers", () => {
		const { emit, fake } = fakeThis({
			queues: { steering: ["queued a"], followUp: [] },
			hasHandlers: () => false,
		});
		const clearAllQueues = Reflect.get(InteractiveMode.prototype, "clearAllQueues") as (this: typeof fake) => {
			steering: string[];
			followUp: string[];
		};

		expect(clearAllQueues.call(fake)).toEqual({ steering: ["queued a"], followUp: [] });
		expect(emit).not.toHaveBeenCalled();
	});

	it("queueCompactionMessage reports acceptance into the compaction queue", () => {
		const { emit, fake } = fakeThis({ compaction: [] });
		const queueCompactionMessage = Reflect.get(InteractiveMode.prototype, "queueCompactionMessage") as (
			this: typeof fake,
			text: string,
			mode: "steer" | "followUp",
		) => void;

		queueCompactionMessage.call(fake, "during compaction", "steer");

		expect(fake.compactionQueuedMessages).toEqual([
			{ text: "during compaction", mode: "steer", input: { inputId: expect.any(String), source: "interactive" } },
		]);
		expect(emit).toHaveBeenCalledWith({
			type: "queued_input_added",
			queue: "steer",
			text: "during compaction",
			queuedText: "during compaction",
			...fake.compactionQueuedMessages[0]!.input,
		});
	});

	it("copyEditorHistory replays history oldest first", () => {
		const added: string[] = [];
		const copyEditorHistory = Reflect.get(InteractiveMode.prototype, "copyEditorHistory") as (
			this: unknown,
			from: unknown,
			to: unknown,
		) => void;

		copyEditorHistory.call(
			undefined,
			{ getHistory: () => ["newest", "middle", "oldest"] },
			{ addToHistory: (text: string) => added.push(text) },
		);

		expect(added).toEqual(["oldest", "middle", "newest"]);
	});
});
