import type { ChoiceAnswer, Decider, DeciderAnswer, DeciderQuestion, DeciderRequest, DeciderResponse } from "./types.js";

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu));
}

function choose(criteria: Record<string, string>, stateWords: Set<string>): ChoiceAnswer {
  let best: ChoiceAnswer | undefined;
  let bestOverlap = -1;
  for (const [choice, description] of Object.entries(criteria)) {
    const terms = words(`${choice} ${description}`);
    const overlap = [...terms].filter((word) => stateWords.has(word)).length;
    if (overlap > bestOverlap) {
      best = { type: "choice", choice, confidence: overlap / (terms.size || 1) };
      bestOverlap = overlap;
    }
  }
  if (!best) throw new Error("local choice question requires at least one criterion");
  return best;
}

export class LocalHeuristicDecider implements Decider {
  readonly kind = "local";

  async decide(request: DeciderRequest): Promise<DeciderResponse> {
    const startedAt = performance.now();
    request.signal?.throwIfAborted();
    const stateWords = words(JSON.stringify(request.state));
    const answer = (question: DeciderQuestion): DeciderAnswer => {
      switch (question.type) {
        case "choice": return choose(question.criteria, stateWords);
        case "noul": return { type: "noul", noul: 0.5 };
        case "score": return { type: "score", score: (question.criteria.length - 1) / 2 };
        case "box": throw new Error("local decider does not support image box questions");
      }
    };
    const answers = Object.fromEntries(Object.entries(request.questions).map(([id, question]) => [id, answer(question)]));
    return { model: this.kind, answers, latencyMs: performance.now() - startedAt };
  }
}
