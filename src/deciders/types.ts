import type { JsonObject } from "../core/canonical.js";

export type ChoiceQuestion = { type: "choice"; instructions: string; criteria: Record<string, string> };
export type ScoreQuestion = { type: "score"; instructions: string; criteria: string[] };
export type NoulQuestion = { type: "noul"; instructions: string };
export type BoxQuestion = { type: "box"; instructions: string };
export type DeciderQuestion = ChoiceQuestion | ScoreQuestion | NoulQuestion | BoxQuestion;

export type BoxEdges = { top: number; bottom: number; left: number; right: number };
export type ChoiceAnswer = { type: "choice"; choice: string; confidence?: number; probabilities?: Record<string, number> };
export type ScoreAnswer = { type: "score"; score: number; confidence?: number; probabilities?: Record<string, number> };
export type NoulAnswer = { type: "noul"; noul: number };
export type BoxAnswer = { type: "box"; box: BoxEdges; confidence: number };
export type DeciderAnswer = ChoiceAnswer | ScoreAnswer | NoulAnswer | BoxAnswer;

export type DeciderImageAsset = { id: string; part: string; mimeType: "image/png" | "image/jpeg"; bytes: Uint8Array };

export interface DeciderRequest {
  state: string | JsonObject;
  questions: Record<string, DeciderQuestion>;
  assets?: DeciderImageAsset[];
  signal?: AbortSignal;
}

export interface DeciderResponse {
  model: string;
  answers: Record<string, DeciderAnswer>;
  usage?: { inputTokens: number; outputTokens: number };
  latencyMs: number;
}

export interface Decider {
  readonly kind: string;
  decide(request: DeciderRequest): Promise<DeciderResponse>;
}
