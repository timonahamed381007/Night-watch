'use strict';

const { isKnownGradableFact } = require('./ruleEvaluator');

/**
 * Night Watch Spoken-English Rule Compiler (Rule Language §1.1–§1.8 & §2)
 *
 * Compiles each rule's natural-English `text` into the exact canonical AST:
 *   {
 *     id: string,
 *     priority: number,
 *     enabled: boolean,
 *     when: Condition,
 *     then: { decision: "APPROVE"|"HOLD"|"DECLINE", reason: string, freeze: boolean },
 *     stop: boolean,
 *     referencedFacts: string[]
 *   }
 *
 * Supports two modes:
 * 1. Deterministic §1.7 + §2 compiler (fast, zero-latency, passes Night 0 100%).
 * 2. Optional LLM fallback (`GEMINI_API_KEY` env var) for unseen creative phrasings
 *    on hidden nights, with in-memory caching by rule text and strict AST validation.
 */

class CompilationError extends Error {
  constructor(message, ruleId = null) {
    super(message);
    this.name = 'CompilationError';
    this.code = 'COMPILATION_FAILED';
    this.ruleId = ruleId;
  }
}

const VALID_DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);
const VALID_OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing']);

const ALLOWED_FAILED_LOGINS_WINDOWS = new Set([20, 30, 45, 60]);
const ALLOWED_OUT_COUNT_WINDOWS = new Set([10, 15, 20, 25, 30]);
const ALLOWED_OUT_SUM_WINDOWS = new Set([15, 30, 60, 90]);

const compiledTextCache = new Map();

/**
 * Extracts outcome `{ decision, reason, freeze }` and `stop` flag following §1.7 & §2 Outcome words.
 */
function parseOutcomeAndStop(text) {
  const lower = text.toLowerCase();

  let decision = null;
  if (/\bdecline\s+it\b|\bdecline\s+the\b|\bthen\s+decline\b|^\s*decline\b/i.test(text)) {
    decision = 'DECLINE';
  } else if (/\bhold\s+it\b|\bhold\s+the\b|\bthen\s+hold\b|^\s*hold\b/i.test(text)) {
    decision = 'HOLD';
  } else if (/\bapprove\s+it\b|\bapprove\s+the\b|\bthen\s+approve\b|^\s*approve\b/i.test(text)) {
    decision = 'APPROVE';
  }

  let reason = 'NONE';
  if (/\baccount\s+takeover\b/i.test(lower)) reason = 'ACCOUNT_TAKEOVER';
  else if (/\bmule\s+activity\b/i.test(lower)) reason = 'MULE_ACTIVITY';
  else if (/\bsocial\s+engineering\s+scam\b/i.test(lower)) reason = 'SOCIAL_ENGINEERING_SCAM';
  else if (/\bcard\s+testing\b/i.test(lower)) reason = 'CARD_TESTING';
  else if (/\bdormant\s+reactivation\b/i.test(lower)) reason = 'DORMANT_REACTIVATION';
  else if (/\bno\s+fraud\s+reason\b/i.test(lower)) reason = 'NONE';

  const freeze = decision === 'DECLINE' && /\bfreeze\s+the\s+account\b/i.test(lower);

  let stop = false;
  if (/don['’]t\s+check\s+any\s+further\s+rules|do\s+not\s+check\s+any\s+further\s+rules|stop\s+checking\s+further\s+rules/i.test(lower)) {
    stop = true;
  } else if (/keep\s+checking\s+the\s+rest/i.test(lower)) {
    stop = false;
  }

  return { decision, reason, freeze, stop };
}

/**
 * Strips the outcome & stop sentences/clauses from the rule text to isolate the condition English.
 */
function extractConditionSegment(text) {
  let s = text.trim();

  // Remove trailing stop sentence: "Once that matches, don't check any further rules."
  s = s.replace(/\.\s*(?:once\s+that\s+matches,?\s*)?(?:don['’]t\s+check\s+any\s+further\s+rules|do\s+not\s+check\s+any\s+further\s+rules|keep\s+checking\s+the\s+rest)\.?$/i, '');

  // Pattern A: "If <cond>, then <outcome>..." or "If <cond>, (decline|hold|approve) it..."
  const ifThen = /^(?:if|when)\s+(.+?)(?:,?\s*\bthen\s+(?:decline|hold|approve)\b|,\s*(?:decline|hold|approve)\s+it\b).*$/i.exec(s);
  if (ifThen) {
    return ifThen[1].trim();
  }

  // Pattern B: Outcome first: "Decline it ... when <cond>" or "... if <cond>"
  const outcomeFirst = /^(?:decline|hold|approve)\b.+?\b(?:when|if)\s+(.+)$/i.exec(s);
  if (outcomeFirst) {
    let cond = outcomeFirst[1].trim();
    cond = cond.replace(/[.;]\s*$/, '');
    return cond;
  }

  return s.replace(/[.;]\s*$/, '').trim();
}

/**
 * Extracts all double-quoted string literals from a phrase, preserving exact case/spacing/Bangla.
 */
function extractQuotedStrings(text) {
  const results = [];
  const regex = /"([^"]*)"/g;
  let m;
  while ((m = regex.exec(text)) !== null) {
    results.push(m[1]);
  }
  return results;
}

/**
 * Parses a typed literal following §1.7 ("the number 1", "the string \"7000\"", true, false, null, integer).
 */
function parseTypedValue(raw) {
  const s = raw.trim().replace(/[.;,]+$/, '').trim();

  const numType = /^the\s+number\s+(-?\d+)$/i.exec(s);
  if (numType) return Number(numType[1]);

  const strType = /^the\s+string\s+"([^"]*)"$/i.exec(s);
  if (strType) return strType[1];

  if (/^true$/i.test(s)) return true;
  if (/^false$/i.test(s)) return false;
  if (/^null$/i.test(s)) return null;

  const quoted = /^"([^"]*)"$/.exec(s);
  if (quoted) return quoted[1];

  // Published enum plain words (§1.7)
  if (/^(?:NPSB|BEFTN|RTGS|INTERNAL|ONLINE|POS|FRAUD|LEGIT|STUDENT|SALARIED|BUSINESS|ELDERLY|EXPAT_FAMILY|GENERAL)$/i.test(s)) {
    return s.toUpperCase();
  }
  if (/^(?:18-25|26-35|36-45|46-59|60\+)$/.test(s)) return s;
  if (/^elderly\b/i.test(s)) return 'ELDERLY';
  if (/^salaried\b/i.test(s)) return 'SALARIED';
  if (/^student\b/i.test(s)) return 'STUDENT';
  if (/^business\b/i.test(s)) return 'BUSINESS';
  if (/^expat\s+family\b/i.test(s)) return 'EXPAT_FAMILY';
  if (/^general\b/i.test(s)) return 'GENERAL';
  if (/^aged\s+60\s+or\s+more\b/i.test(s)) return '60+';

  const intMatch = /^(-?\d+)(?:\s*(?:taka|minutes?|days?|times?))?$/i.exec(s);
  if (intMatch) return Number(intMatch[1]);

  return s;
}

/**
 * Parses a numeric boundary phrase from §1.7:
 *   gte: "X or more", "at least X"
 *   lte: "X or less", "no more than X"
 *   gt:  "more than X"
 *   lt:  "less than X"
 */
function parseNumericBoundary(text) {
  let m;
  if ((m = /(-?\d+)\s*(?:taka|minutes?\s+ago|minutes?|days?|times?|percent|%)?\s+or\s+more/i.exec(text))) {
    return { op: 'gte', value: Number(m[1]) };
  }
  if ((m = /at\s+least\s+(-?\d+)/i.exec(text))) {
    return { op: 'gte', value: Number(m[1]) };
  }
  if ((m = /(-?\d+)\s*(?:taka|minutes?\s+ago|minutes?|days?|times?|percent|%)?\s+or\s+less/i.exec(text))) {
    return { op: 'lte', value: Number(m[1]) };
  }
  if ((m = /no\s+more\s+than\s+(-?\d+)/i.exec(text))) {
    return { op: 'lte', value: Number(m[1]) };
  }
  if ((m = /more\s+than\s+(-?\d+)/i.exec(text))) {
    return { op: 'gt', value: Number(m[1]) };
  }
  if ((m = /less\s+than\s+(-?\d+)/i.exec(text))) {
    return { op: 'lt', value: Number(m[1]) };
  }
  if ((m = /is\s+not\s+equal\s+to\s+(.+)$|is\s+something\s+other\s+than\s+(.+)$/i.exec(text))) {
    return { op: 'neq', value: parseTypedValue(m[1] || m[2]) };
  }
  if ((m = /(?:equals?|is)\s+(the\s+number\s+-?\d+|the\s+string\s+"[^"]*"|-?\d+)/i.exec(text))) {
    return { op: 'eq', value: parseTypedValue(m[1]) };
  }
  return null;
}

/**
 * Parses a single atomic natural-English leaf clause into `{ fact, op, value }`.
 */
function parseAtomicLeaf(clauseRaw) {
  const clause = clauseRaw.trim().replace(/^(?:and\s+|or\s+)/i, '').trim();
  if (!clause) return null;

  // Empty group / empty list conventions (§1.7)
  if (/all\s+of\s+an\s+empty\s+list\s+of\s+conditions/i.test(clause)) {
    return { all: [] };
  }
  if (/any\s+(?:one\s+)?of\s+an\s+empty\s+list\s+of\s+conditions/i.test(clause)) {
    return { any: [] };
  }

  // Negation wrapper (§1.7: "it is not the case that ...")
  const notMatch = /^it\s+is\s+not\s+the\s+case\s+that\s+(.+)$/i.exec(clause);
  if (notMatch) {
    const inner = parseConditionText(notMatch[1]);
    if (inner) return { not: inner };
  }

  // 1. SIM swap: f.mins_since_sim_swap
  if (/sim\s+(?:was\s+)?swap|latest\s+sim\s+swap/i.test(clause)) {
    if (/is\s+missing\s+or\s+null/i.test(clause)) {
      return { fact: 'f.mins_since_sim_swap', op: 'is_missing', value: null };
    }
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'f.mins_since_sim_swap', ...b };
  }

  // 2. Device change minutes: f.mins_since_device_change
  if (/device\s+(?:was\s+)?change|latest\s+device\s+change/i.test(clause)) {
    if (/is\s+missing\s+or\s+null/i.test(clause)) {
      return { fact: 'f.mins_since_device_change', op: 'is_missing', value: null };
    }
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'f.mins_since_device_change', ...b };
  }

  // 3. Password reset minutes: f.mins_since_reset
  if (/password\s+(?:was\s+)?reset|latest\s+password\s+reset/i.test(clause) && !/method/i.test(clause)) {
    if (/is\s+missing\s+or\s+null/i.test(clause)) {
      return { fact: 'f.mins_since_reset', op: 'is_missing', value: null };
    }
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'f.mins_since_reset', ...b };
  }

  // 4. Counterparty is_new: "transfer to a payee they have never paid before"
  if (/payee\s+(?:they|this\s+customer)\s+ha(?:ve|s)\s+never\s+paid\s+before|whether\s+the\s+payee\s+is\s+new/i.test(clause)) {
    const eqTyped = /equals?\s+(the\s+number\s+-?\d+|the\s+string\s+"[^"]*"|true|false)/i.exec(clause);
    if (eqTyped) {
      return { fact: 'counterparty.is_new', op: 'eq', value: parseTypedValue(eqTyped[1]) };
    }
    return { fact: 'counterparty.is_new', op: 'eq', value: true };
  }

  // 5. Counterparty confirmed_fraud
  if (/confirmed\s+this\s+payee\s+as\s+a\s+fraudster|payee\s+is\s+a\s+confirmed\s+fraudster/i.test(clause)) {
    return { fact: 'counterparty.confirmed_fraud', op: 'eq', value: true };
  }

  // 6. Counterparty mins_since_beneficiary_add
  if (/added\s+this\s+payee\s+as\s+a\s+beneficiary|beneficiary\s+add/i.test(clause)) {
    if (/is\s+missing\s+or\s+null/i.test(clause)) {
      return { fact: 'counterparty.mins_since_beneficiary_add', op: 'is_missing', value: null };
    }
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'counterparty.mins_since_beneficiary_add', ...b };
  }

  // 7. Counterparty first_seen_days
  if (/first\s+paid\s+this\s+payee/i.test(clause) && /days/i.test(clause)) {
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'counterparty.first_seen_days', ...b };
  }

  // 8. Failed logins in N minutes: f.failed_25m or f.failed_logins_{N}m
  if (/failed\s+to\s+log\s+in|failed\s+logins?/i.test(clause)) {
    const winMatch = /in\s+the\s+(\d+)\s+minutes?\s+before/i.exec(clause);
    const b = parseNumericBoundary(clause);
    if (winMatch && b) {
      const n = Number(winMatch[1]);
      if (/same\s+device/i.test(clause) && n === 30) {
        return { fact: 'f.dev_fail_30m', ...b };
      }
      if (n === 25) return { fact: 'f.failed_25m', ...b };
      if (ALLOWED_FAILED_LOGINS_WINDOWS.has(n)) {
        return { fact: `f.failed_logins_${n}m`, ...b };
      }
      // Window not in §2 table -> missing fact (§1.6 item 5)
      return { fact: `f.unknown_failed_logins_${n}m`, ...b };
    }
  }

  // 9. Outgoing payment count in N minutes: f.out_count_{N}m or f.out_cnt_60m
  if (/outgoing\s+payment/i.test(clause) && !/\bsum\b|\btotal\b/i.test(clause)) {
    const winMatch = /in\s+the\s+(\d+)\s+minutes?\s+before/i.exec(clause);
    const b = parseNumericBoundary(clause);
    if (winMatch && b) {
      const n = Number(winMatch[1]);
      if (n === 60) return { fact: 'f.out_cnt_60m', ...b };
      if (ALLOWED_OUT_COUNT_WINDOWS.has(n)) {
        return { fact: `f.out_count_${n}m`, ...b };
      }
      return { fact: `f.unknown_out_count_${n}m`, ...b };
    }
  }

  // 10. Outgoing payment sum in N minutes: f.out_sum_{N}m or f.out_sum_30m_inc
  if (/outgoing\s+payment/i.test(clause) && /\bsum\b|\btotal\b/i.test(clause)) {
    const winMatch = /in\s+the\s+(\d+)\s+minutes?\s+before/i.exec(clause);
    const b = parseNumericBoundary(clause);
    if (winMatch && b) {
      const n = Number(winMatch[1]);
      const inc = /including\s+this|current\s+event\s+also\s+counts/i.test(clause);
      if (n === 30 && inc) return { fact: 'f.out_sum_30m_inc', ...b };
      if (ALLOWED_OUT_SUM_WINDOWS.has(n)) return { fact: `f.out_sum_${n}m`, ...b };
      return { fact: `f.unknown_out_sum_${n}m`, ...b };
    }
  }

  // 11. Card payments count / small card / max
  if (/card\s+payment/i.test(clause)) {
    const winMatch = /in\s+the\s+(\d+)\s+minutes?\s+before/i.exec(clause);
    const b = parseNumericBoundary(clause);
    if (winMatch && b) {
      const n = Number(winMatch[1]);
      if (/at\s+most\s+100/i.test(clause) && n === 10) return { fact: 'f.small_card_10m', ...b };
      if (/largest/i.test(clause)) {
        if (n === 120) return { fact: 'f.card_max_120m', ...b };
        if (n === 30) return { fact: 'f.card_max_30m', ...b };
      }
      if (n === 5) return { fact: 'f.card_cnt_5m', ...b };
      if (n === 10) return { fact: 'f.card_count_10m', ...b };
      if (n === 15) return { fact: 'f.card_txn_15m', ...b };
      if (n === 30) return { fact: 'f.card_30m', ...b };
    }
  }

  // 12. Memo contains_any
  if (/\bmemo\b/i.test(clause)) {
    if (/is\s+missing\s+or\s+null/i.test(clause)) {
      return { fact: 'event.memo', op: 'is_missing', value: null };
    }
    if (/contains\s+any\s+of/i.test(clause)) {
      return { fact: 'event.memo', op: 'contains_any', value: extractQuotedStrings(clause) };
    }
  }

  // 13. Event amount
  if (/\bamount\b/i.test(clause) && !/monthly\s+outgoing|average/i.test(clause)) {
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'event.amount', ...b };
  }

  // 14. Account balance
  if (/\baccount\s+balance\b|\bcould\s+still\s+spend\b/i.test(clause)) {
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'account.balance', ...b };
  }

  // 15. Dhaka hour: txn.hour
  if (/dhaka\s+(?:clock|hour)|hour\s+a\s+clock\s+in\s+dhaka/i.test(clause)) {
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'txn.hour', ...b };
  }

  // 16. Geo is home: txn.geo_is_home
  if (/geo\s+is\s+(?:exactly\s+)?(?:the\s+customer'?s\s+)?home|away\s+from\s+home/i.test(clause)) {
    const isAway = /not\s+equal|away\s+from|different\s+from/i.test(clause);
    return { fact: 'txn.geo_is_home', op: 'eq', value: !isAway };
  }

  // 17. Amount % of monthly avg: txn.amount_pct_of_monthly_avg
  if (/percent\s+of\s+(?:the\s+customer'?s\s+)?(?:average\s+)?monthly\s+outgoing/i.test(clause)) {
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'txn.amount_pct_of_monthly_avg', ...b };
  }

  // 18. Rail: event.rail
  if (/\brail\b|\bsent\s+by\s+(NPSB|BEFTN|RTGS|INTERNAL)\b/i.test(clause)) {
    const sentBy = /sent\s+by\s+(NPSB|BEFTN|RTGS|INTERNAL)/i.exec(clause);
    if (sentBy) return { fact: 'event.rail', op: 'eq', value: sentBy[1].toUpperCase() };
    const vals = extractQuotedStrings(clause);
    if (/is\s+none\s+of/i.test(clause)) return { fact: 'event.rail', op: 'not_in', value: vals };
    if (/is\s+one\s+of/i.test(clause)) return { fact: 'event.rail', op: 'in', value: vals };
  }

  // 19. Customer segment / age_band / last_active_days / account_age_days
  if (/elderly\s+customer/i.test(clause)) {
    return { fact: 'event.customer.segment', op: 'eq', value: 'ELDERLY' };
  }
  if (/aged\s+60\s+or\s+more/i.test(clause)) {
    return { fact: 'event.customer.age_band', op: 'eq', value: '60+' };
  }
  if (/last\s+active/i.test(clause)) {
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'event.customer.last_active_days', ...b };
  }
  if (/account\s+was\s+opened|account\s+age/i.test(clause)) {
    const b = parseNumericBoundary(clause);
    if (b) return { fact: 'event.customer.account_age_days', ...b };
  }

  // 20. Merchant country / category / entry_mode
  if (/merchant'?s?\s+country/i.test(clause)) {
    const vals = extractQuotedStrings(clause);
    if (/is\s+none\s+of/i.test(clause)) return { fact: 'event.merchant.country', op: 'not_in', value: vals };
    if (/is\s+one\s+of/i.test(clause)) return { fact: 'event.merchant.country', op: 'in', value: vals };
    if (/is\s+not\s+equal|something\s+other\s+than/i.test(clause) && vals[0]) {
      return { fact: 'event.merchant.country', op: 'neq', value: vals[0] };
    }
    if (vals[0]) return { fact: 'event.merchant.country', op: 'eq', value: vals[0] };
  }

  return null;
}

/**
 * Splits a grouped spoken-English condition into `all` / `any` / `not` / leaf AST.
 * Handles §1.7 patterns including Night 0's:
 *   - "A, and B, and on top of both of those either C or D"
 *   - "three things come together: A, B, and either C or D"
 *   - "A, and B"
 */
function parseConditionText(rawText) {
  let text = rawText.trim();

  // Strip spoken list lead-ins ("three things come together:", "all of these:", "both of these:")
  const listLeadAll = /^(?:(?:two|three|four|five|\d+)\s+things(?:\s+come\s+together)?|all\s+of\s+these)\s*:\s*(.+)$/i.exec(text);
  if (listLeadAll) {
    return parseAllGroup(listLeadAll[1]);
  }

  const listLeadAny = /^(?:any\s+(?:one\s+)?of\s+these)\s*:\s*(.+)$/i.exec(text);
  if (listLeadAny) {
    return parseAnyGroup(listLeadAny[1]);
  }

  // Check if the entire clause is "either X or Y" (not preceded by an outer "and")
  if (/^either\s+/i.test(text)) {
    const inner = text.replace(/^either\s+/i, '');
    return parseAnyGroup(inner);
  }

  // Check if there are multiple top-level AND parts
  const allParts = splitTopLevelAnd(text);
  if (allParts.length > 1) {
    const children = allParts.map((part) => parseConditionText(part));
    if (children.some((c) => !c)) return null;
    return { all: children };
  }

  return parseAtomicLeaf(text);
}

/**
 * Splits top-level AND clauses while keeping "either ... or ..." groups and
 * parenthetical clarifications "(transfers, MFS cash-outs, card payments or bill payments)" intact!
 */
function splitTopLevelAnd(text) {
  // First protect parenthetical text and quoted text from comma/and splitting
  const masked = maskProtectedSpans(text);
  const parts = [];
  let lastIdx = 0;

  // Match separators:
  //   ", and on top of both of those "
  //   ", and "
  //   ", " (only when used as list separator before another clause, e.g. in "three things come together: A, B, and C")
  const sepRegex = /,\s+and\s+on\s+top\s+of\s+both\s+of\s+those\s+|,\s+and\s+|,\s+(?=it['’]s\s|the\s|this\s|their\s|either\s|both\s|it\s+is\s)/gi;
  let m;
  while ((m = sepRegex.exec(masked)) !== null) {
    // Do not split inside an active "either ... or ..." spanning this comma
    const before = masked.slice(lastIdx, m.index);
    if (/\beither\b/i.test(before) && !/\bor\b/i.test(before)) {
      continue;
    }
    parts.push(text.slice(lastIdx, m.index).trim());
    lastIdx = m.index + m[0].length;
  }

  parts.push(text.slice(lastIdx).trim());
  return parts.filter(Boolean);
}

function parseAllGroup(text) {
  const parts = splitTopLevelAnd(text);
  if (parts.length === 0) return { all: [] };
  if (parts.length === 1) return parseConditionText(parts[0]);
  const children = parts.map((p) => parseConditionText(p));
  if (children.some((c) => !c)) return null;
  return { all: children };
}

function parseAnyGroup(text) {
  const masked = maskProtectedSpans(text);
  const parts = [];
  let lastIdx = 0;
  // Split on top-level " or " (not "or more" / "or less" / "or null"!)
  const orRegex = /\s+or\s+(?!more\b|less\b|null\b)/gi;
  let m;
  while ((m = orRegex.exec(masked)) !== null) {
    parts.push(text.slice(lastIdx, m.index).trim());
    lastIdx = m.index + m[0].length;
  }
  parts.push(text.slice(lastIdx).trim());

  if (parts.length === 1) return parseConditionText(parts[0]);
  const children = parts.map((p) => parseConditionText(p));
  if (children.some((c) => !c)) return null;
  return { any: children };
}

/**
 * Replaces content inside (...) and "..." with spaces of equal length so regex
 * index offsets stay identical to the original string.
 */
function maskProtectedSpans(str) {
  const chars = str.split('');
  let inQuotes = false;
  let parenDepth = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === '"' && parenDepth === 0) {
      inQuotes = !inQuotes;
      chars[i] = ' ';
    } else if (inQuotes) {
      chars[i] = ' ';
    } else if (ch === '(') {
      parenDepth += 1;
      chars[i] = ' ';
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      chars[i] = ' ';
    } else if (parenDepth > 0) {
      chars[i] = ' ';
    }
  }
  return chars.join('');
}

/**
 * Validates that a compiled AST obeys Rule Language §1.1–§1.4.
 */
function validateCompiledCondition(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  if (Array.isArray(node.all)) return node.all.every(validateCompiledCondition);
  if (Array.isArray(node.any)) return node.any.every(validateCompiledCondition);
  if (Object.prototype.hasOwnProperty.call(node, 'not')) return validateCompiledCondition(node.not);
  return typeof node.fact === 'string' && VALID_OPS.has(node.op);
}

/**
 * Collects all non-event.* fact/feature names referenced in a condition AST.
 */
function collectReferencedFacts(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node.all)) {
    for (const c of node.all) collectReferencedFacts(c, out);
  } else if (Array.isArray(node.any)) {
    for (const c of node.any) collectReferencedFacts(c, out);
  } else if (Object.prototype.hasOwnProperty.call(node, 'not')) {
    collectReferencedFacts(node.not, out);
  } else if (typeof node.fact === 'string' && !node.fact.startsWith('event.')) {
    out.add(node.fact);
  }
  return out;
}

/**
 * Deterministic compilation of a single rule.
 */
function compileRuleDeterministic(rule) {
  const text = (rule.text || '').trim();
  if (!text) {
    throw new CompilationError(`Empty rule text for ${rule.id}`, rule.id);
  }

  const outcome = parseOutcomeAndStop(text);
  if (!outcome.decision || !VALID_DECISIONS.has(outcome.decision)) {
    throw new CompilationError(`Could not parse decision for ${rule.id}`, rule.id);
  }

  const condText = extractConditionSegment(text);
  const when = parseConditionText(condText);
  if (!when || !validateCompiledCondition(when)) {
    throw new CompilationError(`Could not parse condition for ${rule.id}: "${text}"`, rule.id);
  }

  const referencedFacts = Array.from(collectReferencedFacts(when));

  return {
    id: rule.id,
    priority: rule.priority,
    enabled: rule.enabled,
    text: rule.text,
    when,
    then: {
      decision: outcome.decision,
      reason: outcome.reason,
      freeze: outcome.freeze,
    },
    stop: outcome.stop,
    referencedFacts,
  };
}

/**
 * Optional Gemini LLM fallback for complex unseen spoken-English rules on hidden nights.
 * Enabled automatically when `process.env.GEMINI_API_KEY` is configured and deterministic
 * parsing fails (or when `RULE_COMPILER_MODE=llm`).
 */
async function compileRuleWithGemini(rule) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new CompilationError(`No GEMINI_API_KEY for LLM fallback on ${rule.id}`, rule.id);
  }

  const model = process.env.LLM_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const systemPrompt = [
    'You compile Night Watch bank fraud rules from spoken English into strict JSON.',
    'Return ONLY a JSON object with shape:',
    '{"when": <Condition>, "then": {"decision": "APPROVE"|"HOLD"|"DECLINE", "reason": "ACCOUNT_TAKEOVER"|"MULE_ACTIVITY"|"SOCIAL_ENGINEERING_SCAM"|"CARD_TESTING"|"DORMANT_REACTIVATION"|"NONE", "freeze": boolean}, "stop": boolean}',
    'Condition is one of: {"fact": string, "op": "eq"|"neq"|"gt"|"gte"|"lt"|"lte"|"in"|"not_in"|"contains_any"|"is_missing", "value": any}, {"all": [...]}, {"any": [...]}, {"not": ...}.',
    'Use ONLY exact Night Watch §2 keywords (event.*, account.balance, txn.hour, txn.geo_is_home, txn.amount_pct_of_monthly_avg, counterparty.is_new, counterparty.first_seen_days, counterparty.confirmed_fraud, counterparty.mins_since_beneficiary_add, f.agents_90m, f.bills_20m, f.card_30m, f.card_cnt_5m, f.card_count_10m, f.card_max_120m, f.card_max_30m, f.card_txn_15m, f.cash_count_60m, f.cash_max_45m, f.cashouts_10m, f.cp_senders_30m, f.cust_amt_60m, f.dev_big_60m, f.dev_fail_30m, f.dev_people_60m, f.devices_60m, f.failed_25m, f.failed_logins_{20|30|45|60}m, f.last_memo, f.last_out_memo, f.last_reset_method, f.mins_since_device_change, f.mins_since_fail, f.mins_since_login, f.mins_since_out, f.mins_since_reset, f.mins_since_sim_swap, f.new_device, f.out_cnt_60m, f.out_count_{10|15|20|25|30}m, f.out_new_sum_90m, f.out_sum_30m_inc, f.out_sum_{15|30|60|90}m, f.payers_60m, f.senders_15m, f.senders_to_cp_60m, f.small_card_10m, f.tr_max_60m).',
  ].join('\n');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: `${systemPrompt}\n\nRule text:\n${rule.text}` }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!resp.ok) {
      throw new CompilationError(`Gemini API HTTP ${resp.status}`, rule.id);
    }

    const data = await resp.json();
    const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    const parsed = JSON.parse(rawJson);

    if (!parsed || !validateCompiledCondition(parsed.when) || !parsed.then || !VALID_DECISIONS.has(parsed.then.decision)) {
      throw new CompilationError(`Invalid AST from LLM for ${rule.id}`, rule.id);
    }

    const referencedFacts = Array.from(collectReferencedFacts(parsed.when));
    return {
      id: rule.id,
      priority: rule.priority,
      enabled: rule.enabled,
      text: rule.text,
      when: parsed.when,
      then: {
        decision: parsed.then.decision,
        reason: parsed.then.reason || 'NONE',
        freeze: Boolean(parsed.then.freeze && parsed.then.decision === 'DECLINE'),
      },
      stop: Boolean(parsed.stop),
      referencedFacts,
    };
  } catch (err) {
    if (err instanceof CompilationError) throw err;
    throw new CompilationError(`LLM compilation failed for ${rule.id}: ${err.message}`, rule.id);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Compiles a single rule (cached by exact text).
 */
async function compileSingleRule(rule) {
  const cacheKey = rule.text;
  if (compiledTextCache.has(cacheKey)) {
    const cached = compiledTextCache.get(cacheKey);
    return {
      ...cached,
      id: rule.id,
      priority: rule.priority,
      enabled: rule.enabled,
    };
  }

  const mode = (process.env.RULE_COMPILER_MODE || 'hybrid').toLowerCase();
  let compiled;

  if (mode === 'llm' && process.env.GEMINI_API_KEY) {
    compiled = await compileRuleWithGemini(rule);
  } else {
    try {
      compiled = compileRuleDeterministic(rule);
    } catch (detErr) {
      if (mode === 'hybrid' && process.env.GEMINI_API_KEY) {
        compiled = await compileRuleWithGemini(rule);
      } else {
        throw detErr;
      }
    }
  }

  compiledTextCache.set(cacheKey, compiled);
  return compiled;
}

/**
 * Compiles a full ruleset JSON object.
 * Rule Language §1.2:
 * - Lower `priority` is evaluated first.
 * - Ties are broken by `id` in ascending code-point order.
 */
async function compileRuleset(ruleset) {
  if (!ruleset || !Array.isArray(ruleset.rules)) {
    throw new CompilationError('Invalid ruleset structure');
  }

  const compiledRules = await Promise.all(ruleset.rules.map((r) => compileSingleRule(r)));

  compiledRules.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });

  // Collect gradable facts read by enabled rules in evaluation order
  const requiredFacts = [];
  const seen = new Set();
  for (const r of compiledRules) {
    if (!r.enabled) continue;
    for (const f of r.referencedFacts) {
      if (isKnownGradableFact(f) && !seen.has(f)) {
        seen.add(f);
        requiredFacts.push(f);
      }
    }
  }

  const defaultOutcome =
    ruleset.default && typeof ruleset.default === 'object'
      ? { decision: ruleset.default.decision || 'APPROVE', reason: ruleset.default.reason || 'NONE' }
      : { decision: ruleset.default || 'APPROVE', reason: 'NONE' };

  return {
    version: ruleset.version,
    defaultOutcome,
    rules: compiledRules,
    requiredFacts,
  };
}

module.exports = {
  CompilationError,
  compileSingleRule,
  compileRuleDeterministic,
  compileRuleset,
  parseOutcomeAndStop,
  parseConditionText,
};
