import {
	CHAN_ON_INTEGRATION_CHANGE,
	CHAN_ON_PROJECT_SETTING_CHANGE,
	publishMessage,
	setCache,
} from "../../../../../../db/redis";
import { BadRequestError } from "../../../../../../errors/badRequestError";
import { NotFoundError } from "../../../../../../errors/notFoundError";
import { constructProjectSettingCacheKey } from "../../../../../../lib/project-settings";
import { audit, forgetProject } from "../../../../../../modules/audit";
import { hasRouteClaim } from "../../../../../../modules/orchestrator/claims";
import { GIT_KEY_PREFIX } from "../../../../../../modules/projectBackup/gitSettings";
import { getProjectSettingsKeys } from "../get-all/repository";
import {
	BACKUP_SCHEDULE_KEY_PREFIX,
	type ProjectSettingsKeyType,
	projectSettingsKeySchemaMap,
} from "../keySchemaMap";
import { testConnectionFn } from "./connection";
import { checkProjectExists, upsertProjectSettingKey } from "./repository";

export default async function handleRequest(
	projectId: string,
	payload: { key: string; value?: string },
) {
	const projectExists = await checkProjectExists(projectId);
	if (!projectExists) {
		throw new NotFoundError("Project not found");
	}

	const { key, value } = payload;
	const schemaMap = projectSettingsKeySchemaMap[key as ProjectSettingsKeyType];

	if (!schemaMap) {
		throw new BadRequestError("Invalid key");
	}
	if (key.startsWith(BACKUP_SCHEDULE_KEY_PREFIX) || key.startsWith(GIT_KEY_PREFIX)) {
		throw new BadRequestError("Change backup destinations in Project Settings > Backup.");
	}

	let finalValue = value;
	if (finalValue === undefined || finalValue === null || finalValue === "") {
		finalValue = schemaMap.defaultValue;
	}

	const parsed = schemaMap.schema.safeParse(finalValue);
	if (!parsed.success && finalValue !== schemaMap.defaultValue) {
		throw new BadRequestError(`Invalid value for key ${key}`);
	}

	if (
		finalValue &&
		(key === "settings.ai.agentConnectionId" ||
			key === "settings.ai.loggerConnectionId" ||
			key.startsWith("settings.telemetry."))
	) {
		const connectionTest = await testConnectionFn(
			key as ProjectSettingsKeyType,
			finalValue,
			projectId,
		);
		if (!connectionTest.success) {
			throw new BadRequestError(connectionTest.message);
		}
	}

	if (key === "settings.routing.subdomain" && !finalValue && (await hasRouteClaim(projectId))) {
		throw new BadRequestError(
			"This project has its own API node, which is reached through its subdomain. Release the node before removing the subdomain.",
		);
	}

	await upsertProjectSettingKey(projectId, key, finalValue);
	forgetProject(projectId);
	await audit.record({
		projectId,
		resourceType: "project",
		resourceId: projectId,
		action: "update",
		changedFields: [key],
		// switching audit logs off is itself logged, and so is switching them on
		...(key === "auditLogs.enabled" ? { project: { enabled: true } } : {}),
	});

	if (key === "settings.ai.agentConnectionId" && finalValue) {
		await publishMessage(CHAN_ON_INTEGRATION_CHANGE, finalValue);
	}

	const cacheKey = constructProjectSettingCacheKey(projectId);
	const settings = await getProjectSettingsKeys(projectId);

	const result: Record<string, string> = {};
	for (const s of settings) {
		result[s.key] = s.value;
	}
	const strResult = JSON.stringify(result);
	await Promise.all([
		setCache(cacheKey, strResult),
		publishMessage(CHAN_ON_PROJECT_SETTING_CHANGE, strResult),
	]);

	return { message: "Setting saved successfully" };
}
