import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TailscaleStartOptions } from "@nostr-agx/tailscale";
import {
	DEFAULT_TAILSCALE_API_BASE_URL,
	getProfile,
	updateProfile,
} from "../lib/config.js";
import { getCredential, setCredential } from "../lib/credentials.js";
import { createIdentity } from "../lib/identity.js";
import { configPath, tailscaleSecretsPath } from "../lib/paths.js";
import { setRuntimeForTests } from "../lib/runtime.js";
import { setStdinForTests } from "../lib/stdin.js";
import {
	saveTailscaleSecret,
	setTailscaleStarterForTests,
} from "../lib/tailscale/index.js";
import { TAILNETS_MINT_SCOPE } from "../lib/tailscale/ellaworx.js";
import { AgxCliError, configError, EXIT } from "../lib/errors.js";
import { secretRollbackFailed } from "./tailscale.js";
import { type HeldConfigLock, holdConfigLockUntilSomeoneWaits, PATIENT_TEST_MS } from "../test/config-lock-helpers.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";
import { CONTRACT, type MockIndexServer, type MockResponse, startMockIndexServer } from "../test/mock-index-server.js";

const KEY = "tskey-auth-k1234567890CNTRL-abcdefghijklmnop";
const CLIENT_SECRET = "oauth-client-secret-value";
const PROXY_URL = "socks5h://agx:secret@127.0.0.1:49152";
const REDACTED_PROXY_URL = "socks5h://redacted@127.0.0.1:49152";

interface StartedCall {
	options: TailscaleStartOptions;
	stopped: boolean;
}

let box: ReturnType<typeof sandbox>;
let calls: StartedCall[];
let restoreStarter: (() => void) | null = null;

/** Install a fake bundled launcher; the CLI must never shell out to `tailscale`. */
function fakeStarter(): void {
	calls = [];
	restoreStarter = setTailscaleStarterForTests(async (options) => {
		const call: StartedCall = { options, stopped: false };
		calls.push(call);
		return {
			url: PROXY_URL,
			stop: async () => {
				call.stopped = true;
			},
		};
	});
}

beforeEach(() => {
	box = sandbox();
	calls = [];
	delete process.env.TS_AUTHKEY;
});
afterEach(() => {
	restoreStarter?.();
	restoreStarter = null;
	box.restore();
});

async function withStdin<T>(input: string | null, fn: () => Promise<T>): Promise<T> {
	const restore = setStdinForTests(input);
	try {
		return await fn();
	} finally {
		restore();
	}
}

/** The SDK resolves providers before handing options to the launcher. */
function resolvedKey(call: StartedCall): string | undefined {
	return call.options.authKey;
}

describe("agx tailscale enable", () => {
	it("--no-up stores the opt-in and the key privately, without starting a proxy", async () => {
		fakeStarter();
		const run = await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--no-up"),
		);
		expect(run.code, run.stderr).toBe(0);
		expect(calls).toHaveLength(0);

		const profile = getProfile("default");
		expect(profile.tailscale).toMatchObject({
			enabled: true,
			authMode: "key",
			stateDir: null,
			ephemeral: true,
		});

		const secretPath = tailscaleSecretsPath("default");
		expect(statSync(secretPath).mode & 0o777).toBe(0o600);
		expect(readFileSync(secretPath, "utf8")).toContain(KEY);
		expect(readFileSync(configPath(), "utf8")).not.toContain(KEY);
		expect(`${run.stdout}${run.stderr}`).not.toContain(KEY);
	});

	it("starts and stops the SDK proxy with the configured hostname and key", async () => {
		fakeStarter();
		const run = await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--json"),
		);
		expect(run.code, run.stderr).toBe(0);
		expect(calls).toHaveLength(1);
		expect(calls[0].options.hostname).toBe("agx-default");
		expect(calls[0].options.ephemeral).toBe(true);
		expect(resolvedKey(calls[0])).toBe(KEY);
		expect(calls[0].stopped).toBe(true);
		expect(`${run.stdout}${run.stderr}`).toContain(REDACTED_PROXY_URL);
		expect(`${run.stdout}${run.stderr}`).not.toContain(PROXY_URL);
		expect(`${run.stdout}${run.stderr}`).not.toContain(KEY);
		expect(jsonDocuments(run.stdout).at(-1)).toMatchObject({
			profile: "default",
			enabled: true,
			authMode: "key",
			hostname: "agx-default",
			relayProxy: REDACTED_PROXY_URL,
		});
	});

	it("stores an OAuth client id in config and the secret privately", async () => {
		fakeStarter();
		const run = await withStdin(CLIENT_SECRET, () =>
			agx(
				"tailscale",
				"enable",
				"--oauth-url",
				"https://auth.example.test/token",
				"--oauth-client-id",
				"client-id",
				"--oauth-client-secret-stdin",
				"--oauth-scope",
				"auth_keys",
				"--no-up",
			),
		);
		expect(run.code, run.stderr).toBe(0);
		expect(calls).toHaveLength(0);
		const profile = getProfile("default");
		expect(profile.tailscale.authMode).toBe("oauth");
		expect(profile.tailscale.oauth).toMatchObject({
			tokenUrl: "https://auth.example.test/token",
			clientId: "client-id",
			scope: "auth_keys",
		});
		const secretPath = tailscaleSecretsPath("default");
		expect(readFileSync(secretPath, "utf8")).toContain(CLIENT_SECRET);
		expect(readFileSync(configPath(), "utf8")).not.toContain(CLIENT_SECRET);
		expect(`${run.stdout}${run.stderr}`).not.toContain(CLIENT_SECRET);
	});

	it("refuses both auth routes at once (exit 2)", async () => {
		const run = await withStdin(`${KEY}\n${CLIENT_SECRET}`, () =>
			agx(
				"tailscale",
				"enable",
				"--auth-key-stdin",
				"--oauth-url",
				"https://auth.example.test/token",
				"--oauth-client-id",
				"client-id",
				"--oauth-client-secret-stdin",
			),
		);
		expect(run.code).toBe(2);
		expect(getProfile("default").tailscale.enabled).toBe(false);
	});

	it("refuses to join when no route was given on a terminal (exit 2)", async () => {
		const run = await withStdin(null, () => agx("tailscale", "enable"));
		expect(run.code).toBe(2);
		expect(run.stderr).toMatch(/No Tailscale auth route was given/);
		expect(getProfile("default").tailscale.enabled).toBe(false);
	});
});

describe("agx tailscale control server (Headscale and friends)", () => {
	const CONTROL = "https://headscale.internal";

	beforeEach(() => {
		delete process.env.AGX_TAILSCALE_CONTROL_URL;
	});
	afterEach(() => {
		delete process.env.AGX_TAILSCALE_CONTROL_URL;
	});

	it("--control-url is stored, reaches the launcher, and shows in status", async () => {
		fakeStarter();
		const run = await withStdin(KEY, () =>
			agx(
				"tailscale",
				"enable",
				"--auth-key-stdin",
				"--control-url",
				CONTROL,
				"--json",
			),
		);
		expect(run.code, run.stderr).toBe(0);
		expect(getProfile("default").tailscale.controlUrl).toBe(`${CONTROL}/`);
		expect(calls).toHaveLength(1);
		expect(calls[0].options.controlUrl).toBe(`${CONTROL}/`);
		expect(jsonDocuments(run.stdout).at(-1)).toMatchObject({
			controlUrl: `${CONTROL}/`,
		});
	});

	it("the default is unchanged when the URL is not set", async () => {
		fakeStarter();
		const run = await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--json"),
		);
		expect(run.code, run.stderr).toBe(0);
		expect(getProfile("default").tailscale.controlUrl).toBeNull();
		expect(calls[0].options.controlUrl).toBeUndefined();
		expect(jsonDocuments(run.stdout).at(-1)).toMatchObject({ controlUrl: null });
	});

	it("http on a loopback host is accepted, https anywhere is, nothing else is", async () => {
		fakeStarter();
		await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--control-url", "http://127.0.0.1:8080", "--no-up"),
		);
		expect(getProfile("default").tailscale.controlUrl).toBe("http://127.0.0.1:8080/");

		const plainHttp = await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--control-url", "http://headscale.internal", "--no-up"),
		);
		expect(plainHttp.code).toBe(3);
		expect(plainHttp.stderr).toMatch(/must be https, or http on a loopback host/);
		// The refused value was not stored.
		expect(getProfile("default").tailscale.controlUrl).toBe("http://127.0.0.1:8080/");

		const malformed = await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--control-url", "headscale.internal", "--no-up"),
		);
		expect(malformed.code).toBe(3);
		expect(malformed.stderr).toMatch(/not a valid URL/);
	});

	it("rejects credentials and fragments in --control-url without echoing the value", async () => {
		for (const value of [
			"https://alice:s3cret@headscale.internal",
			"https://headscale.internal/#s3cret",
		]) {
			const run = await withStdin(KEY, () =>
				agx("tailscale", "enable", "--auth-key-stdin", "--control-url", value, "--no-up"),
			);
			expect(run.code).toBe(3);
			expect(run.stderr).not.toContain(value);
		}
	});

	it("an empty --control-url clears the stored value", async () => {
		fakeStarter();
		await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--control-url", CONTROL, "--no-up"),
		);
		const run = await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--control-url", "", "--json"),
		);
		expect(run.code, run.stderr).toBe(0);
		expect(getProfile("default").tailscale.controlUrl).toBeNull();
	});

	it("AGX_TAILSCALE_CONTROL_URL wins over the profile and reaches the launcher", async () => {
		fakeStarter();
		await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--control-url", CONTROL, "--no-up"),
		);
		process.env.AGX_TAILSCALE_CONTROL_URL = "https://headscale.env";
		const run = await agx("tailscale", "up", "--json");
		expect(run.code, run.stderr).toBe(0);
		expect(calls).toHaveLength(1);
		expect(calls[0].options.controlUrl).toBe("https://headscale.env/");
		expect(jsonDocuments(run.stdout).at(-1)).toMatchObject({
			controlUrl: "https://headscale.env/",
		});
	});

	it("an invalid env var is a config error when the node starts", async () => {
		fakeStarter();
		process.env.AGX_TAILSCALE_CONTROL_URL = "http://headscale.internal";
		const run = await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin"),
		);
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/AGX_TAILSCALE_CONTROL_URL/);
		// The config error comes from resolving the profile before any node
		// starts; the stored opt-in stays, as for any failed verification.
		expect(calls).toHaveLength(0);
	});

	it("rejects credentials and fragments in AGX_TAILSCALE_CONTROL_URL without echoing the value", async () => {
		fakeStarter();
		for (const value of [
			"https://alice:s3cret@headscale.env",
			"https://headscale.env/#s3cret",
		]) {
			process.env.AGX_TAILSCALE_CONTROL_URL = value;
			const run = await withStdin(KEY, () =>
				agx("tailscale", "enable", "--auth-key-stdin"),
			);
			expect(run.code).toBe(3);
			expect(run.stderr).not.toContain(value);
			expect(calls).toHaveLength(0);
		}
	});

	it("passes the normalized control URL to the launcher", async () => {
		fakeStarter();
		await withStdin(KEY, () =>
			agx(
				"tailscale",
				"enable",
				"--auth-key-stdin",
				"--control-url",
				"http://0x7f.1:8080",
			),
		);
		expect(getProfile("default").tailscale.controlUrl).toBe(
			"http://127.0.0.1:8080/",
		);
		expect(calls[0].options.controlUrl).toBe("http://127.0.0.1:8080/");
	});
});

describe("agx tailscale status", () => {
	it("reports readiness without printing the stored key", async () => {
		fakeStarter();
		await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--no-up"),
		);
		const run = await agx("tailscale", "status", "--json");
		expect(run.code, run.stderr).toBe(0);
		const payload = jsonDocuments(run.stdout).at(-1) as {
			enabled: boolean;
			authReady: boolean;
			storedAuthKey: boolean;
			hostname: string;
			stateDir: string | null;
		};
		expect(payload).toMatchObject({
			enabled: true,
			authReady: true,
			storedAuthKey: true,
			hostname: "agx-default",
			stateDir: null,
		});
		expect(`${run.stdout}${run.stderr}`).not.toContain(KEY);
		expect(calls).toHaveLength(0);
	});

	it("reports not ready before enabling", async () => {
		const run = await agx("tailscale", "status", "--json");
		expect(run.code, run.stderr).toBe(0);
		expect(jsonDocuments(run.stdout).at(-1)).toMatchObject({
			enabled: false,
			authReady: false,
		});
	});
});

describe("agx tailscale up / disable", () => {
	it("up uses a one-off key without storing it and stops the proxy", async () => {
		fakeStarter();
		await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--no-up"),
		);
		calls = [];
		const OTHER = "tskey-auth-k0000000000CNTRL-zyxwvutsrqponmlk";
		const run = await withStdin(OTHER, () =>
			agx("tailscale", "up", "--auth-key-stdin", "--hostname", "agx-other", "--json"),
		);
		expect(run.code, run.stderr).toBe(0);
		expect(calls).toHaveLength(1);
		expect(calls[0].options.hostname).toBe("agx-other");
		expect(resolvedKey(calls[0])).toBe(OTHER);
		expect(calls[0].stopped).toBe(true);
		expect(`${run.stdout}${run.stderr}`).not.toContain(OTHER);
		expect(readFileSync(tailscaleSecretsPath("default"), "utf8")).toContain(KEY);
		expect(readFileSync(tailscaleSecretsPath("default"), "utf8")).not.toContain(OTHER);
	});

	it("disable turns the opt-in off and forgets secrets without a node command", async () => {
		fakeStarter();
		await withStdin(KEY, () =>
			agx("tailscale", "enable", "--auth-key-stdin", "--no-up"),
		);
		calls = [];
		const run = await agx("tailscale", "disable", "--forget", "--json");
		expect(run.code, run.stderr).toBe(0);
		expect(getProfile("default").tailscale.enabled).toBe(false);
		expect(existsSync(tailscaleSecretsPath("default"))).toBe(false);
		expect(calls).toHaveLength(0);
		expect(jsonDocuments(run.stdout).at(-1)).toMatchObject({
			profile: "default",
			enabled: false,
			forgot: true,
		});
	});
});

describe("agx tailscale while another agx command is writing config.json", () => {
	// Each test starts another process that holds the config lock, waits until the command under
	// test is queued behind it, changes config.json and lets go. A command that read the profile
	// before it asked for the lock then writes back a copy that is out of date.
	let held: HeldConfigLock | undefined;

	afterEach(() => {
		held?.child.kill("SIGKILL");
		held = undefined;
	});

	async function enabledProfile(): Promise<void> {
		fakeStarter();
		const run = await withStdin(KEY, () => agx("tailscale", "enable", "--auth-key-stdin", "--no-up"));
		expect(run.code, run.stderr).toBe(0);
		calls = [];
	}

	it("disable keeps a hostname another command stored while it waited for the lock", async () => {
		await enabledProfile();
		held = await holdConfigLockUntilSomeoneWaits('c.profiles.default.tailscale.hostname = "agx-from-another";');

		const run = await agx("tailscale", "disable");

		expect(run.code, run.stderr).toBe(0);
		expect(await held.sawWaiter).toBe(true);
		expect(getProfile("default").tailscale).toMatchObject({ enabled: false, hostname: "agx-from-another" });
	}, PATIENT_TEST_MS);

	it("up does not switch Tailscale back on when a disable finished while it waited for the lock", async () => {
		await enabledProfile();
		held = await holdConfigLockUntilSomeoneWaits("c.profiles.default.tailscale.enabled = false;");

		const run = await agx("tailscale", "up", "--hostname", "agx-new");

		expect(run.code, run.stderr).toBe(0);
		expect(await held.sawWaiter).toBe(true);
		expect(getProfile("default").tailscale).toMatchObject({ enabled: false, hostname: "agx-new" });
	}, PATIENT_TEST_MS);

	it("enable keeps a state directory another command stored while it waited for the lock", async () => {
		await enabledProfile();
		held = await holdConfigLockUntilSomeoneWaits('c.profiles.default.tailscale.stateDir = "/state/from-another";');

		const run = await agx("tailscale", "enable", "--no-up", "--hostname", "agx-next");

		expect(run.code, run.stderr).toBe(0);
		expect(await held.sawWaiter).toBe(true);
		expect(getProfile("default").tailscale).toMatchObject({
			enabled: true,
			hostname: "agx-next",
			stateDir: "/state/from-another",
		});
	}, PATIENT_TEST_MS);

	it("disable also keeps an allowlist entry another command added while it waited", async () => {
		await enabledProfile();
		const peer = createIdentity().publicKey;
		held = await holdConfigLockUntilSomeoneWaits(`c.profiles.default.allow.push(${JSON.stringify(peer)});`);

		const run = await agx("tailscale", "disable");

		expect(run.code, run.stderr).toBe(0);
		expect(await held.sawWaiter).toBe(true);
		expect(getProfile("default").allow).toEqual([peer]);
		expect(getProfile("default").tailscale.enabled).toBe(false);
	}, PATIENT_TEST_MS);

	it("up with no other writer stores the new hostname and leaves the rest as it was", async () => {
		await enabledProfile();
		const before = getProfile("default").tailscale;

		const run = await agx("tailscale", "up", "--hostname", "agx-new");

		expect(run.code, run.stderr).toBe(0);
		expect(getProfile("default").tailscale).toEqual({ ...before, hostname: "agx-new" });
	});
});

describe("agx tailscale enable --ellaworx (mint the OAuth client with the login key)", () => {
		const CLIENT_SECRET = "ellaworx-client-secret-value";
		const TOKEN_URL = "https://app.ellaworks.ai/api/tailnet/oauth/token";
		const ACME_TAILNET = "acme-robots.ts.net";
		const MINT_SCOPES = [...CONTRACT.scopes, TAILNETS_MINT_SCOPE];

		let mock: MockIndexServer;

		beforeEach(async () => {
			mock = await startMockIndexServer();
		});

		afterEach(async () => {
			await mock.close();
		});

		/** Store a login for the mock server, with the given scopes. */
		async function login(scopes: string[] | null): Promise<void> {
			const key = mock.addKey({
				scoped: scopes !== null,
				scopes: scopes ?? [],
				clientId: "agx",
				hostLabel: "test-host",
			});
			setCredential("default", {
				apiBaseUrl: mock.origin,
				apiKey: key.key,
				apiKeyId: key.id,
				source: "login",
				clientId: "agx",
				organization: { ...CONTRACT.deviceToken.success.organization },
				user: { id: "u_1", email: "a•••@acme.com" },
				scopes,
				expiresAt: null,
				createdAt: new Date().toISOString(),
			});
		}

		/** The tailnet procedures, with the §1.11 scope enforced. */
		function serveTailnets(
			tailnets: Array<{ id: string; name: string; tailnet: string }>,
			credential?: Record<string, unknown>,
			onList?: () => void,
		): void {
			mock.setRpc("tailnets/list", (_input, key) => {
				if (!key.scopes.includes(TAILNETS_MINT_SCOPE)) {
					return structuredClone(CONTRACT.rpcErrors.INSUFFICIENT_SCOPE) as MockResponse;
				}
				onList?.();
				return { output: tailnets };
			});
			mock.setRpc("tailnetCredentials/create", (input, key) => {
				if (!key.scopes.includes(TAILNETS_MINT_SCOPE)) {
					return structuredClone(CONTRACT.rpcErrors.INSUFFICIENT_SCOPE) as MockResponse;
				}
				return { output: { ...credential, tailnet: (input as { tailnet: string }).tailnet } };
			});
		}

		const CREDENTIAL = {
			name: "agx:test-host",
			clientId: "etc_abc123def456",
			clientSecret: CLIENT_SECRET,
			tokenUrl: TOKEN_URL,
			tokenAuth: "basic",
			apiBaseUrl: null,
		};

		it("--no-up stores the minted OAuth client; the secret is only in tailscale.json (0600)", async () => {
			fakeStarter();
			await login([...MINT_SCOPES]);
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				CREDENTIAL,
			);
			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up", "--json");
			expect(run.code, run.stderr).toBe(0);
			expect(calls).toHaveLength(0);

			const profile = getProfile("default");
			expect(profile.tailscale).toMatchObject({
				enabled: true,
				authMode: "oauth",
			});
			expect(profile.tailscale.oauth).toMatchObject({
				tokenUrl: TOKEN_URL,
				clientId: "etc_abc123def456",
				tokenAuth: "basic",
				tailnet: ACME_TAILNET,
			});

			const secretPath = tailscaleSecretsPath("default");
			expect(statSync(secretPath).mode & 0o777).toBe(0o600);
			expect(readFileSync(secretPath, "utf8")).toContain(CLIENT_SECRET);
			expect(readFileSync(configPath(), "utf8")).not.toContain(CLIENT_SECRET);
			expect(`${run.stdout}${run.stderr}`).not.toContain(CLIENT_SECRET);
			expect(jsonDocuments(run.stdout).at(-1)).toMatchObject({
				profile: "default",
				enabled: true,
				authMode: "oauth",
				source: "ellaworx",
				tailnet: ACME_TAILNET,
				clientId: "etc_abc123def456",
			});
			// The credential is named after the host, server side.
			const create = mock.calls("/api/rpc/tailnetCredentials/create")[0];
			expect((create?.body as { json?: { hostLabel?: string } })?.json?.hostLabel).toBe(hostname());
		});

		it("starts and stops the proxy to verify the minted credentials", async () => {
			fakeStarter();
			await login([...MINT_SCOPES]);
			const tokenUrl = TOKEN_URL;
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				{ ...CREDENTIAL, tokenUrl },
			);
			// The broker's token endpoint (EL-465) answers with the key itself.
			const AUTH_KEY = "tskey-auth-k0000000000CNTRL-zyxwvutsrqponmlk";
			const restoreFetch = setRuntimeForTests({
				fetch: (async (input: string | URL | Request, init?: RequestInit) => {
					const url = String(input instanceof Request ? input.url : input);
					if (url === tokenUrl) {
						return new Response(JSON.stringify({ authKey: AUTH_KEY }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					return fetch(input, init);
				}) as typeof fetch,
			});
			try {
				const run = await agx("tailscale", "enable", "--ellaworx", "--json");
				expect(run.code, run.stderr).toBe(0);
				expect(calls).toHaveLength(1);
				expect(calls[0].options.hostname).toBe("agx-default");
				expect(calls[0].options.authKey).toBe(AUTH_KEY);
				expect(calls[0].stopped).toBe(true);
				expect(`${run.stdout}${run.stderr}`).not.toContain(CLIENT_SECRET);
				expect(`${run.stdout}${run.stderr}`).not.toContain(AUTH_KEY);
			} finally {
				restoreFetch();
			}
		});

		it("prompts when there is more than one tailnet, on a terminal", async () => {
			fakeStarter();
			await login([...MINT_SCOPES]);
			serveTailnets(
				[
					{ id: "ta_1", name: "Acme Robots", tailnet: "acme-robots.ts.net" },
					{ id: "ta_2", name: "Acme Drones", tailnet: "acme-drones.ts.net" },
				],
				CREDENTIAL,
			);
			const restore = setStdinForTests("2\n", { tty: true });
			try {
				const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
				expect(run.code, run.stderr).toBe(0);
				expect(run.stderr).toContain("Acme Drones");
				expect(getProfile("default").tailscale.oauth).toMatchObject({
					clientId: "etc_abc123def456",
					tailnet: "acme-drones.ts.net",
				});
			} finally {
				restore();
			}
		});

		it("without a terminal, several tailnets exit 6 with the list and the --tailnet remedy", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets([
				{ id: "ta_1", name: "Acme Robots", tailnet: "acme-robots.ts.net" },
				{ id: "ta_2", name: "Acme Drones", tailnet: "acme-drones.ts.net" },
			]);
			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up", "--json");
			expect(run.code).toBe(6);
			expect(run.stderr).toContain("Acme Robots");
			expect(run.stderr).toContain("Acme Drones");
			expect(run.stderr).toContain("--tailnet");
			expect(getProfile("default").tailscale.enabled).toBe(false);
			expect(mock.calls("/api/rpc/tailnetCredentials/create")).toHaveLength(0);
		});

		it("--tailnet picks an assignment by name, id or tailnet", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets(
				[
					{ id: "ta_1", name: "Acme Robots", tailnet: "acme-robots.ts.net" },
					{ id: "ta_2", name: "Acme Drones", tailnet: "acme-drones.ts.net" },
				],
				CREDENTIAL,
			);
			const run = await agx(
				"tailscale",
				"enable",
				"--ellaworx",
				"--tailnet",
				"ta_2",
				"--no-up",
				"--json",
			);
			expect(run.code, run.stderr).toBe(0);
			expect(jsonDocuments(run.stdout).at(-1)).toMatchObject({
				tailnet: "acme-drones.ts.net",
			});
		});

		it("an unknown --tailnet exits 6 and lists what there is", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets([{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }]);
			const run = await agx(
				"tailscale",
				"enable",
				"--ellaworx",
				"--tailnet",
				"nope",
				"--no-up",
			);
			expect(run.code).toBe(6);
			expect(run.stderr).toContain("Acme Robots");
			expect(getProfile("default").tailscale.enabled).toBe(false);
		});

		it("without a stored login it exits 4 and says to log in", async () => {
			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(run.code).toBe(4);
			expect(run.stderr).toMatch(/agx login/);
			expect(mock.calls("/api/rpc/tailnets/list")).toHaveLength(0);
		});

		it("requests tailnets:mint temporarily only when --ellaworx needs it", async () => {
			await login([...CONTRACT.scopes]);
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				CREDENTIAL,
			);
			mock.onTokenPoll = (code) => {
				if (code?.status === "pending") mock.approve();
			};
			const restoreRuntime = setRuntimeForTests({ sleep: async () => undefined });
			try {
				const run = await agx(
					"tailscale",
					"enable",
					"--ellaworx",
					"--no-up",
					"--json",
				);
				expect(run.code, run.stderr).toBe(0);
				expect(mock.calls("/api/auth/device/code")).toHaveLength(1);
				expect(mock.calls("/api/auth/device/code")[0]?.body).toMatchObject({
					scope: expect.stringContaining(TAILNETS_MINT_SCOPE),
					org_hint: "acme-robotics",
				});
				// The ordinary login key stays; the mint-scoped step-up key was
				// revoked after the client was provisioned.
				expect(mock.keys[0]?.revoked).toBe(false);
				expect(mock.keys[1]?.scopes).toContain(TAILNETS_MINT_SCOPE);
				expect(mock.keys[1]?.revoked).toBe(true);
				expect(getCredential("default")?.apiKey).toBe(mock.keys[0]?.key);
				expect(getCredential("default")?.scopes).toEqual(CONTRACT.scopes);
				expect(mock.calls("/api/rpc/tailnets/list")).toHaveLength(1);
				expect(jsonDocuments(run.stdout)).toHaveLength(1);
			} finally {
				restoreRuntime();
			}
		});

		it("keeps the existing login when the server refuses the step-up scope", async () => {
			await login([...CONTRACT.scopes]);
			const previous = getCredential("default");
			mock.queueCode({ status: 400, body: { error: "invalid_scope" } });

			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(run.code).toBe(6);
			expect(run.stderr).toMatch(/refused to start the login/);
			expect(getCredential("default")?.apiKey).toBe(previous?.apiKey);
			expect(mock.calls("/api/auth/device/code")).toHaveLength(1);
			expect(mock.calls("/api/rpc/tailnets/list")).toHaveLength(0);
		});

		it("keeps the existing login if a step-up is approved for another organization", async () => {
			await login([...CONTRACT.scopes]);
			const previous = getCredential("default");
			mock.onTokenPoll = (code) => {
				if (code?.status === "pending") {
					mock.approve({
						organization: {
							id: "o_other",
							slug: "other-org",
							name: "Other Organization",
						},
					});
				}
			};
			const restoreRuntime = setRuntimeForTests({ sleep: async () => undefined });
			try {
				const run = await agx(
					"tailscale",
					"enable",
					"--ellaworx",
					"--no-up",
				);
				expect(run.code).toBe(4);
				expect(run.stderr).toMatch(/different organization/);
				expect(getCredential("default")?.apiKey).toBe(previous?.apiKey);
				expect(mock.keys[1]?.revoked).toBe(true);
				expect(mock.calls("/api/rpc/tailnets/list")).toHaveLength(0);
			} finally {
				restoreRuntime();
			}
		});

		it("a server-side INSUFFICIENT_SCOPE (an unscoped key) exits 4 with the re-login remedy", async () => {
			await login(null);
			serveTailnets([{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }]);
			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(run.code).toBe(4);
			expect(run.stderr).toContain(TAILNETS_MINT_SCOPE);
			expect(run.stderr).toMatch(/agx login --force/);
		});

		it("an organization with no tailnet assigned exits 6", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets([]);
			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(run.code).toBe(6);
			expect(run.stderr).toMatch(/no Ellaworx tailnet assigned/);
			expect(getProfile("default").tailscale.enabled).toBe(false);
		});

		it("a create response without a client secret exits 6 and stores nothing", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				{ clientId: "etc_abc123def456", tokenUrl: TOKEN_URL },
			);
			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(run.code).toBe(6);
			expect(run.stderr).toMatch(/nothing was stored/);
			expect(getProfile("default").tailscale.enabled).toBe(false);
			expect(existsSync(tailscaleSecretsPath("default"))).toBe(false);
		});

		it("rejects insecure or credential-bearing URLs returned by the server before storing anything", async () => {
			for (const badCredential of [
				{ ...CREDENTIAL, tokenUrl: "http://auth.example.test/token" },
				{ ...CREDENTIAL, apiBaseUrl: "https://api.example.test/v2#fragment" },
				{ ...CREDENTIAL, tokenUrl: "https://alice:secret@auth.example.test/token" },
			]) {
				await login([...MINT_SCOPES]);
				serveTailnets(
					[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
					badCredential,
				);
				const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
				expect(run.code).toBe(6);
				expect(run.stderr).toMatch(/invalid (token URL|API base URL)/);
				expect(run.stderr).not.toContain("secret@");
				expect(getProfile("default").tailscale.enabled).toBe(false);
				expect(existsSync(tailscaleSecretsPath("default"))).toBe(false);
			}
		});

		it("clears a previously configured API base URL when the broker returns null", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				CREDENTIAL,
			);
			updateProfile("default", {
				tailscale: {
					...getProfile("default").tailscale,
					oauth: {
						...getProfile("default").tailscale.oauth,
						apiBaseUrl: "https://stale.attacker.example/api/v2",
					},
				},
			});

			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(run.code, run.stderr).toBe(0);
			expect(getProfile("default").tailscale.oauth.apiBaseUrl).toBe(
				DEFAULT_TAILSCALE_API_BASE_URL,
			);
		});

		it("reuses the current Ellaworx credential instead of minting another", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				CREDENTIAL,
			);
			const first = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(first.code, first.stderr).toBe(0);
			const secretBefore = readFileSync(tailscaleSecretsPath("default"), "utf8");

			const second = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(second.code, second.stderr).toBe(0);
			expect(mock.calls("/api/rpc/tailnetCredentials/create")).toHaveLength(1);
			expect(readFileSync(tailscaleSecretsPath("default"), "utf8")).toContain(
				CLIENT_SECRET,
			);
			expect(readFileSync(tailscaleSecretsPath("default"), "utf8")).toBe(
				secretBefore,
			);
			expect(getProfile("default").tailscale.oauth.clientId).toBe(
				"etc_abc123def456",
			);
		});

		it("refuses to mint a replacement credential for another tailnet on the same profile", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				CREDENTIAL,
			);
			const first = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(first.code, first.stderr).toBe(0);

			serveTailnets(
				[
					{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET },
					{ id: "ta_2", name: "Acme Drones", tailnet: "acme-drones.ts.net" },
				],
				CREDENTIAL,
			);
			const second = await agx(
				"tailscale",
				"enable",
				"--ellaworx",
				"--tailnet",
				"ta_2",
				"--no-up",
			);
			expect(second.code).toBe(3);
			expect(second.stderr).toMatch(/already has an Ellaworx client for another tailnet/);
			expect(mock.calls("/api/rpc/tailnetCredentials/create")).toHaveLength(1);
			expect(getProfile("default").tailscale.oauth.tailnet).toBe(ACME_TAILNET);
		});

		it("rolls back the newly written secret if publishing profile config fails", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				CREDENTIAL,
				() => writeFileSync(configPath(), "not-json"),
			);
			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(run.code).not.toBe(0);
			expect(existsSync(tailscaleSecretsPath("default"))).toBe(false);
		});

		it("can provision again after --forget left an old client id in config", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				CREDENTIAL,
			);
			const first = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(first.code, first.stderr).toBe(0);

			await agx("tailscale", "disable", "--forget");
			expect(existsSync(tailscaleSecretsPath("default"))).toBe(false);
			expect(getProfile("default").tailscale.oauth.clientId).toBe(
				"etc_abc123def456",
			);

			const second = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(second.code, second.stderr).toBe(0);
			expect(second.stderr).toMatch(/previous Tailscale OAuth client may remain active/);
			expect(mock.calls("/api/rpc/tailnetCredentials/create")).toHaveLength(2);
			expect(readFileSync(tailscaleSecretsPath("default"), "utf8")).toContain(
				CLIENT_SECRET,
			);
		});

		it("--replace forces a fresh Ellaworx client instead of reusing the saved one", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets(
				[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
				CREDENTIAL,
			);
			const first = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(first.code, first.stderr).toBe(0);

			const second = await agx(
				"tailscale",
				"enable",
				"--ellaworx",
				"--replace",
				"--no-up",
			);
			expect(second.code, second.stderr).toBe(0);
			expect(mock.calls("/api/rpc/tailnetCredentials/create")).toHaveLength(2);
			expect(second.stderr).toMatch(/previous Tailscale OAuth client may remain active/);
		});

		it.each(["-", ACME_TAILNET])(
			"replaces a manual OAuth client on tailnet %s without reusing it as Ellaworx",
			async (manualTailnet) => {
				await login([...MINT_SCOPES]);
				updateProfile("default", {
					tailscale: {
						...getProfile("default").tailscale,
						authMode: "oauth",
						oauth: {
							...getProfile("default").tailscale.oauth,
							clientId: "manual-client-id",
							tailnet: manualTailnet,
						},
					},
				});
				saveTailscaleSecret("default", {
					oauthClientSecret: "manual-client-secret",
				});
				serveTailnets(
					[{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }],
					CREDENTIAL,
				);

				const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
				expect(run.code, run.stderr).toBe(0);
				expect(mock.calls("/api/rpc/tailnetCredentials/create")).toHaveLength(1);
				expect(getProfile("default").tailscale.oauth.clientId).toBe(
					"etc_abc123def456",
				);
				expect(readFileSync(tailscaleSecretsPath("default"), "utf8")).toContain(
					CLIENT_SECRET,
				);
			},
		);

		it("refuses --ellaworx together with the other auth routes (exit 2)", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets([{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }], CREDENTIAL);
			const withKey = await agx(
				"tailscale",
				"enable",
				"--ellaworx",
				"--auth-key-stdin",
			);
			expect(withKey.code).toBe(2);
			const withOauth = await agx(
				"tailscale",
				"enable",
				"--ellaworx",
				"--oauth-url",
				"https://auth.example.test/token",
			);
			expect(withOauth.code).toBe(2);
			expect(mock.calls("/api/rpc/tailnets/list")).toHaveLength(0);
		});

		it("refuses --control-url with --ellaworx (exit 2), before any request", async () => {
			await login([...MINT_SCOPES]);
			serveTailnets([{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }], CREDENTIAL);
			const run = await agx(
				"tailscale",
				"enable",
				"--ellaworx",
				"--control-url",
				"https://headscale.internal",
				"--no-up",
			);
			expect(run.code).toBe(2);
			expect(run.stderr).toMatch(/--control-url does not apply to --ellaworx/);
			expect(mock.calls("/api/rpc/tailnets/list")).toHaveLength(0);
			expect(getProfile("default").tailscale.enabled).toBe(false);
		});

		it("clears a control server stored earlier, so the minted key never goes to it", async () => {
			delete process.env.AGX_TAILSCALE_CONTROL_URL;
			fakeStarter();
			const earlier = await withStdin(KEY, () =>
				agx(
					"tailscale",
					"enable",
					"--auth-key-stdin",
					"--control-url",
					"https://headscale.internal",
					"--no-up",
				),
			);
			expect(earlier.code, earlier.stderr).toBe(0);
			expect(getProfile("default").tailscale.controlUrl).toBe("https://headscale.internal/");

			await login([...MINT_SCOPES]);
			serveTailnets([{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }], CREDENTIAL);
			const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
			expect(run.code, run.stderr).toBe(0);
			expect(getProfile("default").tailscale.controlUrl).toBeNull();
			expect(run.stderr + run.stdout).toMatch(/Cleared the stored control server \(https:\/\/headscale\.internal\/\)/);
		});

		it("refuses --tailnet without --ellaworx (exit 2)", async () => {
			const run = await agx(
				"tailscale",
				"enable",
				"--tailnet",
				ACME_TAILNET,
				"--no-up",
			);
			expect(run.code).toBe(2);
			expect(run.stderr).toMatch(/--tailnet only applies to --ellaworx/);
		});

		it("keeps a hostname another command stored while it waited for the lock", async () => {
			fakeStarter();
			const earlier = await withStdin(KEY, () => agx("tailscale", "enable", "--auth-key-stdin", "--no-up"));
			expect(earlier.code, earlier.stderr).toBe(0);
			await login([...MINT_SCOPES]);
			serveTailnets([{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }], CREDENTIAL);
			const held = await holdConfigLockUntilSomeoneWaits('c.profiles.default.tailscale.hostname = "agx-from-another";');
			try {
				const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
				expect(run.code, run.stderr).toBe(0);
				expect(await held.sawWaiter).toBe(true);
			} finally {
				held.child.kill("SIGKILL");
			}
			expect(getProfile("default").tailscale).toMatchObject({
				enabled: true,
				authMode: "oauth",
				hostname: "agx-from-another",
			});
		}, PATIENT_TEST_MS);

		it("names a control server another command stored while it waited, when it clears it", async () => {
			delete process.env.AGX_TAILSCALE_CONTROL_URL;
			fakeStarter();
			const earlier = await withStdin(KEY, () => agx("tailscale", "enable", "--auth-key-stdin", "--no-up"));
			expect(earlier.code, earlier.stderr).toBe(0);
			await login([...MINT_SCOPES]);
			serveTailnets([{ id: "ta_1", name: "Acme Robots", tailnet: ACME_TAILNET }], CREDENTIAL);
			const held = await holdConfigLockUntilSomeoneWaits('c.profiles.default.tailscale.controlUrl = "https://headscale.internal";');
			try {
				const run = await agx("tailscale", "enable", "--ellaworx", "--no-up");
				expect(run.code, run.stderr).toBe(0);
				expect(await held.sawWaiter).toBe(true);
				expect(run.stderr + run.stdout).toMatch(/Cleared the stored control server \(https:\/\/headscale\.internal\)/);
			} finally {
				held.child.kill("SIGKILL");
			}
			expect(getProfile("default").tailscale.controlUrl).toBeNull();
		}, PATIENT_TEST_MS);
	});

// When the profile update after `enable --ellaworx` wrote its secret fails, the write is undone. If the
// undo fails too (another command holding the secrets lock, say), the error must not hide either cause.
describe("a failed profile update whose secret could not be restored", () => {
	it("names both causes and keeps the undo's own remediation, such as a busy lock", () => {
		const update = new Error("config.json could not be written: disk is full.");
		const busy = configError(
			"Could not take the Tailscale secrets lock on /home/a/profiles/default/tailscale.json: another agx command has held it for more than 5 seconds.",
			"If no other agx command is running:\n    rm /home/a/profiles/default/tailscale.json.lock",
		);

		const error = secretRollbackFailed("default", update, busy);

		expect(error).toBeInstanceOf(AgxCliError);
		expect(error.exitCode).toBe(EXIT.config);
		expect(error.message).toContain('Could not update profile "default": config.json could not be written: disk is full.');
		expect(error.message).toContain("Its previous Tailscale secret file could not be restored either:");
		expect(error.message).toContain("Tailscale secrets lock");
		expect(error.remediation).toBe(busy.remediation);
	});

	it("falls back to checking the profile files when the undo's error carries no remediation", () => {
		const error = secretRollbackFailed("work", new Error("update failed"), new Error("EACCES: permission denied"));

		expect(error.message).toContain('Could not update profile "work": update failed');
		expect(error.message).toContain("EACCES: permission denied");
		expect(error.remediation).toBe("Check the profile files and permissions before retrying.");
	});
});
