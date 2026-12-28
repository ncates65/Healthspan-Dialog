import { NewsItem, SearchResult } from '../types';

export interface SearchApiResponse {
  text: string;
  sources: SearchResult[];
  item: NewsItem;
}

/**
 * Calls the server-side Gemini Interactions API search endpoint.
 */
export async function performSearch(query: string): Promise<SearchApiResponse> {
  const response = await fetch('/api/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(payload?.error || 'Unable to complete research search right now.');
  }

  return payload as SearchApiResponse;
}
