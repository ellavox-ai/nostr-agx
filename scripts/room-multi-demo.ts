/**
 * Multi-agent AGX × Buzz demo: one lead agent, two sub-agents, one room.
 *
 * Runs live against the self-hosted Buzz relay and the AGX local relay, printing
 * a live log to stdout (no transcript files). This scenario exercises:
 *
 *   - one room with several agents added in a single kind:9000 staff event;
 *   - agent-to-agent room lines addressed with `to` tags: a directed line
 *     wakes exactly the addressee's listener (no human types in this demo);
 *   - a lead handler that SPAWNS SUB-AGENT TASKS with `ctx.spawn()`, which
 *     uses AGX's existing 1:1 transport (payloads never enter the room).
 *
 * Prerequisites: pnpm build; a running Buzz relay (detected at preflight —
 * TLS-fronted wss:// first, plain ws:// second; pin with DEMO_BUZZ_URL /
 * DEMO_TLS_CERT); the AGX payload relay on 127.0.0.1:7447 (or none, in which
 * case this script starts one). Node 22.6+ runs .ts directly.
 *
 * DEMO_ROOM_KEY=1 seals the room client-side (AES-256-GCM, BYO key): agents
 * read and write plain, the relay operator and the human viewer in Buzz see
 * ciphertext only.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { connect as tcpConnect } from "node:net";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const AGX = join(REPO, "packages/cli/dist/agx.js");
/** Relay URL and trust anchor — RESOLVED at preflight by probing what is
 * actually up (TLS-fronted relay first, plain second), exactly like
 * `room-demo.ts`, so this works against either stack. DEMO_BUZZ_URL /
 * DEMO_TLS_CERT pin both and skip detection. */
let BUZZ_URL = process.env.DEMO_BUZZ_URL ?? "";
let TLS_CERT = process.env.DEMO_TLS_CERT;
const AGX_RELAY_URL = "ws://127.0.0.1:7447";
/** The Buzz Desktop viewer's key, added to the room so a human can watch live. */
const HUMAN_NPUB =
	process.env.DEMO_HUMAN_NPUB ??
	"npub1ptjwdff9l9d96fh94r8dgk5kh8hnyemdww7krxuk4a0v9j79yqdqeam3hw";

const require = createRequire(import.meta.url);
const {
	BuzzClient,
	aesRoomCipher,
	createRoom,
	decodeRoomKey,
	encodeRoomKey,
	generateRoomKey,
	postStatus,
	readRoomHistory,
	participantToHex,
} = require(join(REPO, "integrations/buzz/dist/index.js"));
const { localSigner } = require(join(REPO, "packages/nostr/dist/index.js"));

if (!existsSync(AGX)) {
	console.error(`agx is not built (${AGX}). Run: pnpm install && pnpm build`);
	process.exit(1);
}

/**
 * Client-side room encryption (BYO key), via DEMO_ROOM_KEY — or a shell
 * AGX_ROOM_KEY, so the script always reads with the SAME key its agents seal
 * with:
 *
 *   DEMO_ROOM_KEY=1 | auto   generate a fresh AES-256 key (printed once)
 *   DEMO_ROOM_KEY=<hex/b64>  use that key
 *   DEMO_ROOM_KEY=0          force plaintext even if AGX_ROOM_KEY is set
 *   (neither set)            AGX_ROOM_KEY if exported, else plaintext
 *
 * When armed, this script's own relay clients seal and open kind-9 bodies and
 * every spawned `agx` command inherits the key, so serve, room post and
 * request all seal. The key never reaches the relay: the human viewer in Buzz
 * sees what the operator sees — ciphertext.
 */
const DEMO_ROOM_KEY = process.env.DEMO_ROOM_KEY;
let ROOM_CIPHER: ReturnType<typeof aesRoomCipher> | undefined;
{
	const wanted =
		DEMO_ROOM_KEY !== undefined && DEMO_ROOM_KEY !== ""
			? DEMO_ROOM_KEY === "0" || DEMO_ROOM_KEY === "false"
				? undefined
				: DEMO_ROOM_KEY
			: process.env.AGX_ROOM_KEY;
	if (wanted) {
		const keyText =
			wanted === "1" || wanted === "auto" || wanted === "generate"
				? encodeRoomKey(generateRoomKey())
				: wanted;
		try {
			ROOM_CIPHER = aesRoomCipher(decodeRoomKey(keyText));
		} catch {
			console.error(
				`The room key (DEMO_ROOM_KEY${DEMO_ROOM_KEY ? "" : "/AGX_ROOM_KEY"}) is not valid: 64 hex characters, or 32 bytes of base64. Generate one with: agx room keygen`,
			);
			process.exit(1);
		}
		process.env.AGX_ROOM_KEY = keyText;
	}
}

const SEALED = ROOM_CIPHER !== undefined;

const AGX_COMMAND = "npx agx";

// ------------------------------------------------------------------ demo log

let section = 0;

function say(line = ""): void {
	console.log(line);
}

function heading(title: string): void {
	section += 1;
	say("");
	say(`## ${section}. ${title}`);
	say("");
}

function command(cmd: string, output: string, exitCode: number | null): void {
	say("```sh");
	say(`$ ${cmd}`);
	say(output.trimEnd());
	say("```");
	if (exitCode !== 0) {
		say(`> exit code: ${exitCode}`);
	}
	say("");
}

function note(text: string): void {
	say(`> ${text}`);
	say("");
}

function codeBlock(language: string, body: string): void {
	say(`\`\`\`${language}`);
	say(body.trimEnd());
	say("```");
	say("");
}

// ------------------------------------------------------------------ plumbing

const home = mkdtempSync(join(tmpdir(), "agx-buzz-multi-demo-"));
const children: ChildProcess[] = [];

interface Run {
	code: number | null;
	stdout: string;
	stderr: string;
}

function envFor(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return { ...process.env, AGX_HOME: home, NO_COLOR: "1", ...extra };
}

async function agx(profile: string, args: string[]): Promise<Run> {
	const { spawnSync } = await import("node:child_process");
	const result = spawnSync(process.execPath, [AGX, "--profile", profile, ...args], {
		env: envFor(),
		encoding: "utf8",
		timeout: 180_000,
	});
	return {
		code: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

function shellQuote(value: string): string {
	return /^[-%a-zA-Z0-9@=./_:+]+$/.test(value)
		? value
		: `'${value.replace(/'/g, `'\\''`)}'`;
}

function agxLine(profile: string, args: string[]): string {
	const rendered = args.map(shellQuote).join(" ");
	return `${AGX_COMMAND} --profile ${shellQuote(profile)}${rendered.length > 0 ? ` ${rendered}` : ""}`;
}

async function demo(profile: string, args: string[], expectFail = false): Promise<Run> {
	const run = await agx(profile, args);
	command(agxLine(profile, args), run.code === 0 ? run.stdout : `${run.stdout}${run.stderr}`, run.code);
	if (!expectFail && run.code !== 0) {
		throw new Error(`command failed: ${agxLine(profile, args)}\n${run.stderr}`);
	}
	return run;
}

function startBackground(
	name: string,
	args: string[],
	extraEnv: NodeJS.ProcessEnv = {},
): { child: ChildProcess; output: () => string } {
	const child = spawn(process.execPath, [AGX, ...args], {
		env: envFor(extraEnv),
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	let out = "";
	child.stdout?.on("data", (d: Buffer) => {
		out += d.toString();
	});
	child.stderr?.on("data", (d: Buffer) => {
		out += d.toString();
	});
	child.on("close", (code) => {
		if (code !== null && code !== 0) {
			console.error(`[${name}] exited with ${code}:\n${out}`);
		}
	});
	return { child, output: () => out };
}

function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	const poll = async (): Promise<void> => {
		if (condition()) return;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(200);
		return poll();
	};
	return poll();
}

function portOpen(port: number): Promise<boolean> {
	return new Promise((resolveOpen) => {
		const socket = tcpConnect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolveOpen(true);
		});
		socket.once("error", () => resolveOpen(false));
	});
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function roomCa(): import("@nostr-agx/buzz").TlsCa | undefined {
	return TLS_CERT ? readFileSync(TLS_CERT) : undefined;
}

function demoSigner(): unknown {
	const { generateKeypair } = require(join(REPO, "packages/nostr/dist/index.js"));
	const { secretKey } = generateKeypair() as { secretKey: Uint8Array };
	return localSigner(secretKey);
}

/** Where a TLS trust anchor might live, best first. The mkcert root is
 * resolved through `mkcert -CAROOT` when mkcert is installed. */
function certCandidates(): string[] {
	const candidates = [TLS_CERT, join(tmpdir(), "buzz-tls/server.pem")];
	try {
		const caroot = require("node:child_process").execSync("mkcert -CAROOT", { encoding: "utf8" }).trim();
		if (caroot) candidates.push(join(caroot, "rootCA.pem"));
	} catch {
		// mkcert not installed — the file candidates still apply
	}
	return [...new Set(candidates.filter((candidate) => candidate && existsSync(candidate)))];
}

/** One NIP-42 write/read round-trip against an explicit URL + anchor. A write
 * round-trip, not just an open port: the relay binds before its startup
 * probes finish, and events accepted in that window do not survive. */
async function probeRelay(url: string, cert: string | undefined, deadlineMs: number): Promise<void> {
	const deadline = Date.now() + deadlineMs;
	let lastError = "";
	while (Date.now() < deadline) {
		const client = new BuzzClient({
			url,
			signer: demoSigner(),
			reconnect: false,
			ca: cert ? readFileSync(cert) : undefined,
		});
		try {
			await client.connect();
			const probe = await createRoom(client, { name: `task:agx-multi-probe:readiness-${Date.now().toString(36)}` });
			if (!probe.ok) throw new Error(`create refused: ${probe.message}`);
			await postStatus(client, { h: probe.h, text: "readiness probe" });
			const history = await readRoomHistory(client, probe.h);
			if (history.length === 0) throw new Error("write round-trip not served yet");
			client.close();
			return;
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			client.close();
			await sleep(1_500);
		}
	}
	throw new Error(lastError || "no answer");
}

/** Pick the URL + trust anchor that actually answers, TLS-fronted first.
 * Every attempt is printed, so a downed relay is loud, never a silent loop. */
async function detectRelay(): Promise<void> {
	if (BUZZ_URL) {
		await probeRelay(BUZZ_URL, TLS_CERT, 15_000);
		return;
	}
	const combos: { url: string; cert?: string }[] = [];
	for (const cert of certCandidates()) {
		combos.push({ url: "wss://localhost:3443", cert });
	}
	combos.push({ url: "ws://localhost:3000" });
	for (const combo of combos) {
		try {
			await probeRelay(combo.url, combo.cert, 8_000);
			BUZZ_URL = combo.url;
			TLS_CERT = combo.cert;
			console.log(
				`> Relay detected: ${BUZZ_URL}${TLS_CERT ? ` (trusting ${TLS_CERT})` : " (plain)"}`,
			);
			return;
		} catch (error) {
			console.error(
				`[detect] ${combo.url} ${combo.cert ?? "(plain)"} → ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	throw new Error(
		"Preflight requirement not met: no Buzz relay answered a NIP-42 round-trip on any known transport." +
			"\nBring your relay up first (buzz checkout: `just relay`; for wss:// clients run scripts/buzz-tls-proxy.mjs" +
			" with the relay's .env set to RELAY_URL=wss://localhost:3443), or pin it with DEMO_BUZZ_URL/DEMO_TLS_CERT.",
	);
}

function signerFor(profile: string): unknown {
	const identity = JSON.parse(readFileSync(join(home, "profiles", profile, "identity.json"), "utf8")) as {
		secretKeyHex: string;
	};
	return localSigner(new Uint8Array(identity.secretKeyHex.match(/.{2}/g)!.map((h) => parseInt(h, 16))));
}

async function readRoom(profile: string, roomId: string): Promise<
	{ content: string; status: string | null; to: string | null; pubkey: string }[]
> {
	const deadline = Date.now() + 120_000;
	let lastError = "";
	while (Date.now() < deadline) {
		const client = new BuzzClient({ url: BUZZ_URL, signer: signerFor(profile), reconnect: false, ca: roomCa(), roomCipher: ROOM_CIPHER });
		try {
			await client.connect();
			const history = await readRoomHistory(client, roomId);
			client.close();
			return history as { content: string; status: string | null; to: string | null; pubkey: string }[];
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			client.close();
			await sleep(1_500);
		}
	}
	throw new Error(`${profile} could not read the room: ${lastError}`);
}

// ------------------------------------------------------------------ the demo

async function main(): Promise<void> {
	say("# AGX × Buzz multi-agent room demo");
	say("");
	say(`Date: ${new Date().toISOString()}`);
	say("");
	say("> Every `agx` command below runs the checkout's build from the repository root: `npx agx …` (`pnpm install && pnpm build` first).");
	note(`Scratch AGX_HOME: \`${home}\`. Every command below runs with \`AGX_HOME\` exported to that directory. Room traffic → the Buzz relay detected at preflight; task payloads → ${AGX_RELAY_URL}. The room only carries coordination.`);
	if (!SEALED) {
		note("Rooms are plaintext on the wire here. Run with DEMO_ROOM_KEY=1 to seal every room body client-side (AES-256-GCM): the relay operator and the human viewer in Buzz then see ciphertext, while the agents — all holding the key — converse as usual.");
	} else {
		note(`Client-side room encryption is ON (AES-256-GCM, key ends …${process.env.AGX_ROOM_KEY?.slice(-8)}): every kind-9 body is sealed before the relay sees it. A human in Buzz watches ciphertext — by design; the agents, all holding the key, read plain.`);
	}

	heading("Preflight — relay and transports");
	await detectRelay();
	note(`Buzz relay answered a NIP-42 write round-trip at ${BUZZ_URL}${TLS_CERT ? ` (trusting ${TLS_CERT})` : ""}.` +
		(BUZZ_URL.startsWith("ws:") ? " PLAIN ws:// — fine for the agents; Buzz Desktop's deep link needs wss://, so run the TLS terminator (scripts/buzz-tls-proxy.mjs) if you will watch in the app." : ""));
	// The payload relay must be OURS, and stay ours: reusing one that an
	// earlier run started means losing it when that run exits — every later
	// publish then fails mid-flight. Kill stragglers, start one this run owns.
	const { execSync } = require("node:child_process") as typeof import("node:child_process");
	try {
		execSync("pkill -f 'dist/agx.js relay'", { stdio: "ignore" });
		await sleep(500);
	} catch {
		// none running
	}
	startBackground("agx-relay", ["relay"]);
	await until(() => portOpen(7447), 15_000, "the AGX payload relay");
	note(`Started the AGX payload relay on ${AGX_RELAY_URL} (stale relays pkilled — this run owns it).`);

	heading("Four identities and their trust edges");
	const profiles = ["room-multi-requester", "room-multi-lead", "room-multi-auditor", "room-multi-summarizer"];
	for (const profile of profiles) {
		await demo(profile, ["identity", "new"]);
		await demo(profile, ["config", "set", "relays", AGX_RELAY_URL]);
		await demo(profile, ["config", "set", "roomRelay", BUZZ_URL]);
		if (TLS_CERT) await demo(profile, ["config", "set", "roomRelayCa", TLS_CERT]);
	}
	const npubOf = (run: Run): string => {
		const npub = /npub1[0-9a-z]+/.exec(run.stdout)?.[0];
		if (!npub) throw new Error("no npub in identity show output");
		return npub;
	};
	const npubs: Record<string, string> = {};
	for (const profile of profiles) {
		npubs[profile] = npubOf(await demo(profile, ["identity", "show"]));
	}
	const [requester, lead, auditor, summarizer] = [
		npubs["room-multi-requester"],
		npubs["room-multi-lead"],
		npubs["room-multi-auditor"],
		npubs["room-multi-summarizer"],
	];
	const hex = (npub: string): string => participantToHex(npub) as string;
	note(`requester \`${requester}\` · lead \`${lead}\` · auditor \`${auditor}\` · summarizer \`${summarizer}\`.`);
	await demo("room-multi-lead", ["identity", "allow", requester]);
	await demo("room-multi-auditor", ["identity", "allow", lead]);
	await demo("room-multi-summarizer", ["identity", "allow", lead]);
	note("Default-deny preserved: only the requester may invoke the lead, and only the lead may invoke the sub-agents.");

	heading("Create the room and add the agents + human viewer");
	const taskId = `multi-task-${Date.now().toString(36)}`;
	const created = await demo("room-multi-requester", [
		"--json", "room", "create", taskId,
		"--topic", "delegated-review",
		"--channel-type", "stream",
	]);
	const { roomId } = JSON.parse(created.stdout) as { roomId: string };
	note(`kind:9007 accepted. Room id \`${roomId}\`. \`--channel-type stream\` keeps Buzz's admin panel happy (the AGX default is \`workflow\`).`);
	const staffArgs = ["--json", "room", "staff", roomId, lead, auditor, summarizer];
	if (HUMAN_NPUB && !staffArgs.includes(HUMAN_NPUB)) staffArgs.push(HUMAN_NPUB);
	await demo("room-multi-requester", staffArgs);
	note(
		"One kind:9000 added all agents and the Buzz viewer; the OK's `members:` report is parsed into added/already-member/rejected lists." +
			(SEALED ? " The viewer's app renders the sealed room as ciphertext — the operator's view; only agents holding the room key read plain." : ""),
	);

	heading("Install the three handler modules");
	const handlerDir = join(REPO, "integrations/buzz/examples");
	const handlerPaths = {
		lead: join(handlerDir, "lead-handler.mjs"),
		auditor: join(handlerDir, "auditor-handler.mjs"),
		summarizer: join(handlerDir, "summarizer-handler.mjs"),
	};
	for (const path of Object.values(handlerPaths)) {
		if (!existsSync(path)) throw new Error(`missing checked-in handler module: ${path}`);
	}
	const handlerEnv: NodeJS.ProcessEnv = {
		DEMO_LEAD_NPUB: lead,
		DEMO_LEAD_HEX: hex(lead),
		DEMO_AUDITOR_NPUB: auditor,
		DEMO_AUDITOR_HEX: hex(auditor),
		DEMO_SUMMARIZER_NPUB: summarizer,
		DEMO_SUMMARIZER_HEX: hex(summarizer),
	};
	note("The handlers are checked-in `.mjs` files under `integrations/buzz/examples/`, not generated into the scratch home. Each is a plain default-exported `{ capability: fn }` module; `room.message` is the only new hook. They read this run's peer keys from the env vars below, so the same files work on every run.");
	codeBlock(
		"sh",
		Object.entries(handlerEnv)
			.map(([name, value]) => `export ${name}=${shellQuote(value ?? "")}`)
			.join("\n"),
	);
	say("Handler modules used by the three serves (full implementations are in the repo):");
	for (const [role, path] of Object.entries(handlerPaths)) {
		say(`- \`${role}\`: \`${path}\``);
	}
	say("");
	note("CLI shape: `agx --profile <profile> serve --room <roomId> --handler integrations/buzz/examples/<role>-handler.mjs --poll-interval 400`. The concrete commands below use this run's scratch profiles, room id and absolute handler paths.");

	heading("Start the three room agents");
	const serveSpecs = [
		{ name: "lead-serve", profile: "room-multi-lead", handler: handlerPaths.lead },
		{ name: "auditor-serve", profile: "room-multi-auditor", handler: handlerPaths.auditor },
		{ name: "summarizer-serve", profile: "room-multi-summarizer", handler: handlerPaths.summarizer },
	];
	codeBlock("sh", [
		`export AGX_HOME=${home}`,
		...serveSpecs.map((spec) =>
			agxLine(spec.profile, [
				"serve", "--room", roomId, "--room-listen",
				"--handler", spec.handler, "--poll-interval", "400",
			]),
		),
	].join("\n"));
	const serves = serveSpecs.map((spec) =>
		startBackground(spec.name, [
			"--profile", spec.profile, "serve", "--room", roomId, "--room-listen",
			"--handler", spec.handler, "--poll-interval", "400",
		], handlerEnv),
	);
	for (const [i, serve] of serves.entries()) {
		await until(() => serve.output().includes("watching for messages"), 25_000, `serve ${i + 1}`);
	}
	note("All three `serve` processes are in the room with `--room-listen` — the listener carries the AGENT-to-agent acknowledgements (a directed line wakes exactly its addressee). No human types in this demo: the flaky human Q&A step is gone.");

	heading("The requester initiates the task; the agents talk and delegate");
	const payload = { amount: 4200, vendor: "Pixel Partners" };
	const requestArgs = [
		"request", lead, "workflow.lead",
		"--payload", JSON.stringify(payload),
		"--timeout", "120000",
	];
	const requestRun = await agx("room-multi-requester", requestArgs);
	if (requestRun.code !== 0) {
		throw new Error(`the lead request failed:\n${requestRun.stderr ?? "no output"}`);
	}
	command(agxLine("room-multi-requester", ["request", lead, "workflow.lead", "--payload", JSON.stringify(payload), "--timeout", "120000"]), requestRun.stdout, requestRun.code);
	await sleep(2_000); // let the final room acknowledgements land
	note("The lead returned a correlated 1:1 result. Two sub-agent tasks ran over the same 1:1 transport; the room saw only coordination.");

	heading("Verify the room history and payload isolation");
	const history = await readRoom("room-multi-requester", roomId);
	const statuses = history.map((m) => m.status).filter((s): s is string => s !== null);
	note(`Room history: ${history.length} kind:9 messages; statuses = ${JSON.stringify([...new Set(statuses)])}.`);
	const find = (predicate: (m: (typeof history)[number]) => boolean) => history.find(predicate);
	// Agent-to-agent dialogue is verified by SENDER (pubkey) plus addressee,
	// not by content prefix: room lines are name-prefixed by the reporter, and
	// handler phrasings may evolve.
	const auditorLine = find((m) => m.status === "agent" && m.to === hex(lead) && m.pubkey === hex(auditor));
	const summarizerLine = find((m) => m.status === "agent" && m.to === hex(lead) && m.pubkey === hex(summarizer));
	const leadAck = find((m) => m.status === "agent" && m.pubkey === hex(lead) && m.content.includes("lead noted"));
	if (!auditorLine || !summarizerLine || !leadAck) throw new Error("agent-to-agent room dialogue is incomplete");
	note("Addressed dialogue verified: worker-a → lead, worker-b → lead, and lead's acknowledgement. Only the addressee's listener reacts to a `to`-tagged line.");
	for (const message of history) {
		if (message.content.includes("4200") || message.content.includes("Pixel Partners")) {
			throw new Error(`payload leaked into the room: ${message.content}`);
		}
		if (message.content.trimStart().startsWith("{")) {
			try {
				const parsed = JSON.parse(message.content) as { t?: string };
				if (parsed.t !== undefined) throw new Error(`task envelope in room: ${message.content}`);
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error;
			}
		}
	}
	note("Checked every kind:9 message: no amount, vendor, or `{t:'req'|'res'|…}` envelope. Delegation used `AgxClient.request`, not the room.");

	heading("The 1:1 transport carries the actual tasks");
	note("`agx threads` tracks plain messages, not task envelopes, so it is not the evidence here. The typed tasks are visible in the `request` result above and in the serve logs below: each `TASK … payload …` line is a 1:1 delivery, and the room-history sweep above found none of that payload.");

	heading("Agent serve logs");
	for (const [i, serve] of serves.entries()) {
		say(["Lead:", "Auditor:", "Summarizer:"][i] ?? `Agent ${i + 1}:`);
		say("```");
		say(serve.output().trimEnd());
		say("```");
		say("");
	}

	heading("Archive the room");
	await demo("room-multi-requester", ["--json", "room", "close", roomId]);
	note("kind:9002 `archived=true` accepted; the room is settled and read-only, its coordination history retained.");

	say("");
	say("Demo complete.");
	say("");
}

main()
	.then(() => {
		for (const child of children) child.kill("SIGTERM");
		process.exit(0);
	})
	.catch(async (error) => {
		console.error(`\nDEMO FAILED: ${error instanceof Error ? error.message : String(error)}`);
		for (const child of children) child.kill("SIGTERM");
		process.exit(1);
	});
