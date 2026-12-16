import type { BoxEdges, Decider, DeciderAnswer, DeciderImageAsset, DeciderRequest, DeciderResponse } from "./types.js";

export interface TypeSafeJevOptions {
  baseUrl?: string;
  model?: string;
  apiKeyEnv?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class TypeSafeJevDecider implements Decider {
  readonly kind = "jev";
  private readonly endpoint: string;
  private readonly model: string;
  private readonly apiKeyEnv: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: TypeSafeJevOptions = {}) {
    let url: URL;
    try {
      url = new URL(options.baseUrl ?? "https://api.typesafe.ai");
    } catch {
      throw new Error("invalid TypeSafe Jev base URL");
    }
    const loopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      throw new Error("TypeSafe Jev base URL requires HTTPS or loopback HTTP");
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new Error("TypeSafe Jev base URL must not contain credentials, a query, or a fragment");
    }
    const apiKeyEnv = options.apiKeyEnv ?? "TYPESAFE_API_KEY";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
      throw new Error("apiKeyEnv must be a non-empty environment variable name");
    }
    this.endpoint = `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1/systemone`;
    this.model = options.model ?? "jev-latest";
    this.apiKeyEnv = apiKeyEnv;
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async decide(request: DeciderRequest): Promise<DeciderResponse> {
    const startedAt = performance.now();
    const key = this.env[this.apiKeyEnv];
    const apiKey = typeof key === "string" ? key.trim() : "";
    if (!apiKey) throw new Error(`missing TypeSafe API key in env var ${this.apiKeyEnv}`);

    const { assets, questions, state } = request;
    const usesImages = Boolean(assets?.length) || Object.values(questions).some((question) => question.type === "box");
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
    if (usesImages) headers["TypeSafe-Danger-Zone-Images"] = "true";
    let body: BodyInit;
    if (assets?.length) {
      const parts = new Set(["request"]);
      for (const { part } of assets) {
        if (typeof part !== "string" || !part.trim() || parts.has(part)) throw new TypeError("invalid or duplicate TypeSafe Jev asset part");
        parts.add(part);
      }
      const form = new FormData();
      const assetsMap = Object.fromEntries(assets.map(({ id, part }) => [id, { type: "image", part }]));
      form.append("request", new Blob([JSON.stringify({ model: this.model, state, assets: assetsMap, questions })], { type: "application/json" }));
      for (const asset of assets) {
        const extension = asset.mimeType === "image/png" ? "png" : "jpg";
        form.append(asset.part, new Blob([new Uint8Array(asset.bytes)], { type: asset.mimeType }), `${asset.part}.${extension}`);
      }
      body = form;
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify({ model: this.model, state, questions });
    }

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await this.fetchImpl(this.endpoint, { method: "POST", headers, body, signal, redirect: "manual" });
    } catch {
      if (request.signal?.aborted) throw new Error("TypeSafe Jev request aborted");
      if (timeout.aborted) throw new Error("TypeSafe Jev request timed out");
      throw new Error("TypeSafe Jev request failed");
    }
    if (!response.ok) throw new Error(`TypeSafe Jev request failed with HTTP ${response.status}`);

    const parsed = await response.json().catch(() => {
      throw new Error("TypeSafe Jev returned invalid JSON");
    }) as {
      model: string;
      answers: Record<string, unknown>;
      usage?: { input_tokens?: number | null; output_tokens?: number | null } | null;
    } | null;
    if (typeof parsed?.model !== "string" || !parsed.answers || typeof parsed.answers !== "object" || Array.isArray(parsed.answers)) {
      throw new Error("TypeSafe Jev returned an invalid response");
    }
    const answers: Record<string, DeciderAnswer> = Object.fromEntries(Object.entries(parsed.answers).map(([key, answer]) => {
      if (!validAnswer(answer)) throw new Error("TypeSafe Jev returned an invalid answer");
      return [key, answer];
    }));
    const { input_tokens: inputTokens, output_tokens: outputTokens } = parsed.usage ?? {};
    return {
      model: parsed.model,
      answers,
      ...(typeof inputTokens === "number" && typeof outputTokens === "number" ? { usage: { inputTokens, outputTokens } } : {}),
      latencyMs: performance.now() - startedAt,
    };
  }
}

export interface LocatedTarget {
  cx: number;
  cy: number;
  box: BoxEdges;
  confidence: number;
  presence: number;
  latencyMs: number;
}

function inUnitInterval(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validBox(value: unknown): value is BoxEdges {
  if (!isObject(value)) return false;
  const { left, right, top, bottom } = value;
  return inUnitInterval(left) && inUnitInterval(right) && inUnitInterval(top) && inUnitInterval(bottom) &&
    left < right && top < bottom;
}

function validAnswer(answer: unknown): answer is DeciderAnswer {
  if (!isObject(answer)) return false;
  switch (answer.type) {
    case "choice": return typeof answer.choice === "string";
    case "score": return typeof answer.score === "number" && Number.isFinite(answer.score);
    case "noul": return inUnitInterval(answer.noul);
    case "box": return inUnitInterval(answer.confidence) && validBox(answer.box);
    default: return false;
  }
}

export async function locateTargetWithJev(
  decider: Decider,
  targetDescription: string,
  image: Pick<DeciderImageAsset, "bytes" | "mimeType">,
  { minPresence = 0.6, minConfidence = 0.5, signal }: { minPresence?: number; minConfidence?: number; signal?: AbortSignal } = {},
): Promise<LocatedTarget | undefined> {
  if (!inUnitInterval(minPresence) || !inUnitInterval(minConfidence)) {
    throw new TypeError("target thresholds must be in [0, 1]");
  }
  const response = await decider.decide({
    state: { screen: "screen-frame" },
    assets: [{ id: "screen-frame", part: "screen", mimeType: image.mimeType, bytes: image.bytes }],
    questions: {
      visible: { type: "noul", instructions: `Is ${targetDescription} visible in \`screen\`?` },
      target: { type: "box", instructions: `${targetDescription} in \`screen\`` },
    },
    ...(signal ? { signal } : {}),
  });
  const { visible, target } = response.answers;
  if (visible?.type !== "noul" || target?.type !== "box") return;
  if (!inUnitInterval(visible.noul) || !inUnitInterval(target.confidence) ||
      visible.noul < minPresence || target.confidence < minConfidence) return;
  const { box, confidence } = target;
  if (!validBox(box)) return;
  return {
    cx: (box.left + box.right) / 2,
    cy: (box.top + box.bottom) / 2,
    box,
    confidence,
    presence: visible.noul,
    latencyMs: response.latencyMs,
  };
}
