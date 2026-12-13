// Web search through Parallel's Search API (https://docs.parallel.ai/search/search-quickstart.md): POST /v1/search with x-api-key.
// Read only, so no gate. The key stays in this module and in the request header; it is never returned to the model.
export type SearchHit = { title: string; url: string; excerpt: string };

const ENDPOINT = "https://api.parallel.ai/v1/search";
const EXCERPT_CHARS = 500;

export const searchKey = (env: NodeJS.ProcessEnv = process.env): string | undefined => env.PARALLEL_API_KEY?.trim() || undefined;

export async function parallelSearch(query: string, key: string, fetcher: typeof fetch = fetch): Promise<SearchHit[]> {
  const res = await fetcher(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key },
    body: JSON.stringify({ objective: query, search_queries: [query], mode: "fast", advanced_settings: { max_results: 6 } }),
  });
  if (!res.ok) throw new Error(`web search failed (HTTP ${res.status})`);
  const body = (await res.json()) as { results?: { title?: string | null; url?: string; excerpts?: string[] }[] };
  return (body.results ?? []).filter((r) => r.url).slice(0, 6).map((r) => ({
    title: r.title ?? r.url!,
    url: r.url!,
    excerpt: (r.excerpts ?? []).join(" ").replace(/\s+/g, " ").slice(0, EXCERPT_CHARS),
  }));
}
