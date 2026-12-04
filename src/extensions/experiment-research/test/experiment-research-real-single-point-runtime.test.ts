import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import experimentResearchExtension from "../index.ts";
import {
	clearRamanLiveRuntime,
	type RamanLiveRuntime,
	registerRamanLiveRuntime,
	successActionResult,
} from "../runtime/raman/index.ts";
import { readArtifactRecords, readRunEvents } from "../store/index.ts";
import { hashProcedureSpec } from "../store/proposal-store.ts";
import type { ProcedureSpec } from "../schemas/index.ts";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

type CapturedHandler = (...args: unknown[]) => unknown;
type CapturedAutofocusAction = Parameters<RamanLiveRuntime["autofocus"]["runSingle"]>[0];
type CapturedStageMoveAction = Parameters<RamanLiveRuntime["stage"]["moveAbsoluteAndWait"]>[0];

interface CapturedExtension {
	tools: Map<string, ToolDefinition>;
	handlers: Map<string, CapturedHandler[]>;
}

let specSequence = 0;

function createTempCwd(): string {
	return mkdtempSync(join(tmpdir(), "pi-exp-live-"));
}

const tempRoots: string[] = [];

afterEach(() => {
	while (tempRoots.length > 0) {
		const path = tempRoots.pop();
		if (path) {
			clearRamanLiveRuntime(path);
			rmSync(path, { recursive: true, force: true });
		}
	}
});

function loadExperimentExtension(): CapturedExtension {
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, CapturedHandler[]>();
	const api = {
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		on(event: string, handler: CapturedHandler) {
			const existing = handlers.get(event) ?? [];
			existing.push(handler);
			handlers.set(event, existing);
		},
		getActiveTools() {
			return ["read"];
		},
		setActiveTools() {},
	} as unknown as ExtensionAPI;

	experimentResearchExtension(api);
	return { tools, handlers };
}

function createSinglePointSpec(overrides?: {
	laserPowerPercent?: number;
	pointZUm?: number;
	currentPosition?: boolean;
	procedureId?: "raman_single_point_probe" | "raman_parameter_search" | "raman_grid_mapping";
	maxAttempts?: number;
	vacuumState?: "vacuum" | "not_vacuum";
	metricName?: string;
}): {
	procedureSpecId: string;
	experimentId: string;
	intentId: string;
	procedureId: "raman_single_point_probe" | "raman_parameter_search" | "raman_grid_mapping";
	procedureVersion: string;
	resources: Array<{ resourceId: string; role: string }>;
	limits: Record<string, unknown>;
	plan: Record<string, unknown>;
	stoppingRules: Record<string, unknown>;
	domain: Record<string, unknown>;
} {
	specSequence += 1;
	const suffix = String(specSequence).padStart(3, "0");
	return {
		procedureSpecId: `proc-live-single-${suffix}`,
		experimentId: "exp-live-001",
		intentId: "intent-live-001",
		procedureId: overrides?.procedureId ?? "raman_single_point_probe",
		procedureVersion: "0.1.0",
		resources: [
			{ resourceId: "stage-main", role: "stage" },
			{ resourceId: "frame-main", role: "frame_provider" },
			{ resourceId: "spectrometer-main", role: "spectrometer" },
		],
		limits: {
			maxLaserPowerPercent: 1,
			minObjectiveClearanceUm: 200,
			xRangeUm: { minUm: 0, maxUm: 50_000 },
			yRangeUm: { minUm: 0, maxUm: 50_000 },
			zRangeUm: { minUm: 0, maxUm: 5_000 },
		},
		plan: {
			...(overrides?.currentPosition
				? { kind: "current_position" }
				: {
						kind: "point_list",
						points: Array.from(
							{ length: overrides?.procedureId === "raman_parameter_search" ? (overrides.maxAttempts ?? 3) : 1 },
							() => ({
								xUm: 1000,
								yUm: 2000,
								zUm: overrides?.pointZUm ?? 250,
							}),
						),
					}),
			...(overrides?.procedureId === "raman_grid_mapping" && !overrides?.currentPosition
				? { surfaceCorrection: { kind: "disabled", reason: "user_declined" } }
				: {}),
			perPoint: [
				{ kind: "move_to_point" },
				{ kind: "autofocus" },
				{ kind: "capture_frame" },
				{ kind: "acquire_spectrum" },
			],
		},
		stoppingRules: {
			maxRuntimeMinutes: 20,
			maxUnits: overrides?.procedureId === "raman_parameter_search" ? (overrides.maxAttempts ?? 3) : 1,
			stopOnError: true,
		},
		domain: {
			raman: {
				autofocus: {
					enabled: true,
					roi: { x: 100, y: 100, width: 64, height: 64 },
					params: {
						zStartUm: 220,
						zEndUm: 300,
						pointCount: 10,
						framesPerZ: 1,
						warmupFramesPerZ: 1,
						...(overrides?.metricName ? { metricName: overrides.metricName } : {}),
					},
				},
				acquisition: {
					integrationTimeMs: 1000,
					laserPowerPercent: overrides?.laserPowerPercent ?? 0.1,
					accumulations: 1,
					saveFormat: "txt",
				},
				...(overrides?.procedureId === "raman_parameter_search"
					? {
							parameterSearch: {
								maxAttempts: overrides.maxAttempts ?? 3,
								laserPowerPercentValues: [0.01, 0.1, 1],
								integrationTimeMs: { min: 1000, max: 3000 },
								accumulations: [1, 2],
							},
						}
					: {}),
				...(overrides?.vacuumState ? { environment: { vacuumState: overrides.vacuumState } } : {}),
			},
		},
	};
}

function createLiveRuntime(
	preflightReady = true,
	controlAvailable = true,
	observations?: Array<{ saturated: boolean; snr: number; targetPeakBaselineRatio: number }>,
	metrics?: { stageMoveCalls: number },
	capturedFrameLaserOff?: boolean[],
	capturedFrameTimeouts?: number[],
	capturedAutofocusActions?: CapturedAutofocusAction[],
	capturedStageMoveActions?: CapturedStageMoveAction[],
): RamanLiveRuntime {
	let spectrumCall = 0;
	return {
		preflight() {
			return {
				preflightReady,
				controlAvailable,
				details: {
					stageConnected: preflightReady,
					controlLease: controlAvailable ? "held" : "missing",
				},
			};
		},
		stage: {
			resource: {
				resourceId: "stage-main",
				kind: "stage",
				runtime: "raman_python",
				driver: "mc_newton_xyz",
				config: {
					port: "COM5",
					xChannel: 1,
					yChannel: 2,
					zChannel: 3,
					baudrate: 115200,
				},
				leasePolicy: "exclusive",
				simulationAvailable: true,
				limits: {
					xRangeUm: [0, 50_000],
					yRangeUm: [0, 50_000],
					zRangeUm: [0, 5_000],
				},
			},
			getPosition() {
				return successActionResult("Stage position read.", {
					position: { xUm: 1000, yUm: 2000, zUm: 250 },
				});
			},
			moveAbsoluteAndWait(action) {
				capturedStageMoveActions?.push(action);
				if (metrics) {
					metrics.stageMoveCalls += 1;
				}
				return successActionResult("Stage moved.", {
					finalPosition: action.target,
				});
			},
		},
		autofocus: {
			runSingle(action) {
				capturedAutofocusActions?.push(action);
				return successActionResult(
					"Autofocus completed.",
					{
						zBestUm: 260,
						confidence: 0.96,
						finalScore: 1.4,
					},
					[
						{
							artifactId: "autofocus-curve",
							kind: "autofocus",
							path: "artifacts/live/autofocus-curve.json",
							label: "Live autofocus curve",
						},
					],
				);
			},
		},
		frame: {
			resource: {
				resourceId: "frame-main",
				kind: "frame_provider",
				runtime: "raman_python",
				driver: "labspec_file_bridge_frame",
				config: {
					bridgeDir: "D:\\RamanLab\\SpecBridge",
					imageFormat: "tif",
					minCaptureIntervalMs: 400,
				},
				leasePolicy: "shared-read",
				simulationAvailable: false,
			},
			captureLatest(action) {
				capturedFrameLaserOff?.push(action.laserOff ?? false);
				capturedFrameTimeouts?.push(action.timeoutMs);
				return successActionResult(
					"Frame captured.",
					{
						framePath: "artifacts/live/frame.tif",
					},
					[
						{
							artifactId: "frame-latest",
							kind: "frame",
							path: "artifacts/live/frame.tif",
							label: "Live frame",
						},
					],
				);
			},
		},
		spectrometer: {
			resource: {
				resourceId: "spectrometer-main",
				kind: "spectrometer",
				runtime: "raman_python",
				driver: "labspec_file_bridge_spectrum",
				config: {
					bridgeDir: "D:\\RamanLab\\SpecBridge",
					requestFilename: "spectrum_request.ini",
					resultFilename: "spectrum_result.ini",
					laserPower: {
						unit: "percent",
						allowedPercentValues: [0.01, 0.1, 1, 3.2, 5, 10, 25, 50, 100],
						defaultPercent: 0.1,
						maxAllowedPercent: 100,
					},
				},
				leasePolicy: "exclusive",
				simulationAvailable: false,
			},
			acquireSpectrum() {
				const observation = observations?.[Math.min(spectrumCall, observations.length - 1)];
				spectrumCall += 1;
				return successActionResult(
					"Spectrum acquired.",
					{
						outputPath: "artifacts/live/spectrum.txt",
						saturated: observation?.saturated ?? false,
						snr: observation?.snr ?? 12,
						targetPeakBaselineRatio: observation?.targetPeakBaselineRatio ?? 1.8,
					},
					[
						{
							artifactId: "spectrum-live",
							kind: "spectrum",
							path: "artifacts/live/spectrum.txt",
							label: "Live spectrum",
						},
					],
				);
			},
		},
	};
}

async function proposeRun(
	extension: CapturedExtension,
	spec: ReturnType<typeof createSinglePointSpec>,
	context: ExtensionToolContext,
): Promise<string> {
	const proposed = await extension.tools
		.get("propose_run")
		?.execute("propose", { spec }, undefined, undefined, context);
	const proposalState = (proposed?.details as Record<string, unknown>).stateAfter as Record<string, unknown>;
	return proposalState.proposalId as string;
}

function operatorApproval(proposalId: string, spec: ReturnType<typeof createSinglePointSpec>) {
	return {
		acknowledgedProposalId: proposalId,
		acknowledgedSpecHash: hashProcedureSpec(spec as ProcedureSpec),
		approvedBy: "user" as const,
		approvedAt: "2026-07-24T00:00:00.000Z",
	};
}

async function pollUntilTerminal(
	extension: CapturedExtension,
	runId: string,
	context: ExtensionToolContext,
	expectedStatuses: string[],
	timeoutMs = 3_000,
): Promise<Record<string, unknown>> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const result = await extension.tools.get("poll_run")?.execute("poll", { runId }, undefined, undefined, context);
		const details = result?.details as Record<string, unknown> | undefined;
		const stateAfter = details?.stateAfter as Record<string, unknown> | undefined;
		const status = stateAfter?.status;
		if (stateAfter && typeof status === "string" && expectedStatuses.includes(status)) {
			return stateAfter;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`run ${runId} did not reach ${expectedStatuses.join(", ")} within timeout`);
}

describe("experiment research real supervised single-point runtime", () => {
	it("rejects live supervised approval when no live runtime is registered", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec();
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-missing-runtime",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);

		expect((started?.details as Record<string, unknown>).errorCode).toBe("live_runtime_unavailable");
	});

	it("surfaces live preflight readiness and control availability for single-point Raman runs", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		registerRamanLiveRuntime(cwd, createLiveRuntime(true, true));
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec();

		const result = await extension.tools
			.get("run_preflight")
			?.execute("live-preflight", { spec, executionMode: "live-supervised" }, undefined, undefined, context);
		const details = result?.details as Record<string, unknown>;
		const state = details.stateAfter as Record<string, unknown>;

		expect(details.status).toBe("success");
		expect(state.mode).toBe("live-supervised");
		expect(state.preflightReady).toBe(true);
		expect(state.controlAvailable).toBe(true);
		expect(state.readyForApproval).toBe(true);
		expect(state.requestedModeSupported).toBe(true);
	});

	it("names the failing anchor check in the live preflight result text", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const runtime = createLiveRuntime(true, true);
		registerRamanLiveRuntime(cwd, {
			...runtime,
			stage: {
				...runtime.stage,
				getPosition() {
					return successActionResult("Stage position read.", {
						position: { xUm: 1000, yUm: 2000, zUm: 900 },
					});
				},
			},
		});
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec();

		const result = await extension.tools
			.get("run_preflight")
			?.execute("live-preflight-drift", { spec, executionMode: "live-supervised" }, undefined, undefined, context);
		const details = result?.details as Record<string, unknown>;
		const text = result?.content[0]?.type === "text" ? result.content[0].text : "";

		expect(details.status).toBe("warning");
		// The operator must be able to act on the failure without grepping run records.
		expect(text).toContain("preflight_stage_outside_autofocus_range");
		expect(text).toContain("Current Z=900 um is outside autofocus range [220, 300] um with 5 um drift allowance.");
	});

	it("rejects live supervised start without explicit operator approval", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		registerRamanLiveRuntime(cwd, createLiveRuntime(true, true));
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec();
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-without-operator",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
			},
			undefined,
			undefined,
			context,
		);

		expect((started?.details as Record<string, unknown>).errorCode).toBe("operator_approval_required");
	});

	it("executes a live supervised single-point run, records artifacts, and persists rule-based evaluation output", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		registerRamanLiveRuntime(cwd, createLiveRuntime(true, true));
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec();
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		expect((started?.details as Record<string, unknown>).status).toBe("success");
		const runId = (started?.details as Record<string, unknown>).runId as string;
		expect(runId).toBeTypeOf("string");
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect((terminalState.progress as Record<string, unknown>).completedUnits).toBe(1);

		const artifacts = readArtifactRecords(cwd, runId);
		expect(artifacts.some((record) => record.artifact.kind === "raman-evaluation")).toBe(true);
		expect(artifacts.some((record) => record.artifact.kind === "spectrum")).toBe(true);

		const events = readRunEvents(cwd, runId);
		expect(events.map((event) => event.eventType)).toEqual(
			expect.arrayContaining(["run_started", "unit_started", "unit_completed", "run_completed"]),
		);
	});

	it("executes a live current-position single-point run without issuing a stage move", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const metrics = { stageMoveCalls: 0 };
		registerRamanLiveRuntime(cwd, createLiveRuntime(true, true, undefined, metrics));
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec({ currentPosition: true });
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-current-position",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect(metrics.stageMoveCalls).toBe(0);
	});

	it("passes bounded ProcedureSpec laser-off frame capture intent to live runtime", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const capturedFrameLaserOff: boolean[] = [];
		const capturedFrameTimeouts: number[] = [];
		registerRamanLiveRuntime(
			cwd,
			createLiveRuntime(true, true, undefined, undefined, capturedFrameLaserOff, capturedFrameTimeouts),
		);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec({ procedureId: "raman_grid_mapping" });
		spec.plan.perPoint = [
			{ kind: "move_to_point" },
			{ kind: "autofocus" },
			{ kind: "capture_frame", laserOff: true },
			{ kind: "capture_frame" },
			{ kind: "acquire_spectrum" },
		];
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-laser-off-frame",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect(capturedFrameLaserOff).toEqual([true, false]);
		expect(capturedFrameTimeouts).toEqual([30_000, 30_000]);
	});

	it("clamps live autofocus timeouts to observed hardware-backed minima", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const capturedAutofocusActions: CapturedAutofocusAction[] = [];
		registerRamanLiveRuntime(
			cwd,
			createLiveRuntime(true, true, undefined, undefined, undefined, undefined, capturedAutofocusActions),
		);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec({ procedureId: "raman_grid_mapping" });
		const raman = (spec.domain as Record<string, unknown>).raman as Record<string, unknown>;
		const autofocus = raman.autofocus as Record<string, unknown>;
		autofocus.params = {
			...(autofocus.params as Record<string, unknown>),
			stageTimeoutMs: 10_000,
			frameTimeoutMs: 500,
		};
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-autofocus-timeouts",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect(capturedAutofocusActions).toHaveLength(1);
		expect(capturedAutofocusActions[0]?.params?.stageTimeoutMs).toBe(60_000);
		expect(capturedAutofocusActions[0]?.params?.frameTimeoutMs).toBe(30_000);
		expect(capturedAutofocusActions[0]?.timeoutMs).toBe(300_000);
	});

	it("selects the not-vacuum autofocus metric and 30 V Z profile from the frozen environment", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const capturedAutofocusActions: CapturedAutofocusAction[] = [];
		const capturedStageMoveActions: CapturedStageMoveAction[] = [];
		registerRamanLiveRuntime(
			cwd,
			createLiveRuntime(
				true,
				true,
				undefined,
				undefined,
				undefined,
				undefined,
				capturedAutofocusActions,
				capturedStageMoveActions,
			),
		);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec({ vacuumState: "not_vacuum" });
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-not-vacuum",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect(capturedStageMoveActions[0]?.zMotionProfile).toEqual({
			units: "mm",
			mode: "step",
			voltageV: 30,
			frequencyHz: 1000,
		});
		expect(capturedAutofocusActions[0]?.params?.metricName).toBe("labspec_no_window_spot_focus");
		expect(capturedAutofocusActions[0]?.params?.zMotionProfile).toEqual({
			units: "mm",
			mode: "step",
			voltageV: 30,
			frequencyHz: 1000,
		});
	});

	it("uses the vacuum autofocus metric and 50 V Z profile by default", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const capturedAutofocusActions: CapturedAutofocusAction[] = [];
		const capturedStageMoveActions: CapturedStageMoveAction[] = [];
		registerRamanLiveRuntime(
			cwd,
			createLiveRuntime(
				true,
				true,
				undefined,
				undefined,
				undefined,
				undefined,
				capturedAutofocusActions,
				capturedStageMoveActions,
			),
		);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec();
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-default-vacuum",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect(capturedStageMoveActions[0]?.zMotionProfile).toEqual({
			units: "mm",
			mode: "step",
			voltageV: 50,
			frequencyHz: 1000,
		});
		expect(capturedAutofocusActions[0]?.params?.metricName).toBe("labspec_center_spot_focus");
		expect(capturedAutofocusActions[0]?.params?.zMotionProfile).toEqual({
			units: "mm",
			mode: "step",
			voltageV: 50,
			frequencyHz: 1000,
		});
	});

	it("preserves explicit autofocus metric overrides while applying the environment Z profile", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const capturedAutofocusActions: CapturedAutofocusAction[] = [];
		registerRamanLiveRuntime(
			cwd,
			createLiveRuntime(true, true, undefined, undefined, undefined, undefined, capturedAutofocusActions),
		);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec({
			vacuumState: "not_vacuum",
			metricName: "labspec_center_spot_focus_old",
		});
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-explicit-metric-env-profile",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect(capturedAutofocusActions[0]?.params?.metricName).toBe("labspec_center_spot_focus_old");
		expect(capturedAutofocusActions[0]?.params?.zMotionProfile).toEqual({
			units: "mm",
			mode: "step",
			voltageV: 30,
			frequencyHz: 1000,
		});
	});

	it("defaults live grid mapping autofocus to local correction when fixed absolute is not requested", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const capturedAutofocusActions: CapturedAutofocusAction[] = [];
		registerRamanLiveRuntime(
			cwd,
			createLiveRuntime(true, true, undefined, undefined, undefined, undefined, capturedAutofocusActions),
		);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec({ procedureId: "raman_grid_mapping" });
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-local-autofocus",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect(capturedAutofocusActions).toHaveLength(1);
		expect(capturedAutofocusActions[0]?.params?.strategy).toBe("mapping_local_correction");
		expect(capturedAutofocusActions[0]?.params?.zStartUm).toBe(210);
		expect(capturedAutofocusActions[0]?.params?.zEndUm).toBe(290);
	});

	it("uses explicit mapping local half-range when focus-plane correction is declined", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const capturedAutofocusActions: CapturedAutofocusAction[] = [];
		registerRamanLiveRuntime(
			cwd,
			createLiveRuntime(true, true, undefined, undefined, undefined, undefined, capturedAutofocusActions),
		);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec({ procedureId: "raman_grid_mapping" });
		const raman = (spec.domain as Record<string, unknown>).raman as Record<string, unknown>;
		const autofocus = raman.autofocus as Record<string, unknown>;
		autofocus.params = {
			...(autofocus.params as Record<string, unknown>),
			localAutofocusHalfRangeUm: 20,
		};
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-explicit-local-autofocus",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect(capturedAutofocusActions).toHaveLength(1);
		expect(capturedAutofocusActions[0]?.params?.strategy).toBe("mapping_local_correction");
		expect(capturedAutofocusActions[0]?.params?.zStartUm).toBe(230);
		expect(capturedAutofocusActions[0]?.params?.zEndUm).toBe(270);
	});

	it("preserves explicit fixed absolute autofocus for special mapping requests", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		const capturedAutofocusActions: CapturedAutofocusAction[] = [];
		registerRamanLiveRuntime(
			cwd,
			createLiveRuntime(true, true, undefined, undefined, undefined, undefined, capturedAutofocusActions),
		);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec({ procedureId: "raman_grid_mapping" });
		const raman = (spec.domain as Record<string, unknown>).raman as Record<string, unknown>;
		const autofocus = raman.autofocus as Record<string, unknown>;
		autofocus.params = {
			...(autofocus.params as Record<string, unknown>),
			strategy: "fixed_absolute",
			zStartUm: 220,
			zEndUm: 300,
		};
		if (spec.plan.kind !== "point_list") {
			throw new Error("expected point_list mapping spec");
		}
		spec.plan.surfaceCorrection = {
			kind: "focus_plane",
			source: "manual_xyz_points",
			anchors: [
				{ anchorId: "p1", xUm: 0, yUm: 0, zUm: 250 },
				{ anchorId: "p2", xUm: 50_000, yUm: 0, zUm: 250 },
				{ anchorId: "p3", xUm: 0, yUm: 50_000, zUm: 250 },
			],
			coefficients: { a: 0, b: 0, c: 250 },
			validRegion: [
				{ anchorId: "p1", xUm: 0, yUm: 0 },
				{ anchorId: "p2", xUm: 50_000, yUm: 0 },
				{ anchorId: "p3", xUm: 0, yUm: 50_000 },
			],
			localAutofocusHalfRangeUm: 20,
		};
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-fixed-autofocus",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect(capturedAutofocusActions).toHaveLength(1);
		expect(capturedAutofocusActions[0]?.params?.strategy).toBe("fixed_absolute");
		expect(capturedAutofocusActions[0]?.params?.zStartUm).toBe(220);
		expect(capturedAutofocusActions[0]?.params?.zEndUm).toBe(300);
	});

	it("executes live bounded parameter search and stops early once acceptable conditions are confirmed", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		registerRamanLiveRuntime(
			cwd,
			createLiveRuntime(true, true, [
				{ saturated: false, snr: 12, targetPeakBaselineRatio: 1.8 },
				{ saturated: false, snr: 13, targetPeakBaselineRatio: 1.9 },
				{ saturated: true, snr: 1, targetPeakBaselineRatio: 0.2 },
			]),
		);
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const spec = createSinglePointSpec({ procedureId: "raman_parameter_search", maxAttempts: 3 });
		const proposalId = await proposeRun(extension, spec, context);

		const started = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-search",
			{
				proposalId,
				specHash: hashProcedureSpec(spec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(proposalId, spec),
			},
			undefined,
			undefined,
			context,
		);
		const runId = (started?.details as Record<string, unknown>).runId as string;
		const terminalState = await pollUntilTerminal(extension, runId, context, ["completed"]);

		expect(terminalState.status).toBe("completed");
		expect((terminalState.progress as Record<string, unknown>).completedUnits).toBe(2);

		const events = readRunEvents(cwd, runId).filter((event) => event.eventType === "unit_completed");
		expect(events).toHaveLength(2);
		expect(
			events.map(
				(event) => ((event.payload as Record<string, unknown>).acquisition ?? {}) as Record<string, unknown>,
			),
		).toEqual([
			expect.objectContaining({ laserPowerPercent: 0.01, integrationTimeMs: 1000, accumulations: 1 }),
			expect.objectContaining({ laserPowerPercent: 0.1, integrationTimeMs: 2000, accumulations: 2 }),
		]);
	});

	it("rejects live start when control is unavailable and enforces runtime laser and clearance hard-limits", async () => {
		const cwd = createTempCwd();
		tempRoots.push(cwd);
		registerRamanLiveRuntime(cwd, createLiveRuntime(true, false));
		const extension = loadExperimentExtension();
		const context = { cwd } as ExtensionToolContext;
		const safeSpec = createSinglePointSpec();
		const safeProposalId = await proposeRun(extension, safeSpec, context);

		const blockedStart = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-blocked",
			{
				proposalId: safeProposalId,
				specHash: hashProcedureSpec(safeSpec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: false,
				},
				operatorApproval: operatorApproval(safeProposalId, safeSpec),
			},
			undefined,
			undefined,
			context,
		);
		expect((blockedStart?.details as Record<string, unknown>).errorCode).toBe("control_not_available");

		registerRamanLiveRuntime(cwd, createLiveRuntime(true, true));

		const highPowerSpec = createSinglePointSpec({ laserPowerPercent: 3.2 });
		const highPowerProposalId = await proposeRun(extension, highPowerSpec, context);
		const highPowerStarted = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-power",
			{
				proposalId: highPowerProposalId,
				specHash: hashProcedureSpec(highPowerSpec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(highPowerProposalId, highPowerSpec),
			},
			undefined,
			undefined,
			context,
		);
		expect((highPowerStarted?.details as Record<string, unknown>).status).toBe("success");
		const highPowerRunId = (highPowerStarted?.details as Record<string, unknown>).runId as string;
		expect(highPowerRunId).toBeTypeOf("string");
		const highPowerTerminal = await pollUntilTerminal(extension, highPowerRunId, context, ["failed"]);
		expect((highPowerTerminal.errorState as Record<string, unknown>).errorCode).toBe("laser_power_limit_exceeded");

		const lowClearanceSpec = createSinglePointSpec({ pointZUm: 100 });
		const lowClearanceProposalId = await proposeRun(extension, lowClearanceSpec, context);
		const lowClearanceStarted = await extension.tools.get("approve_and_start_run")?.execute(
			"approve-live-clearance",
			{
				proposalId: lowClearanceProposalId,
				specHash: hashProcedureSpec(lowClearanceSpec as ProcedureSpec),
				executionMode: "live-supervised",
				admission: {
					preflightReady: true,
					controlAvailable: true,
				},
				operatorApproval: operatorApproval(lowClearanceProposalId, lowClearanceSpec),
			},
			undefined,
			undefined,
			context,
		);
		expect((lowClearanceStarted?.details as Record<string, unknown>).status).toBe("success");
		const lowClearanceRunId = (lowClearanceStarted?.details as Record<string, unknown>).runId as string;
		expect(lowClearanceRunId).toBeTypeOf("string");
		const lowClearanceTerminal = await pollUntilTerminal(extension, lowClearanceRunId, context, ["failed"]);
		expect((lowClearanceTerminal.errorState as Record<string, unknown>).errorCode).toBe(
			"objective_clearance_violation",
		);
	});
});
