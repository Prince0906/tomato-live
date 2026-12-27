import { config } from '../config.js';
import type { OrderStatus } from '../orders/model.js';
import type { OrderFacts } from './facts.js';
import { askModel, etaMinutes } from './model.js';
import { EXPLANATIONS, STATUS_SENTENCES } from './wording.js';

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

/** True when the answer states nothing that the database does not say. */
export function isGrounded(answer: string, facts: OrderFacts): boolean {
  if (answer.trim() === '') return false;
  for (const [status, words] of Object.entries(STATUS_WORDS)) {
    if (status !== facts.status && words.test(answer)) return false;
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
  if (!finished && facts.status !== 'PLACED') parts.push(EXPLANATIONS[facts.delay_reason]);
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
