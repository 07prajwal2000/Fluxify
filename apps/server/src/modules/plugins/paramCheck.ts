import { integrationRegistry } from "@fluxify/adapters/integrations";
import type { Param } from "@fluxify/sdk/blocks";
import { integrationKindCovers, tagsAllowed, variantAllowed } from "@fluxify/sdk/integrations";
import { eq } from "drizzle-orm";
import { type DbTransactionType, db } from "../../db";
import { integrationsEntity } from "../../db/schema";

/**
 * What every plugin resource kind with params (a block on a canvas, a plugin
 * trigger) checks of an `integration` param's value, written once: the
 * integration belongs to the project, is of the param's kind, one of its
 * `variants` and has its `tags`, and the resource was granted it.
 */

type IntegrationParam = Extract<Param, { type: "integration" }>;
export type ParamOwner = { label: string; granted: readonly string[] };
/** `tags`: the variant's, from the registry, narrowed by the integration's saved signals */
export type Found = { name: string; group: string; variant: string; tags: readonly string[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** the integration `id` names in `projectId`, or undefined */
export async function projectIntegration(
	id: string,
	projectId: string,
	tx?: DbTransactionType,
): Promise<Found | undefined> {
	// the id column is a uuid: anything else is an error from Postgres, not a 400
	if (!UUID.test(id)) return undefined;
	const [row] = await (tx ?? db)
		.select({
			projectId: integrationsEntity.projectId,
			name: integrationsEntity.name,
			group: integrationsEntity.group,
			variant: integrationsEntity.variant,
			config: integrationsEntity.config,
		})
		.from(integrationsEntity)
		.where(eq(integrationsEntity.id, id))
		.limit(1);
	if (!row || (row.projectId ?? projectId) !== projectId) return undefined;
	const group = row.group ?? "";
	const variant = row.variant ?? "";
	// the saved config's: an OTLP integration with traces off is not tagged traces (#1196)
	const tags = integrationRegistry.tags(group, variant, projectId, row.config);
	return { name: row.name ?? id, group, variant, tags };
}

/** why `param` cannot take `integration`, or undefined when it can */
export function integrationParamProblem(
	owner: ParamOwner,
	param: IntegrationParam,
	{ name, group, variant, tags }: Found,
) {
	if (!integrationKindCovers(param.kind, group, variant))
		return `integration "${name}" is ${group}/${variant}, not a ${param.kind}`;
	if (!variantAllowed(param.variants, group, variant))
		return `integration "${name}" is ${variant}; this field takes only ${param.variants!.join(", ")}`;
	if (!tagsAllowed(param.tags, tags))
		return `integration "${name}" is ${variant}; this field takes only integrations tagged ${param.tags!.join(", ")}`;
	if (!owner.granted.some((k) => integrationKindCovers(k, group, variant)))
		return `${owner.label} was not granted ${group}/${variant} integrations`;
}

/**
 * `integrationParamProblem` for the id a param holds: an id naming nothing in
 * the project is refused too (not a uuid of this project, or deleted), unless
 * `unknownOk`: an import carries the ids of the project it came from.
 */
export async function integrationValueProblem(
	owner: ParamOwner,
	param: IntegrationParam,
	id: string,
	projectId: string,
	tx?: DbTransactionType,
	unknownOk = false,
) {
	const found = await projectIntegration(id, projectId, tx);
	if (found) return integrationParamProblem(owner, param, found);
	return unknownOk ? undefined : `no integration ${id} in this project`;
}
