import { integrationRegistry } from "@fluxify/adapters/integrations";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../../../../../db";
import { integrationsEntity } from "../../../../../../db/schema";
import type { ProjectSettingsKeyType } from "../keySchemaMap";

/** the signal each destination key takes; the legacy logger key is logs */
export const SIGNAL_OF: Partial<Record<ProjectSettingsKeyType, string>> = {
	"settings.ai.loggerConnectionId": "logs",
	"settings.telemetry.logsConnectionId": "logs",
	"settings.telemetry.tracesConnectionId": "traces",
	"settings.telemetry.metricsConnectionId": "metrics",
};

export async function testConnectionFn(
	key: ProjectSettingsKeyType,
	value: string,
	projectId: string,
): Promise<{ success: boolean; message: string }> {
	switch (key) {
		case "settings.ai.agentConnectionId": {
			const result = await db
				.select({ id: integrationsEntity.id })
				.from(integrationsEntity)
				.where(
					and(
						eq(integrationsEntity.id, value),
						inArray(integrationsEntity.variant, integrationRegistry.names("ai")),
					),
				);
			if (result.length === 0) {
				return { success: false, message: "Invalid connection ID" };
			}
			break;
		}
		case "settings.ai.loggerConnectionId":
		case "settings.telemetry.logsConnectionId":
		case "settings.telemetry.tracesConnectionId":
		case "settings.telemetry.metricsConnectionId": {
			const [row] = await db
				.select({
					name: integrationsEntity.name,
					variant: integrationsEntity.variant,
					config: integrationsEntity.config,
				})
				.from(integrationsEntity)
				.where(
					and(
						eq(integrationsEntity.id, value),
						eq(integrationsEntity.projectId, projectId),
						// aliases included: a row created before a rename is still a valid destination
						inArray(
							integrationsEntity.variant,
							integrationRegistry.names("observability", projectId),
						),
					),
				);
			if (!row) {
				return { success: false, message: "Invalid connection ID" };
			}
			// the signals it has on (#1196): an integration that does not take this one is refused
			const signal = SIGNAL_OF[key]!;
			const tags = integrationRegistry.tags("observability", row.variant!, projectId, row.config);
			if (!tags.includes(signal)) {
				return { success: false, message: `'${row.name}' does not take ${signal}` };
			}
			break;
		}
		default: {
			break;
		}
	}
	return { success: true, message: "" };
}
