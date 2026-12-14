import type { ReactNode } from "react";

export type SpotlightCategory =
	| "Actions"
	| "Navigation"
	| "Blocks"
	| "Resources"
	| "Integrations"
	| "Help";

export type SpotlightCommand = {
	id: string;
	title: string;
	subtitle?: string;
	description?: string;
	category: SpotlightCategory;
	keywords?: string[];
	icon?: ReactNode;
	shortcut?: string;
	disabled?: boolean;
	disabledReason?: string;
	/**
	 * The portal path (no base path, query string allowed) of the page this
	 * command opens. Ctrl+Enter opens it in a new tab; a command without one
	 * does the same on Ctrl+Enter as on Enter.
	 */
	href?: string;
	onSelect: () => void;
};
