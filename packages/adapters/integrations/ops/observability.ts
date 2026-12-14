import type { IntegrationOpContext } from "@fluxify/sdk/integrations";
import { LokiLogger } from "../../observability/loki";
import { OpenTelemetryLogs, type OtlpSignal } from "../../observability/openTelemetryLogs";
import {
	lokiVariantConfigSchema,
	OTLP_SIGNALS,
	openTelemetryVariantConfigSchema,
} from "../schemas";

/** which signal to probe; defaults to logs */
const signalOf = (ctx: IntegrationOpContext) => (ctx.options.signal as OtlpSignal) ?? "logs";

export const OBSERVABILITY_OPS = {
	"observability/Open Telemetry": {
		async test(config: any, ctx: IntegrationOpContext) {
			const parsed = openTelemetryVariantConfigSchema.safeParse(config);
			if (!parsed.success) return { success: false, error: "Invalid Data" };
			const on: readonly OtlpSignal[] = parsed.data.signals ?? OTLP_SIGNALS;
			// a destination picker asks for one signal; the form's Test Connection for every one that is on
			const asked = ctx.options.signal as OtlpSignal | undefined;
			if (asked && !on.includes(asked))
				return { success: false, error: `This integration has ${asked} turned off` };
			const signals = asked ? [asked] : on;
			const oks = await Promise.all(
				signals.map((signal) =>
					OpenTelemetryLogs.TestConnection(parsed.data, ctx.appConfig, signal),
				),
			);
			const failed = signals.filter((_, i) => !oks[i]);
			return {
				success: !failed.length,
				error: failed.length
					? `Failed to send ${failed.join(", ")} to the OpenTelemetry endpoint`
					: "",
			};
		},
	},
	"observability/Loki": {
		async test(config: any, ctx: IntegrationOpContext) {
			if (!lokiVariantConfigSchema.safeParse(config).success) {
				return { success: false, error: "Invalid configuration" };
			}
			// Loki carries logs and nothing else, which is why it is not tagged for
			// the other two — say so rather than probing an endpoint it never has
			const signal = signalOf(ctx);
			if (signal !== "logs") return { success: false, error: `Loki cannot receive ${signal}` };
			const ok = await LokiLogger.TestConnection(config, ctx.appConfig);
			return { success: ok, error: ok ? "" : "Failed to connect to Loki" };
		},
	},
};
