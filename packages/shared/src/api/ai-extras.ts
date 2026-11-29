import { z } from 'zod';
import { aiQuestionSchema, aiUsageSchema, suggestionSchema } from './ai.js';

/**
 * M24 Zusatzpakete (docs/M24-KI-PLAN.md): "Warum?" on alerts and the AI in the
 * command palette. Both work without a key: "Warum?" gives the stage-1 hints
 * (OOM kill, exit code, disk full, healthcheck), the palette first tries the
 * fixed-command parser below. Nothing here runs an action: a next step is a
 * suggestion, "Anwenden" asks exactly as by hand.
 */

// ---------------------------------------------------------------------------
// "Warum?"

export const explainCertaintySchema = z.enum(['sicher', 'vermutlich', 'unklar']);
export type ExplainCertainty = z.infer<typeof explainCertaintySchema>;

export const EXPLAIN_CERTAINTY_LABEL: Record<ExplainCertainty, string> = {
  sicher: 'sicher',
  vermutlich: 'vermutlich',
  unklar: 'unklar',
};

/** Log lines of the affected container that may go to the AI (after the redactor). */
export const EXPLAIN_LOG_LINES = 200;

export const explainHintSchema = z.strictObject({
  /** "Zu wenig Speicher (OOM-Kill)". */
  cause: z.string().min(1).max(200),
  certainty: explainCertaintySchema,
  /** German, one or two sentences. */
  text: z.string().max(600),
});
export type ExplainHint = z.infer<typeof explainHintSchema>;

export const explainAlertParamsSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
});

// GET /api/alerts/:id/explain -> stage 1 (always, no key)
export const alertExplainResponseSchema = z.strictObject({
  hints: z.array(explainHintSchema).max(6),
  /** Next step: German text, also when there is an action. */
  nextStep: z.string().max(300),
  /** The next step as a suggestion ("Anwenden" with the same checks as by hand). */
  suggestion: suggestionSchema.nullable(),
  /** The AI can be asked ("Was geht raus?" first). */
  ai: z.boolean(),
});
export type AlertExplainResponse = z.infer<typeof alertExplainResponseSchema>;

// POST /api/ai/explain/:id/preview {} -> AiPreview (exactly what would leave the core)
// POST /api/ai/explain/:id {} -> AiExplainResponse
export const aiExplainResponseSchema = z.strictObject({
  cause: z.string().max(200),
  certainty: explainCertaintySchema,
  text: z.string().max(1500),
  suggestion: suggestionSchema.nullable(),
  cached: z.boolean(),
  usage: aiUsageSchema,
});
export type AiExplainResponse = z.infer<typeof aiExplainResponseSchema>;

/** What the model may answer to "Warum?". */
export const aiExplainOutSchema = z.strictObject({
  cause: z.string().min(1).max(200),
  certainty: explainCertaintySchema,
  text: z.string().min(1).max(1500),
  action: z.strictObject({ type: z.string().max(60), paramsJson: z.string().max(2000) }).nullable(),
});

export const AI_EXPLAIN_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['cause', 'certainty', 'text', 'action'],
  properties: {
    cause: { type: 'string' },
    certainty: { type: 'string', enum: ['sicher', 'vermutlich', 'unklar'] },
    text: { type: 'string' },
    action: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'paramsJson'],
          properties: { type: { type: 'string' }, paramsJson: { type: 'string' } },
        },
      ],
    },
  },
} as const;

// ---------------------------------------------------------------------------
// Command palette

/** At most this many action buttons under a palette answer. */
export const PALETTE_MAX_ACTIONS = 3;

// POST /api/ai/palette { text } -> AiPaletteResponse (module ai, a click asks)
export const aiPaletteRequestSchema = z.strictObject({ text: aiQuestionSchema });
export const aiPaletteResponseSchema = z.strictObject({
  answer: z.string().max(1000),
  /** Buttons; each opens the suggestion's preview, nothing runs without a click there. */
  suggestions: z.array(suggestionSchema).max(PALETTE_MAX_ACTIONS),
  cached: z.boolean(),
  usage: aiUsageSchema,
});
export type AiPaletteResponse = z.infer<typeof aiPaletteResponseSchema>;

export type PaletteVerb = 'start' | 'stop' | 'restart' | 'logs' | 'console' | 'open';

export interface PaletteIntent {
  verb: PaletteVerb;
  /** The rest of the input, lower case ("minecraft"). */
  subject: string;
}

/** German (and a few English) verbs of the fixed commands, longest first. */
const VERB_WORDS: readonly [string, PaletteVerb][] = [
  ['starte neu', 'restart'],
  ['neu starten', 'restart'],
  ['neustarten', 'restart'],
  ['neustart', 'restart'],
  ['restart', 'restart'],
  ['starten', 'start'],
  ['starte', 'start'],
  ['start', 'start'],
  ['stoppen', 'stop'],
  ['stoppe', 'stop'],
  ['stop', 'stop'],
  ['logs von', 'logs'],
  ['logs', 'logs'],
  ['log', 'logs'],
  ['konsole', 'console'],
  ['öffne', 'open'],
  ['zeige', 'open'],
  ['zeig', 'open'],
  ['gehe zu', 'open'],
  ['open', 'open'],
];

/** Question words: such input is a question for the AI, never a fixed command. */
const QUESTION_START = new Set([
  'warum',
  'wieso',
  'weshalb',
  'wie',
  'was',
  'welche',
  'welcher',
  'welches',
  'wann',
  'wo',
  'soll',
  'sollte',
  'kann',
  'brauche',
  'ist',
  'sind',
  'why',
  'how',
  'what',
]);

/**
 * The fixed-command parser of the palette (no AI, no request): "starte minecraft",
 * "minecraft neu starten", "stoppe valheim", "logs nextcloud". Returns null for
 * anything else (questions like "warum ist der pi langsam").
 */
export function parsePaletteIntent(input: string): PaletteIntent | null {
  const text = input.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 200);
  if (text === '' || text.endsWith('?')) return null;
  const first = text.split(' ')[0] ?? '';
  if (QUESTION_START.has(first)) return null;
  for (const [word, verb] of VERB_WORDS) {
    if (text.startsWith(`${word} `)) {
      const subject = text.slice(word.length + 1).trim();
      return subject === '' ? null : { verb, subject };
    }
    if (text.endsWith(` ${word}`)) {
      const subject = text.slice(0, text.length - word.length - 1).trim();
      return subject === '' ? null : { verb, subject };
    }
  }
  return null;
}

/**
 * Whether palette input looks like a question for the AI: at least three words
 * or a question mark, and no fixed command.
 */
export function isPaletteQuestion(input: string): boolean {
  const text = input.trim();
  if (text.length < 3 || parsePaletteIntent(text) !== null) return false;
  return text.endsWith('?') || text.split(/\s+/).length >= 3;
}
