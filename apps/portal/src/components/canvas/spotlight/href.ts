import { withBasePath } from "@/constants/routes";

/**
 * The portal path of a route pattern: `/$projectId/routes` + `{ projectId }`,
 * with a query string from `search`. No base path: the router adds it for
 * `navigate`, and `openInNewTab` adds it for a real URL.
 */
export function pagePath(
	to: string,
	params: Record<string, string | undefined> = {},
	search?: Record<string, string>,
) {
	const path = to.replace(/\$(\w+)/g, (_, key: string) => params[key] ?? "");
	return search ? `${path}?${new URLSearchParams(search)}` : path;
}

/**
 * Leaves the current page, and any unsaved edits on it, where it is.
 * A link click, not `window.open(url, "_blank", "noopener")`: a features string
 * makes browsers open a popup window instead of a tab. The click carries no
 * modifier keys on purpose: `link.click()` inherits them from the key press that
 * triggered it (Ctrl+Enter, here), and a modified click on a link can open a
 * new window or a background tab instead of a plain new tab.
 */
export function openInNewTab(path: string) {
	const link = document.createElement("a");
	link.href = withBasePath(path);
	link.target = "_blank";
	link.rel = "noopener noreferrer";
	link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
}
