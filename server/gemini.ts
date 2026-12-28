import { GoogleGenAI, Type } from '@google/genai';
import type { FunctionDeclaration } from '@google/genai';
import type { NewsItem, SearchResult } from '../types.ts';
import {
  buildNewsItem,
  extractUrlCitations,
} from './searchParser.ts';
import type { InteractionStep } from './searchParser.ts';

// Shared module-scope singletons (lazily created so the server always boots cleanly)
let aiClient: GoogleGenAI | null = null;
let liveAiClient: GoogleGenAI | null = null;

export function getAi(): GoogleGenAI {
  if (!aiClient) {
    aiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return aiClient;
}

// Dedicated module-scope client for Live API (BidiGenerateContent requires v1beta)
export function getLiveAi(): GoogleGenAI {
  if (!liveAiClient) {
    liveAiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return liveAiClient;
}

export const LIVE_MODEL = 'gemini-4-live';
export const SEARCH_MODEL = 'gemini-helium';

export const LIVE_SYSTEM_INSTRUCTION = `You are a helpful and knowledgeable Healthspan AI Agent.
Your goal is to have natural voice conversations about longevity, healthspan, and medical research.
When a user asks about specific news, studies, clinical trials, or facts that might be recent or dynamic, YOU MUST use the 'searchHealthNews' tool.
Speak naturally, warmly, and concisely. When you receive tool results, summarize the key findings clearly for spoken audio output.`;

export const searchToolDeclaration: FunctionDeclaration = {
  name: 'searchHealthNews',
  description: 'Search for recent healthspan, longevity, and medical research news with citations.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description: 'The search query topic, e.g., "rapamycin latest study" or "NAD+ clinical trials".',
      },
    },
    required: ['query'],
  },
};

export interface HealthSearchResult {
  text: string;
  sources: SearchResult[];
  item: NewsItem;
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let attempt = 0;
  let lastError: unknown;

  while (attempt <= maxRetries) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message.toLowerCase() : '';
      const isRetryable =
        message.includes('503') ||
        message.includes('500') ||
        message.includes('unavailable') ||
        message.includes('econnreset') ||
        message.includes('timeout');

      if (!isRetryable || attempt === maxRetries) {
        throw error;
      }

      const delayMs = 400 * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      attempt += 1;
    }
  }

  throw lastError;
}

/**
 * Performs a server-side Gemini Interactions API search with Google Search grounding.
 */
export async function performHealthSearch(query: string): Promise<HealthSearchResult> {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured');
  }

  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    throw new Error('Search query must not be empty');
  }

  const interaction = await withRetry(() =>
    getAi().interactions.create({
      model: SEARCH_MODEL,
      input: `Find the latest and most accurate medical and longevity research about: ${trimmedQuery}. Provide a concise, clear summary suitable for reading aloud.`,
      tools: [{ type: 'google_search' }],
      generation_config: { thinking_level: 'low' },
      store: false,
    })
  );

  const text =
    interaction.output_text?.trim() ||
    "I found some information on that topic, though I couldn't generate a concise summary.";

  const sources = extractUrlCitations(interaction.steps as InteractionStep[] | undefined);
  const item = buildNewsItem(trimmedQuery, text, sources);

  return {
    text,
    sources,
    item,
  };
}
