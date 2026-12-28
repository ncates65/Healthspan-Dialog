import type { NewsItem, SearchResult } from '../types.ts';

export interface InteractionAnnotation {
  type?: string;
  url?: string;
  title?: string;
}

export interface InteractionContentBlock {
  type?: string;
  text?: string;
  annotations?: InteractionAnnotation[];
}

export interface InteractionStep {
  type?: string;
  content?: InteractionContentBlock[];
}

/**
 * Extracts deduplicated web citation links from Interactions API steps.
 */
export function extractUrlCitations(steps?: InteractionStep[] | null): SearchResult[] {
  if (!Array.isArray(steps)) return [];

  const seen = new Set<string>();
  const sources: SearchResult[] = [];

  for (const step of steps) {
    if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
    for (const block of step.content) {
      if (block?.type !== 'text' || !Array.isArray(block.annotations)) continue;
      for (const ann of block.annotations) {
        if (ann?.type === 'url_citation' && typeof ann.url === 'string' && ann.url.trim()) {
          const uri = ann.url.trim();
          if (seen.has(uri)) continue;
          seen.add(uri);
          sources.push({
            title: (ann.title && ann.title.trim()) || getHostnameLabel(uri),
            uri,
          });
        }
      }
    }
  }

  return sources;
}

/**
 * Extracts a clean fallback label from a URL when no citation title is provided.
 */
export function getHostnameLabel(uri: string): string {
  try {
    const parsed = new URL(uri);
    return parsed.hostname.replace(/^www\./, '') || 'Web Source';
  } catch {
    return 'Web Source';
  }
}

/**
 * Formats a concise card summary without awkwardly breaking words.
 */
export function truncateSummary(text: string, maxLength = 200): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return 'No summary available.';
  if (normalized.length <= maxLength) return normalized;

  const sliced = normalized.slice(0, maxLength);
  const lastSpace = sliced.lastIndexOf(' ');
  const cutoff = lastSpace > maxLength * 0.6 ? lastSpace : maxLength;
  return `${sliced.slice(0, cutoff).trimEnd()}...`;
}

/**
 * Builds a NewsItem payload for the Live Research Feed.
 */
export function buildNewsItem(
  query: string,
  fullText: string,
  sources: SearchResult[],
  now: number = Date.now(),
  id: string = `${now}-${Math.random().toString(36).slice(2, 9)}`
): NewsItem {
  return {
    id,
    query: query.trim(),
    timestamp: now,
    summary: truncateSummary(fullText, 200),
    sources: sources.filter((s) => Boolean(s.uri && s.uri !== '#')),
  };
}

/**
 * Maps Gemini API errors into clear, safe user-facing messages.
 */
export function formatGeminiError(error: unknown): { status: number; message: string } {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'An unexpected error occurred.';

  const lower = raw.toLowerCase();

  if (lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('api key')) {
    return {
      status: 403,
      message: 'Please check your Gemini API key in Settings > Secrets.',
    };
  }

  if (lower.includes('resource_exhausted') || lower.includes('429') || lower.includes('quota')) {
    return {
      status: 429,
      message: 'Rate limit reached. Please wait a moment or check your billing-enabled API key in Settings > Secrets.',
    };
  }

  if (lower.includes('not_found') || lower.includes('404')) {
    return {
      status: 404,
      message: 'The requested Gemini model is currently unavailable.',
    };
  }

  return {
    status: 500,
    message: 'Unable to reach Gemini right now. Please try again.',
  };
}
