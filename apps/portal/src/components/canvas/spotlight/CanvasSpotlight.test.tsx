import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// DOM only for this file; RTL reads `document` on import, so load it after.
GlobalRegistrator.register();
Element.prototype.scrollIntoView = () => {};

const { cleanup, fireEvent, render, within } = await import("@testing-library/react");
const { CanvasSpotlight } = await import("./CanvasSpotlight");
const { BASE_PATH } = await import("@/constants/routes");

// a new tab is a clicked `target=_blank` link; `window.open` with features can open a popup window
const opened: { href: string; target: string; rel: string; modified: boolean }[] = [];
// the click carries no modifiers, or Ctrl+Enter would become a Ctrl+click on the link.
// The link is never attached to the page, so its event is caught on the link itself.
const click = spyOn(HTMLAnchorElement.prototype, "dispatchEvent").mockImplementation(function (
	this: HTMLAnchorElement,
	e: Event,
) {
	opened.push({
		href: this.getAttribute("href") ?? "",
		target: this.target,
		rel: this.rel,
		modified: (e as MouseEvent).ctrlKey || (e as MouseEvent).metaKey || (e as MouseEvent).shiftKey,
	});
	return true;
});
const open = spyOn(window, "open").mockImplementation(() => null);
beforeEach(() => {
	opened.length = 0;
	click.mockClear();
	open.mockClear();
});
afterEach(cleanup);
afterAll(() => {
	GlobalRegistrator.unregister();
});

function setup() {
	const link = mock();
	const action = mock();
	const onOpenChange = mock();
	render(
		<CanvasSpotlight
			isOpen
			onOpenChange={onOpenChange}
			commands={[
				{
					id: "link",
					title: "Go to: Integrations",
					category: "Navigation",
					href: "/p1/integrations/new?group=db&variant=pg",
					onSelect: link,
				},
				{ id: "action", title: "Sign out", category: "Actions", onSelect: action },
			]}
		/>,
	);
	return { link, action, onOpenChange };
}

const field = () => within(document.body).getByPlaceholderText(/Type a command/);

// the list shows Actions before Navigation: the action is first, the link second
test("Enter runs the command and opens no tab", () => {
	const { link, onOpenChange } = setup();
	fireEvent.keyDown(field(), { key: "ArrowDown" });
	fireEvent.keyDown(field(), { key: "Enter" });
	expect(link).toHaveBeenCalledTimes(1);
	expect(opened).toEqual([]);
	expect(open).not.toHaveBeenCalled();
	expect(onOpenChange).not.toHaveBeenCalled();
});

test("Ctrl+Enter on a link opens it in a new tab with the base path and query, and closes", () => {
	const { link, onOpenChange } = setup();
	fireEvent.keyDown(field(), { key: "ArrowDown" });
	fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
	expect(opened).toEqual([
		{
			href: `${BASE_PATH}/p1/integrations/new?group=db&variant=pg`,
			target: "_blank",
			rel: "noopener noreferrer",
			modified: false,
		},
	]);
	expect(open).not.toHaveBeenCalled();
	expect(onOpenChange).toHaveBeenCalledWith(false);
	expect(link).not.toHaveBeenCalled();
});

test("Ctrl+Enter on a command that is not a link does what Enter does", () => {
	const { action } = setup();
	fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
	expect(action).toHaveBeenCalledTimes(1);
	expect(opened).toEqual([]);
	expect(open).not.toHaveBeenCalled();
});

test("the footer hints at Ctrl+Enter", () => {
	setup();
	expect(within(document.body).getByText("Ctrl")).toBeTruthy();
	expect(within(document.body).getByText("New tab")).toBeTruthy();
});
