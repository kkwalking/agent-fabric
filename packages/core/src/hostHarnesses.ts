import type { Runtime } from "./types.js";
import { DomainError } from "./errors.js";

/** An adapter's execution target is an in-memory descriptor, never a saved entry. */
export interface HarnessCatalog {
  list(): Runtime[];
  enabled(): Runtime[];
  get(kind: string): Runtime | undefined;
  validateLaunch?(kind: string, model: string | undefined): Promise<void>;
}

export const hostHarnessNames = {
  codex: "Codex",
  "claude-code": "Claude Code",
  pi: "Pi",
  opencode: "OpenCode",
  dsh: "DeepSeek Harness",
} as const;
export type HostHarness = keyof typeof hostHarnessNames;
export function isHostHarness(kind: string): kind is HostHarness {
  return Object.hasOwn(hostHarnessNames, kind);
}

export function hostHarnessCatalog(validateLaunch?: HarnessCatalog["validateLaunch"]): HarnessCatalog {
  const list = (): Runtime[] => Object.entries(hostHarnessNames).map(([kind, name]) => ({
    id: kind, name, kind: kind as HostHarness, enabled: true, usableInTask: true,
    credentialSource: "harness-native", createdAt: "", updatedAt: "",
  }));
  return { list, enabled: list, get: (kind) => isHostHarness(kind) ? list().find((row) => row.kind === kind) : undefined, validateLaunch };
}

/** Empty means the Harness owns its default. Never pass a switch or normalize model IDs. */
export function validateNativeModel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 256 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$/.test(value)) {
    throw new DomainError("config-invalid", "Choose an exact model from the host Harness, or omit the model.");
  }
  return value;
}
