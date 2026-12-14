import { integrationRegistry } from "@fluxify/adapters/integrations";
import { logger } from "@fluxify/common";
import { isIntegrationGroupName, UnknownIntegrationVariantError } from "@fluxify/sdk/integrations";
import { eq, isNull, or } from "drizzle-orm";
import { getAppConfigKeysFromData } from "../../api/v1/integrations/create/service";
import { integrationsGroupSchema } from "../../api/v1/integrations/schemas";
import { getDevTokenHash } from "../../api/v1/projects/settings/dev-token/service";
import { db } from "../../db";
import { putArtifact } from "../../db/natsKv";
import { integrationsEntity } from "../../db/schema";
import { EncryptionService } from "../../lib/encryption";
import type { FluxifyEnv } from "../../lib/env";
import { ENVIRONMENTS, missingIntegrationMessage } from "../../lib/envValues";
import { loadAppConfigFor } from "../../loaders/appconfigLoader";
import { configForEnv, resolveIntegrationConfig } from "../../loaders/integrationsLoader";
import { projectSettingsCache } from "../../loaders/projectSettingsLoader";
import { pluginVariantUnusable, syncProjectPluginVariants } from "../plugins/variants";
import type { ProjectConfigArtifact, ProjectConfigPayload } from "./artifacts";
import { projectConfigKey } from "./subjects";

const GROUP_FIELD = {
	[integrationsGroupSchema.enum.database]: "dbIntegrations",
	[integrationsGroupSchema.enum.kv]: "kvIntegrations",
	[integrationsGroupSchema.enum.observability]: "observabilityIntegrations",
	[integrationsGroupSchema.enum.ai]: "aiIntegrations",
	[integrationsGroupSchema.enum.queue]: "queueIntegrations",
} as const;

/**
 * What one worker needs for a project, as `env` sees it (#733): its app config,
 * and every integration resolved against that same environment's app config, so
 * `cfg:` references expand to the right values.
 *
 * Read from the rows, never from the admin's caches — those hold production
 * only. A development value that is not there is named in `missingValues`
 * rather than failing the build: it must stop the dev worker at use, and must
 * never stop production from getting its config.
 */
export async function buildProjectConfig(
	projectId: string,
	env: FluxifyEnv,
): Promise<ProjectConfigPayload> {
	const { config, missing } = await loadAppConfigFor(env, projectId);
	const appConfig = config[projectId] ?? {};
	const missingKeys = new Set(missing[projectId] ?? []);
	const groups: Record<
		(typeof GROUP_FIELD)[keyof typeof GROUP_FIELD] | "pluginIntegrations",
		Record<string, any>
	> = {
		dbIntegrations: {},
		kvIntegrations: {},
		observabilityIntegrations: {},
		aiIntegrations: {},
		queueIntegrations: {},
		pluginIntegrations: {},
	};
	const missingIntegrations: Record<string, string> = {};
	// apart from the above: reading one of these must not throw, see `unpickableReason`
	const missingObservability: Record<string, string> = {};
	// from the rows, not this replica's watch: an approval on another replica may not have arrived yet
	await syncProjectPluginVariants(projectId);

	// scoped, not every row: an artifact is per project, so shipping them all
	// would put every tenant's database password in every other tenant's worker.
	// Unowned rows are usable by every project (see ownsIntegration).
	const rows = await db
		.select()
		.from(integrationsEntity)
		.where(or(eq(integrationsEntity.projectId, projectId), isNull(integrationsEntity.projectId)));

	for (const row of rows) {
		// admin only for now (backups): no worker code reads object storage, so its keys stay home
		if (row.group === integrationsGroupSchema.enum.storage) continue;
		const field =
			GROUP_FIELD[row.group as keyof typeof GROUP_FIELD] ??
			(isIntegrationGroupName(row.group ?? "") ? "pluginIntegrations" : undefined);
		if (!field) continue;
		const unusable = row.projectId
			? pluginVariantUnusable(row.projectId, row.group!, row.variant ?? "", env)
			: undefined;
		if (unusable) {
			// kept, never dropped: using it fails and says the plugin is off
			missingIntegrations[row.id] = `${row.name}: ${unusable}`;
			continue;
		}
		if (!integrationRegistry.get(row.group!, row.variant ?? "", row.projectId ?? undefined)) {
			const reason = `${row.name}: ${new UnknownIntegrationVariantError(row.group!, row.variant ?? "").message}`;
			// as with a missing value: telemetry falls back to the console, anything else fails at use
			if (row.group === integrationsGroupSchema.enum.observability) {
				logger.warn(`[compiler] ${reason}`, "COMPILER");
				missingObservability[row.id] = reason;
			} else missingIntegrations[row.id] = reason;
			continue;
		}
		const stored = configForEnv(row, env);
		if (stored === null) {
			// telemetry is lost, never a failed request: a log destination with no
			// value is simply absent on the worker, so it is not guarded there
			if (row.group === integrationsGroupSchema.enum.observability) {
				logger.warn(
					`[compiler] ${missingIntegrationMessage(row.name)}, so logs go to the console`,
					"COMPILER",
				);
				missingObservability[row.id] = missingIntegrationMessage(row.name);
				continue;
			}
			missingIntegrations[row.id] = missingIntegrationMessage(row.name);
			continue;
		}
		const lacking = getAppConfigKeysFromData(stored).find((key) => missingKeys.has(key));
		if (lacking) {
			missingIntegrations[row.id] =
				`${missingIntegrationMessage(row.name)}: it reads app config key ${lacking}, which has no development value`;
			continue;
		}
		const resolved = resolveIntegrationConfig(
			row,
			row.projectId === projectId ? appConfig : undefined,
			env,
		);
		if (resolved) groups[field][row.id] = resolved;
		else if (row.group === integrationsGroupSchema.enum.observability)
			missingObservability[row.id] =
				`integration ${row.name}: its URL or credentials cannot be read`;
	}

	const payload: ProjectConfigPayload = {
		appConfig,
		...groups,
		projectSettings: (projectSettingsCache[projectId] ?? {}) as Record<string, string>,
	};
	const unpickable = Object.keys(missingObservability).length;
	if (missingKeys.size || Object.keys(missingIntegrations).length || unpickable) {
		payload.missingValues = {
			integrations: missingIntegrations,
			appConfig: [...missingKeys],
			...(unpickable && { observability: missingObservability }),
		};
	}
	// development only: production has no hash, so it refuses every token (#734)
	if (env === "development") payload.devTokenHash = await getDevTokenHash(projectId);
	return payload;
}

/**
 * Seals and publishes the project's config to every environment's bucket, each
 * with its own values. Sealed, not plaintext: KV would otherwise hold every
 * tenant's database password in the clear for anyone who can read the bucket.
 */
export async function publishProjectConfig(projectId: string) {
	for (const env of ENVIRONMENTS) {
		const payload = await buildProjectConfig(projectId, env);
		const artifact: ProjectConfigArtifact = {
			projectId,
			sealed: EncryptionService.encrypt(JSON.stringify(payload)),
			compiledAt: new Date().toISOString(),
		};
		await putArtifact(projectConfigKey(projectId), artifact, env);
	}
}
