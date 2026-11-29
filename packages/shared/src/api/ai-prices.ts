import type { AiPrice, AiProvider } from './ai.js';

/**
 * Price list for the AI budget (M24), EUR per million tokens. Converted from the
 * providers' USD list prices at about 0.95 EUR per USD (state 2026-11). The admin
 * overrides single models in Einstellungen → KI (`prices`); a model missing here
 * counts with AI_PRICE_UNKNOWN, so an unknown model never looks cheaper than it is.
 * Ollama runs on the admin's own hardware and costs nothing.
 */
export const AI_PRICES: Readonly<Record<string, AiPrice>> = {
  // Anthropic
  'claude-sonnet-5-5': { inputEurPerMTok: 1.9, outputEurPerMTok: 9.5 },
  'claude-sonnet-5': { inputEurPerMTok: 1.9, outputEurPerMTok: 9.5 },
  'claude-haiku-5-5': { inputEurPerMTok: 0.1, outputEurPerMTok: 0.48 },
  'claude-haiku-4-5': { inputEurPerMTok: 0.95, outputEurPerMTok: 4.75 },
  // OpenAI
  'gpt-4.1-mini': { inputEurPerMTok: 0.38, outputEurPerMTok: 1.52 },
  'gpt-4.1': { inputEurPerMTok: 1.9, outputEurPerMTok: 7.6 },
};

/** Conservative fallback for a cloud model that is not in the list. */
export const AI_PRICE_UNKNOWN: AiPrice = { inputEurPerMTok: 15, outputEurPerMTok: 75 };

/** Default model per provider (assumption, docs/QUESTIONS.md). */
export const AI_DEFAULT_MODELS: Readonly<Record<AiProvider, string>> = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-4.1-mini',
  ollama: 'llama3.1:8b',
};

export function aiPriceOf(
  provider: AiProvider,
  model: string,
  overrides: Readonly<Record<string, AiPrice>> = {},
): AiPrice {
  if (provider === 'ollama') return { inputEurPerMTok: 0, outputEurPerMTok: 0 };
  if (Object.hasOwn(overrides, model)) return overrides[model] as AiPrice;
  if (Object.hasOwn(AI_PRICES, model)) return AI_PRICES[model] as AiPrice;
  return AI_PRICE_UNKNOWN;
}

/** Cost in EUR of one request. */
export function aiCostEur(price: AiPrice, inputTokens: number, outputTokens: number): number {
  return (inputTokens * price.inputEurPerMTok + outputTokens * price.outputEurPerMTok) / 1_000_000;
}
