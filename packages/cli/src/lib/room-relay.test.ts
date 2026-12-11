import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Profile, effectiveProfile, updateProfile } from "./config.js";
import { resolveRoomKey, resolveRoomKeyText } from "./room-relay.js";
import { sandbox } from "../test/helpers.js";

/**
 * The client-side room key's precedence
 * (`--room-key`, then `AGX_ROOM_KEY`, then the profile's `roomKey`) and the
 * guarantee that a malformed key fails at load time, loudly, never
 * mid-room-conversation.
 */

let home: ReturnType<typeof sandbox>;
beforeEach(() => {
	home = sandbox();
});
afterEach(() => {
	delete process.env.AGX_ROOM_KEY;
	home.restore();
});

const HEX = "ab".repeat(32); // 32 bytes as 64 hex characters
const BASE64 = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");

describe("resolveRoomKeyText", () => {
	it("resolves the same precedence as resolveRoomKey, as the raw text the spawn provider carries to the child's environment", () => {
		const profileKey = "44".repeat(32);
		// Flag wins.
		process.env.AGX_ROOM_KEY = "55".repeat(32);
		expect(resolveRoomKeyText("66".repeat(32), { roomKey: profileKey } as Profile)).toBe("66".repeat(32));
		// Then the env.
		expect(resolveRoomKeyText(undefined, { roomKey: profileKey } as Profile)).toBe("55".repeat(32));
		// Then the profile — the case that previously left a spawned agent
		// unsealed: no flag, no env, only the stored key.
		delete process.env.AGX_ROOM_KEY;
		expect(resolveRoomKeyText(undefined, { roomKey: profileKey } as Profile)).toBe(profileKey);
		// Nothing set: undefined, and the provider hands the child nothing.
		expect(resolveRoomKeyText(undefined, { roomKey: null } as Profile)).toBeUndefined();
	});

	it("an EMPTY value falls through to the next source instead of turning sealing off", () => {
		const profileKey = "77".repeat(32);
		// `AGX_ROOM_KEY=` (an exported-but-unset var, e.g. from a .env) is
		// ignored with a warning — a real stored key still resolves.
		process.env.AGX_ROOM_KEY = "";
		expect(resolveRoomKeyText(undefined, { roomKey: profileKey } as Profile)).toBe(profileKey);
		expect(resolveRoomKey(undefined, { roomKey: profileKey } as Profile)).toBeDefined();
		// An empty flag falls through the same way.
		expect(resolveRoomKeyText("", { roomKey: profileKey } as Profile)).toBe(profileKey);
		// Empty EVERYWHERE: undefined (unsealed, and warned about) — never "".
		delete process.env.AGX_ROOM_KEY;
		expect(resolveRoomKeyText(undefined, { roomKey: null } as Profile)).toBeUndefined();
	});

	it("trims surrounding whitespace instead of sealing with a padded key", () => {
		process.env.AGX_ROOM_KEY = `  ${HEX}\n`;
		expect(resolveRoomKeyText(undefined, { roomKey: null } as Profile)).toBe(HEX);
	});
});

describe("resolveRoomKey", () => {
	it("returns undefined when nothing is set — rooms run in plaintext", () => {
		expect(resolveRoomKey(undefined, { roomKey: null } as Profile)).toBeUndefined();
	});

	it("the flag wins over AGX_ROOM_KEY, which wins over the profile", () => {
		const flagKey = "11".repeat(32);
		const envKey = "22".repeat(32);
		const profileKey = "33".repeat(32);
		const profile = { roomKey: profileKey } as Profile;

		// All three set, no flag: env wins.
		process.env.AGX_ROOM_KEY = envKey;
		const flagCipher = resolveRoomKey(flagKey, profile);
		const envCipher = resolveRoomKey(undefined, profile);
		delete process.env.AGX_ROOM_KEY;
		// Nothing set but the profile: the stored key resolves.
		const profileCipher = resolveRoomKey(undefined, profile);

		const sealedForFlag = flagCipher!.encrypt("x", "h");
		const sealedForEnv = envCipher!.encrypt("x", "h");
		const sealedForProfile = profileCipher!.encrypt("x", "h");

		// Each source's cipher opens its own body...
		expect(flagCipher!.decrypt(sealedForFlag, "h")).toBe("x");
		expect(envCipher!.decrypt(sealedForEnv, "h")).toBe("x");
		expect(profileCipher!.decrypt(sealedForProfile, "h")).toBe("x");
		// ...and only its own — three different keys resolved from the three
		// sources, in the documented precedence order.
		expect(() => envCipher!.decrypt(sealedForFlag, "h")).toThrow();
		expect(() => profileCipher!.decrypt(sealedForEnv, "h")).toThrow();
	});

	it("reads AGX_ROOM_KEY when no flag is given", () => {
		process.env.AGX_ROOM_KEY = HEX;
		const cipher = resolveRoomKey(undefined, { roomKey: null } as Profile);
		expect(cipher).toBeDefined();
		expect(cipher!.decrypt(cipher!.encrypt("hello", "room"), "room")).toBe("hello");
	});

	it("falls back to the profile's stored roomKey, hex or base64", () => {
		expect(resolveRoomKey(undefined, { roomKey: HEX } as Profile)).toBeDefined();
		expect(resolveRoomKey(undefined, { roomKey: BASE64 } as Profile)).toBeDefined();
	});

	it("rejects a malformed key at load time, with the fix spelled out", () => {
		expect(() => resolveRoomKey(undefined, { roomKey: "not-a-key" } as Profile)).toThrow(
			/room key is 32 random bytes/,
		);
		expect(() => resolveRoomKey("deadbeef", { roomKey: null } as Profile)).toThrow(
			/room key is 32 random bytes/,
		);
	});
});
