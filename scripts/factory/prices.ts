// List prices of the models the team runs, and a request's or a session's
// tokens priced at them. Kept apart from the transcript readers (tokens.ts)
// so a process that only prices tokens, such as the standalone runtime's
// supervisor, loads no reader.
export interface Rates {
  input: number;
  output: number;
  /** A short cache write: Anthropic's 5-minute one, OpenAI's 30-minute one. */
  cacheWrite5m: number;
  /** A long cache write: Anthropic's 1-hour one, OpenAI's 12-hour one. */
  cacheWrite1h: number;
  cacheRead: number;
}

/** A rate card: the rates, with a second card for long prompts where there is one. */
export interface Card extends Rates {
  /** A second rate card for prompts over `over` tokens. */
  long?: Rates & { over: number };
}

/**
 * A model's list price: its card, and any later cards a provider has announced,
 * oldest first, each in effect from its UTC date (`YYYY-MM-DD`) on. A request
 * is priced at the card in effect on the UTC day it ran, so an announced price
 * change is recorded ahead of its date and leaves earlier requests at the
 * price they ran at.
 */
export interface Price extends Card {
  later?: readonly (Card & { from: string })[];
}

/**
 * List prices in dollars per million tokens, standard tier, for the models the
 * team runs, from each provider's own price list.
 *
 * Anthropic (https://platform.claude.com/docs/en/about-claude/pricing, read
 * 2026-12-27 UTC): Opus and Sonnet 5.6 retain their respective 5.5 rates.
 * Anthropic (the claude-api skill's model table and migration notes, cached
 * 2026-11-03): a 5-minute cache write is 1.25x input and a 1-hour one 2x;
 * cache reads are 0.05x on Claude Opus 5.5 and Claude Sonnet 5.5, 0.025x on
 * Claude Fable 5.2, and 0.1x on Claude Haiku 5.5, whose prompts over 100k
 * tokens cost 5x.
 *
 * Google (aistudio.google.com/docs/pricing, read 2026-12-10): Gemini 4 output
 * includes thinking; implicit caching only, so there is no cache write price
 * and no storage price, and no long-prompt tier on the standard table. The
 * Gemini CLI's own Gemini 3 models (the same page, read 2026-12-25): output
 * includes thinking, and a cache write is priced as input; Gemini 3.1 Pro's
 * prompts over 200k tokens are on its long card. Gemini 3.6 and 3.8 Flash
 * double from 2027-01-01, as the page says: their later cards.
 *
 * OpenAI (developers.openai.com/api/docs/pricing, read 2026-12-10 and
 * 2027-01-01 UTC for `gpt-6.2-astra`): prompts over 272k tokens are on the
 * long-context card. `codex-auto-review`, the model of Codex's own approval
 * reviews, is not on the list.
 */
export const PRICES: Record<string, Price> = {
  'claude-fable-5-2': {
    input: 8,
    output: 40,
    cacheWrite5m: 10,
    cacheWrite1h: 16,
    cacheRead: 0.2,
  },
  'claude-opus-5-6': {
    input: 4,
    output: 20,
    cacheWrite5m: 5,
    cacheWrite1h: 8,
    cacheRead: 0.2,
  },
  'claude-sonnet-5-6': {
    input: 2,
    output: 10,
    cacheWrite5m: 2.5,
    cacheWrite1h: 4,
    cacheRead: 0.1,
  },
  'claude-opus-5-5': {
    input: 4,
    output: 20,
    cacheWrite5m: 5,
    cacheWrite1h: 8,
    cacheRead: 0.2,
  },
  'claude-sonnet-5-5': {
    input: 2,
    output: 10,
    cacheWrite5m: 2.5,
    cacheWrite1h: 4,
    cacheRead: 0.1,
  },
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheWrite5m: 0.125,
    cacheWrite1h: 0.2,
    cacheRead: 0.01,
    long: {
      over: 100_000,
      input: 0.5,
      output: 2.5,
      cacheWrite5m: 0.625,
      cacheWrite1h: 1,
      cacheRead: 0.05,
    },
  },
  'gemini-4-neon': {
    input: 3,
    output: 15,
    cacheWrite5m: 3,
    cacheWrite1h: 3,
    cacheRead: 0.15,
  },
  'gemini-4-carbon': {
    input: 4,
    output: 20,
    cacheWrite5m: 4,
    cacheWrite1h: 4,
    cacheRead: 0.2,
  },
  'gemini-4-hydrogen': {
    input: 1.5,
    output: 7.5,
    cacheWrite5m: 1.5,
    cacheWrite1h: 1.5,
    cacheRead: 0.075,
  },
  'gemini-3.1-pro-preview': {
    input: 2,
    output: 12,
    cacheWrite5m: 2,
    cacheWrite1h: 2,
    cacheRead: 0.2,
    long: {
      over: 200_000,
      input: 4,
      output: 18,
      cacheWrite5m: 4,
      cacheWrite1h: 4,
      cacheRead: 0.4,
    },
  },
  'gemini-3.8-flash': {
    input: 0.75,
    output: 3.75,
    cacheWrite5m: 0.75,
    cacheWrite1h: 0.75,
    cacheRead: 0.075,
    later: [
      {
        from: '2027-01-01',
        input: 1.5,
        output: 7.5,
        cacheWrite5m: 1.5,
        cacheWrite1h: 1.5,
        cacheRead: 0.15,
      },
    ],
  },
  'gemini-3.6-flash': {
    input: 0.75,
    output: 3.75,
    cacheWrite5m: 0.75,
    cacheWrite1h: 0.75,
    cacheRead: 0.075,
    later: [
      {
        from: '2027-01-01',
        input: 1.5,
        output: 7.5,
        cacheWrite5m: 1.5,
        cacheWrite1h: 1.5,
        cacheRead: 0.15,
      },
    ],
  },
  'gemini-3.5-flash-lite': {
    input: 0.3,
    output: 2.5,
    cacheWrite5m: 0.3,
    cacheWrite1h: 0.3,
    cacheRead: 0.03,
  },
  'gemini-3.1-flash-lite': {
    input: 0.25,
    output: 1.5,
    cacheWrite5m: 0.25,
    cacheWrite1h: 0.25,
    cacheRead: 0.025,
  },
  'gpt-6.2-astra': {
    input: 8,
    output: 40,
    cacheWrite5m: 10,
    cacheWrite1h: 20,
    cacheRead: 0.4,
    long: {
      over: 272_000,
      input: 16,
      output: 60,
      cacheWrite5m: 20,
      cacheWrite1h: 40,
      cacheRead: 0.8,
    },
  },
  'gpt-6.2-sol': {
    input: 2,
    output: 10,
    cacheWrite5m: 2.5,
    cacheWrite1h: 5,
    cacheRead: 0.1,
    long: {
      over: 272_000,
      input: 4,
      output: 15,
      cacheWrite5m: 5,
      cacheWrite1h: 10,
      cacheRead: 0.2,
    },
  },
  'gpt-6.1-sol': {
    input: 2,
    output: 10,
    cacheWrite5m: 2.5,
    cacheWrite1h: 5,
    cacheRead: 0.1,
    long: {
      over: 272_000,
      input: 4,
      output: 15,
      cacheWrite5m: 5,
      cacheWrite1h: 10,
      cacheRead: 0.2,
    },
  },
};

/** Whether `day` is a UTC date as the price table dates its cards (`YYYY-MM-DD`). */
export const isUtcDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day);

/** The UTC day of a time in milliseconds, or undefined for one with no such day (not a time, or past year 9999). */
export function utcDayOf(ms: number): string | undefined {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return undefined;
  const day = new Date(ms).toISOString().slice(0, 10);
  return isUtcDay(day) ? day : undefined;
}

/**
 * The card of a model as a harness names it, on a UTC day: Antigravity names a
 * Claude model with its effort (`claude-opus-5-5-high`), which is priced as
 * the model.
 */
function cardOf(model: string, day: string): Card | undefined {
  if (!isUtcDay(day))
    throw new TypeError(`a request's day must be a UTC date, not ${day}`);
  const base = /^(.+)-(?:low|medium|high|xhigh|max)$/.exec(model)?.[1];
  const price = Object.hasOwn(PRICES, model)
    ? PRICES[model]
    : base && Object.hasOwn(PRICES, base)
      ? PRICES[base]
      : undefined;
  if (!price) return;
  let card: Card = price;
  for (const next of price.later ?? []) if (next.from <= day) card = next;
  return card;
}

export interface RequestTokens {
  input: number;
  write5m: number;
  write1h: number;
  read: number;
  output: number;
}

function priceAtRates(rates: Rates, tokens: RequestTokens): number {
  return (
    (tokens.input * rates.input +
      tokens.write5m * rates.cacheWrite5m +
      tokens.write1h * rates.cacheWrite1h +
      tokens.read * rates.cacheRead +
      tokens.output * rates.output) /
    1_000_000
  );
}

/**
 * One request's list price in dollars on the UTC day (`YYYY-MM-DD`) it ran,
 * or null when the model has none here.
 */
export function listPrice(
  model: string,
  tokens: RequestTokens,
  day: string,
): number | null {
  const card = cardOf(model, day);
  if (!card) return null;
  const prompt = tokens.input + tokens.write5m + tokens.write1h + tokens.read;
  const rates = card.long && prompt > card.long.over ? card.long : card;
  return priceAtRates(rates, tokens);
}

/**
 * Cumulative token list price on the standard rate card in effect on the UTC
 * day (`YYYY-MM-DD`) the tokens were used, or null when the model has none
 * here: multi-turn session totals must not trigger per-request long-context
 * tiers.
 */
export function standardListPrice(
  model: string,
  tokens: RequestTokens,
  day: string,
): number | null {
  const card = cardOf(model, day);
  return card ? priceAtRates(card, tokens) : null;
}
