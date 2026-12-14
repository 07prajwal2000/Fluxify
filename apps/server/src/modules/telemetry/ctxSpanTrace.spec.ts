import { afterEach, describe, expect, it } from "bun:test";
import { integrationRegistry } from "@fluxify/adapters/integrations";
import {
	BlockTypes,
	type BlockDTOType,
	compileGraph,
	customBlockNames,
	registerModuleBlock,
	unregisterBlock,
} from "@fluxify/blocks";
import { createOtlpTracerProvider, type TraceRunPayload } from "@fluxify/common/otlp";
import { integration } from "@fluxify/sdk/integrations";
import { toVariantDef } from "@fluxify/sdk/runtime";
import { hydrateIntegrations, OWNER_KEY } from "../../loaders/integrationsLoader";
import { hydrateProjectSettings } from "../../loaders/projectSettingsLoader";
import { exportTraceRun, resetProviders } from "./destinations";
import { RouteTraceRecorder } from "./routeRecorder";

const PROJECT = "proj-r5";
const TOOL = "acme/ai/tool";
const block = (id: string, type: string, data: object = {}): BlockDTOType => ({
	id,
	type,
	data,
	position: { x: 0, y: 0 },
});
const edge = (from: string, to: string, handle = "source") => ({
	id: `e-${from}-${to}`,
	from,
	to,
	fromHandle: "source",
	toHandle: `${from}-${handle}`,
});

afterEach(() => {
	for (const name of customBlockNames(PROJECT)) unregisterBlock(PROJECT, name);
});

/** entry -> TOOL (execute -> js "double") -> response; TOOL wraps its chain call in ctx.span */
async function recordRun() {
	const meta = { handles: { in: ["target"], out: ["source"], body: [{ name: "execute", corner: "bottom-left" }] } };
	registerModuleBlock(
		PROJECT,
		TOOL,
		async ({ ctx, executeHandle }) => ({
			output: await ctx.span!("outer", async () => {
				await ctx.span!("inner", (span) => span.setAttributes({ "tool.calls": 2 }), {
					attributes: { "gen_ai.request.model": "m1" },
				});
				return executeHandle!("execute", 4);
			}),
		}),
		meta as any,
	);
	const { run } = compileGraph(
		[
			block("1", BlockTypes.entrypoint),
			block("2", TOOL),
			block("3", BlockTypes.response, { httpCode: "200" }),
			block("4", BlockTypes.jsrunner, { value: "return input * 2" }),
		],
		[edge("1", "2"), edge("2", "3"), edge("2", "4", "execute")],
		{ projectId: PROJECT, blockMeta: { [TOOL]: meta as any }, tracing: true } as any,
	);
	const runs: TraceRunPayload[] = [];
	const recorder = new RouteTraceRecorder(
		{ projectId: PROJECT, routeId: "r", routeVersion: "v", method: "GET", path: "/t" },
		(payload) => runs.push(payload),
	);
	const ctx = {
		route: "/t",
		apiId: "a",
		projectId: PROJECT,
		vars: {},
		trace: recorder,
	} as any;
	const result = await run(ctx, {});
	recorder.complete("success", 200);
	return { result, payload: runs[0] };
}

describe("ctx.span through the recorder", () => {
	it("persists owner and parent", async () => {
		const { result, payload } = await recordRun();
		expect(result.output.body).toBe(8);
		const named = (name: string) => payload.spans.find((s) => s.blockName === name)!;
		const tool = payload.spans.find((s) => s.blockId === "2")!;

		// outer hangs off the block through the trace it was entered with; inner names outer
		expect(named("outer")).toMatchObject({ blockType: "span", parentSeq: tool.seq });
		expect(named("inner").metadata?.parent).toBe(named("outer").blockId);
		expect(named("outer").metadata?.parent).toBeUndefined();
		// the chain's span names the block that ran it, and stays on the block's canvas level
		const chain = payload.spans.find((s) => s.blockId === "4")!;
		expect(chain.metadata?.owner).toBe("2");
		expect(chain.parentSeq).toBeUndefined();
	});

	it("keeps a ctx.span's attributes in the run's metadata (#1171)", async () => {
		const { payload } = await recordRun();
		const named = (name: string) => payload.spans.find((s) => s.blockName === name)!;
		expect(named("inner").metadata?.attributes).toEqual({
			"gen_ai.request.model": "m1",
			"tool.calls": 2,
		});
		expect(named("outer").metadata?.attributes).toBeUndefined();
	});
});

describe("late spans", () => {
	it("counts spans recorded after completion and warns once per run", async () => {
		// the logger is a proxy, so read what it prints
		const printed: string[] = [];
		const write = process.stdout.write;
		process.stdout.write = ((chunk: string) => {
			printed.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			const recorder = new RouteTraceRecorder(
				{ projectId: "p", routeId: "r", routeVersion: "v", method: "GET", path: "/" },
				() => {},
			);
			recorder.complete("success");
			const late = { blockId: "x", blockType: "js", input: 1, output: 2, startedAt: 1, endedAt: 2 };
			for (let i = 0; i < 3; i++) recorder.recordSpan({ ...late, outcome: "success" });
			await new Promise((resolve) => setTimeout(resolve, 400));
		} finally {
			process.stdout.write = write;
		}
		const warned = printed.filter((line) => line.includes("recorded after the trace completed"));
		expect(warned).toHaveLength(1);
		expect(warned[0]).toContain("3 span(s)");
	});
});

/** a plugin's observability variant: its spans land in `ended`, or `tracer()` throws */
const ended: { name: string }[] = [];
function pluginVariant(name: string, broken = false) {
	const def = integration({
		name: `acme/o11y/${name}`,
		label: name,
		icon: "./icon.svg",
		group: "observability",
		variant: name,
		config: {},
		connect: () => ({
			logInfo() {},
			logWarn() {},
			logError() {},
			tracer(scope = "test") {
				if (broken) throw new Error("tracer is down");
				const processor = {
					onStart() {},
					onEnd: (span: { name: string }) => void ended.push(span),
					forceFlush: async () => {},
					shutdown: async () => {},
				};
				return createOtlpTracerProvider({
					url: "http://unused.test",
					serviceName: "test",
					processor,
					randomIds: true,
				}).getTracer(scope);
			},
		}),
	});
	integrationRegistry.register(toVariantDef(def), PROJECT);
}
pluginVariant("acme-traces");
pluginVariant("acme-broken", true);

/** makes `config` the project's traces destination */
function useDestination(config: object) {
	hydrateIntegrations(PROJECT, {
		observability: { dest: { group: "observability", ...config, [OWNER_KEY]: PROJECT } },
	});
	hydrateProjectSettings(PROJECT, { "settings.telemetry.tracesConnectionId": "dest" });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe("the project's traces destination", () => {
	it("sends route and built-in block spans through a plugin's tracer (#1173)", async () => {
		useDestination({ variant: "acme-traces" });
		ended.length = 0;
		const { payload } = await recordRun();
		exportTraceRun(payload);
		await settle();

		const names = ended.map((span) => span.name);
		expect(names).toContain("GET /t");
		for (const type of [BlockTypes.entrypoint, BlockTypes.jsrunner, BlockTypes.response, TOOL])
			expect(names.some((name) => name.startsWith(type))).toBe(true);
		expect(ended).toHaveLength(payload.spans.length + 1);
	});

	it("still sends a built-in destination its spans over OTLP", async () => {
		const bodies: string[] = [];
		const collector = Bun.serve({
			port: 0,
			async fetch(request) {
				bodies.push(`${new URL(request.url).pathname} ${await request.text()}`);
				return Response.json({});
			},
		});
		useDestination({ variant: "Open Telemetry", baseUrl: `http://localhost:${collector.port}` });
		ended.length = 0;
		const { payload } = await recordRun();
		exportTraceRun(payload);
		await resetProviders(); // flushes the batch
		await collector.stop(true);

		expect(bodies.join()).toContain("/v1/traces");
		expect(bodies.join()).toContain("GET /t");
		expect(ended).toHaveLength(0);
	});

	it("logs a plugin tracer that throws and does not fail the run", async () => {
		useDestination({ variant: "acme-broken" });
		const printed: string[] = [];
		const write = process.stdout.write;
		process.stdout.write = ((chunk: string) => {
			printed.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			const { result, payload } = await recordRun();
			expect(() => exportTraceRun(payload)).not.toThrow();
			await settle();
			expect(result.output.body).toBe(8);
		} finally {
			process.stdout.write = write;
		}
		expect(printed.join()).toContain("tracer is down");
	});
});
