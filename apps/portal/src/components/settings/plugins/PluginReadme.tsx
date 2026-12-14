import { Spinner } from "@fluxify/components";
import { MarkdownViewer } from "@/components/ai/MarkdownViewer";
import { pluginsQuery } from "@/query/pluginsQuery";
import type { Plugin } from "@/services/plugins";

/**
 * The README of the version on the page, written by the plugin's author and
 * shown before anyone approves it: rendered as untrusted Markdown.
 */
export function PluginReadme({ projectId, plugin }: { projectId: string; plugin: Plugin }) {
	const { data, isError } = pluginsQuery.readme.useQuery(projectId, plugin.name, plugin.integrity);
	if (isError) return <p className="text-sm text-danger">Could not load the README.</p>;
	if (!data) return <Spinner size="sm" />;
	return data.readme ? (
		<MarkdownViewer content={data.readme} untrusted />
	) : (
		<p className="text-sm text-muted">This plugin has no README.</p>
	);
}
