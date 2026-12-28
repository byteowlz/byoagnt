import { SessionClient, webSocketChannel } from "@byoagnt/client";

const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const client = new SessionClient("ses_example");
let socket: WebSocket | undefined;
const output = get<HTMLPreElement>("state"),
	status = get<HTMLOutputElement>("status");
client.subscribe((state) => {
	status.textContent = state.connected
		? state.attachment
			? "Attached"
			: "Connected; detached"
		: "Disconnected";
	output.textContent = JSON.stringify(state, null, 2);
	for (const button of document.querySelectorAll<HTMLButtonElement>("[data-action]"))
		button.disabled = !state.connected;
});
get<HTMLButtonElement>("connect").onclick = () => {
	const input = get<HTMLInputElement>("secret"),
		secret = input.value;
	input.value = "";
	if (!secret) {
		status.textContent = "Enter the host secret first";
		return;
	}
	socket?.close();
	socket = new WebSocket(new URL("/session", location.href).href.replace(/^http/, "ws"), [
		"byoagnt.v0",
		`bearer.${secret}`,
	]);
	const next = socket;
	next.onopen = () => client.connect(webSocketChannel(next));
	next.onerror = () => {
		status.textContent = "Connection refused";
	};
};
get<HTMLButtonElement>("disconnect").onclick = () => {
	client.disconnect();
	socket?.close();
};
get<HTMLButtonElement>("submit").onclick = () => {
	const input = get<HTMLInputElement>("prompt");
	client.submit("prompt", input.value);
	input.value = "";
};
get<HTMLButtonElement>("write").onclick = () => client.write("app.note", { text: "Passive browser note" });
get<HTMLButtonElement>("abort").onclick = () => client.abort();
get<HTMLButtonElement>("detach").onclick = () => client.detach();
get<HTMLButtonElement>("attach").onclick = () => client.attach();
