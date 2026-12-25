export interface LocalServerCandidate {
  name: string;
  baseUrl: string;
}

export interface LocalServerInfo {
  name: string;
  baseUrl: string;
  models: string[];
}

// Loopback OpenAI-compatible servers people already run on this Mac.
export const localServerCandidates: LocalServerCandidate[] = [
  { name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  { name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
  { name: "Nativ / mlx-vlm", baseUrl: "http://127.0.0.1:8080/v1" },
];

export function isLoopbackBaseUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (host === "localhost" || host === "::1") return true;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!octets) return false;
  return octets[1] === "127" && octets.slice(1).every((part) => Number(part) <= 255);
}

export async function detectLocalServers(fetchImpl: typeof fetch = fetch, timeoutMs = 1500): Promise<LocalServerInfo[]> {
  const results = await Promise.all(
    localServerCandidates.map(async (candidate) => {
      try {
        const response = await fetchImpl(`${candidate.baseUrl}/models`, {
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error",
        });
        if (!response.ok) return null;
        const json = (await response.json()) as { data?: Array<{ id?: unknown }> };
        const models = (Array.isArray(json.data) ? json.data : [])
          .map((entry) => (typeof entry.id === "string" ? entry.id : ""))
          .filter(Boolean)
          .slice(0, 50);
        return { name: candidate.name, baseUrl: candidate.baseUrl, models } satisfies LocalServerInfo;
      } catch {
        return null;
      }
    }),
  );
  return results.filter((entry): entry is LocalServerInfo => entry !== null);
}