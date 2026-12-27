import { config } from '../config.js';
import type { OrderStatus } from '../orders/model.js';
import type { OrderFacts } from './facts.js';
import { askModel, etaMinutes } from './model.js';
import { explainDelay, STATUS_SENTENCES } from './wording.js';

// Words that state each status. PLACED must be in capitals, because "the order you placed"
// is normal in any answer.
const STATUS_WORDS: Record<OrderStatus, RegExp> = {
  PLACED: /\bPLACED\b/,
  ACCEPTED: /\baccepted\b/i,
  READY: /\bready\b/i,
  PICKED_UP: /picked[ _]up|on (the|its) way|out for delivery/i,
  DELIVERED: /\bdelivered\b/i,
  CANCELLED: /\bcancell?ed\b/i,
};

const STEPS = Object.keys(STATUS_WORDS) as OrderStatus[]; // in the order they happen
const NEGATED = /(?:\bnot|n't|\bnever)\s+(?:yet\s+)?(?:been\s+)?(delivered|picked up|cancell?ed|ready|accepted)\b/gi;

/** Removes true statements such as "not delivered yet", so they do not look like claims. */
function withoutTrueNegations(answer: string, status: OrderStatus): string {
  return answer.replace(NEGATED, (phrase: string, word: string) => {
    const denied = STEPS.find((step) => STATUS_WORDS[step].test(word))!;
    // Denying a later step is true. Denying the current or an earlier one is not, so mark it.
    return STEPS.indexOf(denied) > STEPS.indexOf(status) ? '' : `DENIED ${phrase}`;
  });
}

/** True when the answer states nothing that the database does not say. */
export function isGrounded(answer: string, facts: OrderFacts): boolean {
  if (answer.trim() === '') return false;
  const claims = withoutTrueNegations(answer, facts.status);
  if (claims.includes('DENIED')) return false;
  for (const [status, words] of Object.entries(STATUS_WORDS)) {
    if (status !== facts.status && words.test(claims)) return false;
  }
  // We never give the model a clock time, and "soon" is a promise we have no data for.
  if (/\d{1,2}:\d{2}|\bhours?\b|\bsoon\b|\bshortly\b/i.test(answer)) return false;
  const minutes = [...answer.matchAll(/(\d+)\s*(?:-\s*)?min/gi)].map((match) => Number(match[1]));
  return minutes.every((value) => value === etaMinutes(facts));
}

/** Used when the model fails or says something wrong. Built from the same facts. */
export function templateAnswer(facts: OrderFacts): string {
  const parts = [STATUS_SENTENCES[facts.status]];
  const finished = facts.status === 'DELIVERED' || facts.status === 'CANCELLED';
  if (facts.status === 'READY' && facts.rider_assigned) parts.push('A rider is coming to collect it.');
  if (facts.status !== 'PLACED' && facts.status !== 'CANCELLED') parts.push(explainDelay(facts));
  if (!finished && facts.eta_seconds !== null) parts.push(`It should arrive in about ${etaMinutes(facts)} minutes.`);
  return parts.join(' ');
}

/** `ask` is a parameter so tests can pretend to be a model that lies or fails. */
export async function answerQuestion(question: string, facts: OrderFacts, ask = askModel) {
  const fallback = { answer: templateAnswer(facts), answered_by: 'template' as const };
  if (ask === askModel && !config.llmApiKey) return fallback;
  try {
    const answer = await ask(question, facts);
    return isGrounded(answer, facts) ? { answer, answered_by: 'llm' as const } : fallback;
  } catch (error) {
    console.error('LLM failed, using the template:', (error as Error).message);
    return fallback;
  }
}
