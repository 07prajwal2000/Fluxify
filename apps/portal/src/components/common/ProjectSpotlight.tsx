import { humanReadableConnectorNames } from "@fluxify/server/src/api/v1/integrations/helpers";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { TbHome, TbLogout, TbPlugConnected, TbSwitchHorizontal } from "react-icons/tb";
import { matchCombo } from "@/components/canvas/actions/combo";
import {
	CanvasSpotlight,
	type SpotlightCommand,
	useSpotlightCommands,
} from "@/components/canvas/spotlight";
import { pagePath } from "@/components/canvas/spotlight/href";
import { IntegrationVariantIcon } from "@/components/integrations/IntegrationVariantIcon";
import { useTargetSpotlight } from "@/components/versions/useTargetSpotlight";
import { integrationsQuery, useIntegrationCatalog } from "@/query/integrationsQuery";
import { projectsQuery } from "@/query/projectsQuery";

type ProjectSpotlightProps = {
	isOpen: boolean;
	onOpenChange: (open: boolean) => void;
	onSignOut: () => void;
};

/** The spotlight (mod+k / mod+space) of every project page: the canvas one, minus the canvas. */
export function ProjectSpotlight({ isOpen, onOpenChange, onSignOut }: ProjectSpotlightProps) {
	const navigate = useNavigate();
	const { projectId } = useParams({ strict: false }) as { projectId?: string };
	const { data: projects } = projectsQuery.getAll.useQuery({ page: 1, perPage: 50 });
	const [query, setQuery] = useState("");
	// fetched on the first search, not on every page load; kept in cache after that
	const { data: integrations } = integrationsQuery.getBasicList.useQuery(
		projectId ?? "",
		isOpen && query.trim() !== "",
	);
	const catalog = useIntegrationCatalog(projectId ?? "");
	const close = () => onOpenChange(false);
	const shared = useSpotlightCommands({ actions: [], onClose: close, inPlace: true });
	// the route/workflow this page is about, if any: version history, commit, sandbox (#739)
	const target = useTargetSpotlight();

	const extra: SpotlightCommand[] = [
		{
			id: "nav-all-projects",
			title: "Go to: All Projects",
			subtitle: "Navigation",
			category: "Navigation",
			keywords: ["goto", "nav", "home", "projects", "back"],
			icon: <TbHome size={15} />,
			href: "/",
			onSelect: () => {
				close();
				navigate({ to: "/" });
			},
		},
		{
			id: "sign-out",
			title: "Sign out",
			subtitle: "Account",
			category: "Actions",
			keywords: ["sign out", "logout", "log out", "account"],
			icon: <TbLogout size={15} />,
			onSelect: () => {
				close();
				onSignOut();
			},
		},
	];
	for (const project of projects?.data ?? []) {
		if (project.id === projectId) continue;
		extra.push({
			id: `resource-project-${project.id}`,
			title: `Project: ${project.name}`,
			subtitle: "Switch project",
			description: project.description ?? undefined,
			category: "Resources",
			keywords: ["goto", "switch", "project", project.name],
			icon: <TbSwitchHorizontal size={15} />,
			href: pagePath("/$projectId/routes", { projectId: project.id }),
			onSelect: () => {
				close();
				navigate({ to: "/$projectId/routes", params: { projectId: project.id } });
			},
		});
	}
	for (const integration of integrations ?? []) {
		const groupName =
			humanReadableConnectorNames[integration.group as keyof typeof humanReadableConnectorNames] ??
			integration.group;
		extra.push({
			id: `resource-integration-${integration.id}`,
			title: `Integration: ${integration.name}`,
			subtitle: `${groupName} • ${integration.variant}`,
			category: "Resources",
			keywords: ["goto", "integration", integration.group, integration.variant, groupName],
			icon: (
				<IntegrationVariantIcon
					variant={integration.variant}
					group={integration.group}
					icon={catalog.iconOf(integration.variant, integration.group)}
					size={15}
				/>
			),
			href: pagePath("/$projectId/integrations/$integrationId", {
				projectId: projectId ?? "",
				integrationId: integration.id,
			}),
			onSelect: () => {
				close();
				navigate({
					to: "/$projectId/integrations/$integrationId",
					params: { projectId: projectId ?? "", integrationId: integration.id },
				});
			},
		});
	}
	const commands = [...shared, ...target.commands(), ...extra];

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (matchCombo(e, "mod+k") || matchCombo(e, "mod+space")) {
				e.preventDefault();
				onOpenChange(!isOpen);
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [isOpen, onOpenChange]);

	return (
		<>
			<CanvasSpotlight
				isOpen={isOpen}
				onOpenChange={onOpenChange}
				commands={commands}
				onQueryChange={setQuery}
			/>
			{target.dialogs}
		</>
	);
}

/**
 * The same spotlight for a page outside the project layout (the route and
 * workflow executions views), which owns its open state and signs out itself.
 */
export function ProjectSpotlightHost() {
	const navigate = useNavigate();
	const [isOpen, setIsOpen] = useState(false);
	return (
		<ProjectSpotlight
			isOpen={isOpen}
			onOpenChange={setIsOpen}
			onSignOut={async () => {
				// loaded here: the auth client reads the page origin as soon as it is imported
				const { authClient } = await import("@/lib/auth");
				await authClient.signOut();
				navigate({ to: "/login" });
			}}
		/>
	);
}
