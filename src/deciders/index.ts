import { TypeSafeJevDecider } from "./jev.js";
import { LocalHeuristicDecider } from "./local.js";
import type { Decider } from "./types.js";

export * from "./types.js";
export * from "./jev.js";
export { LocalHeuristicDecider } from "./local.js";

export function createDeciderFromEnv(env: NodeJS.ProcessEnv = process.env): Decider {
  const kind = (env.BUTLER_DECIDER ?? "").trim().toLowerCase();
  if (kind === "local") return new LocalHeuristicDecider();
  if (kind === "jev" || kind === "typesafe") {
    const apiKeyEnv = env.BUTLER_JEV_API_KEY_ENV || "TYPESAFE_API_KEY";
    const decider = new TypeSafeJevDecider({
      env,
      apiKeyEnv,
      ...(env.BUTLER_JEV_MODEL ? { model: env.BUTLER_JEV_MODEL } : {}),
      ...(env.BUTLER_JEV_BASE_URL ? { baseUrl: env.BUTLER_JEV_BASE_URL } : {}),
    });
    const key = env[apiKeyEnv];
    if (typeof key !== "string" || !key.trim()) throw new Error(`missing TypeSafe API key in env var ${apiKeyEnv}`);
    return decider;
  }
  if (kind === "") return env.TYPESAFE_API_KEY?.trim() ? new TypeSafeJevDecider({ env }) : new LocalHeuristicDecider();
  throw new Error(`unknown decider: ${kind}`);
}
