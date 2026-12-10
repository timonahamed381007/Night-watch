'use strict';

const { MONEY_OUT_TYPES } = require('../validation/eventValidator');
const {
  getDhakaHour,
  parseDhakaTimestampMs,
  diffCalendarDaysDhaka,
  diffWholeMinutes,
} = require('../utils/time');

/**
 * Night Watch Rule Evaluator & §2 Keyword Table Engine
 * (Rule Language §1.3–§1.6 & §2, Problem Statement §8.2 & §10.2 Step 4)
 */

const DECISION_SEVERITY = {
  APPROVE: 1,
  HOLD: 2,
  DECLINE: 3,
};

const BUILTIN_FACTS = new Set([
  'account.balance',
  'txn.hour',
  'txn.geo_is_home',
  'txn.amount_pct_of_monthly_avg',
  'counterparty.is_new',
  'counterparty.first_seen_days',
  'counterparty.confirmed_fraud',
  'counterparty.mins_since_beneficiary_add',
]);

/**
 * Exact §2 Feature Definitions (pages 11–15 of Night_Watch_Rule_Language.pdf).
 * No other features exist; any name outside this table counts as missing (§1.6 item 5).
 */
const FEATURE_DEFS = {
  'f.agents_90m': { kind: 'distinct', types: ['MFS_CASHOUT'], key: 'account_id', field: 'agent_id', window: 90, includeCurrent: true },
  'f.bills_20m': { kind: 'count', types: ['BILL_PAY'], key: 'account_id', window: 20, includeCurrent: false },
  'f.card_30m': { kind: 'count', types: ['CARD_TXN'], key: 'card_id', window: 30, includeCurrent: false },
  'f.card_cnt_5m': { kind: 'count', types: ['CARD_TXN'], key: 'card_id', window: 5, includeCurrent: false },
  'f.card_count_10m': { kind: 'count', types: ['CARD_TXN'], key: 'card_id', window: 10, includeCurrent: false },
  'f.card_max_120m': { kind: 'max', types: ['CARD_TXN'], key: 'card_id', field: 'amount', window: 120, includeCurrent: true },
  'f.card_max_30m': { kind: 'max', types: ['CARD_TXN'], key: 'card_id', field: 'amount', window: 30, includeCurrent: false },
  'f.card_txn_15m': { kind: 'count', types: ['CARD_TXN'], key: 'card_id', window: 15, includeCurrent: false },
  'f.cash_count_60m': { kind: 'count', types: ['MFS_CASHOUT'], key: 'customer.id', window: 60, includeCurrent: false },
  'f.cash_max_45m': { kind: 'max', types: ['MFS_CASHOUT'], key: 'account_id', field: 'amount', window: 45, includeCurrent: false },
  'f.cashouts_10m': { kind: 'count', types: ['MFS_CASHOUT'], key: 'account_id', window: 10, includeCurrent: false },
  'f.cp_senders_30m': { kind: 'distinct', types: ['TRANSFER'], key: 'counterparty.account_id', field: 'account_id', window: 30, includeCurrent: true },
  'f.cust_amt_60m': { kind: 'sum', types: ['TRANSFER', 'LOGIN'], key: 'customer.id', field: 'amount', window: 60, includeCurrent: false },
  'f.dev_big_60m': { kind: 'count', types: ['TRANSFER', 'MFS_CASHOUT'], key: 'device_id', filter: (e) => typeof e.amount === 'number' && e.amount >= 10000, window: 60, includeCurrent: false },
  'f.dev_fail_30m': { kind: 'count', types: ['LOGIN'], key: 'device_id', filter: (e) => e.success === false, window: 30, includeCurrent: false },
  'f.dev_people_60m': { kind: 'distinct', types: ['LOGIN', 'TRANSFER'], key: 'device_id', field: 'customer.id', window: 60, includeCurrent: false },
  'f.devices_60m': { kind: 'distinct', types: ['LOGIN'], key: 'customer.id', field: 'device_id', window: 60, includeCurrent: false },
  'f.failed_25m': { kind: 'count', types: ['LOGIN'], key: 'customer.id', filter: (e) => e.success === false, window: 25, includeCurrent: false },
  'f.failed_logins_20m': { kind: 'count', types: ['LOGIN'], key: 'customer.id', filter: (e) => e.success === false, window: 20, includeCurrent: false },
  'f.failed_logins_30m': { kind: 'count', types: ['LOGIN'], key: 'customer.id', filter: (e) => e.success === false, window: 30, includeCurrent: false },
  'f.failed_logins_45m': { kind: 'count', types: ['LOGIN'], key: 'customer.id', filter: (e) => e.success === false, window: 45, includeCurrent: false },
  'f.failed_logins_60m': { kind: 'count', types: ['LOGIN'], key: 'customer.id', filter: (e) => e.success === false, window: 60, includeCurrent: false },
  'f.last_memo': { kind: 'latest_field', types: ['TRANSFER'], key: 'account_id', field: 'memo' },
  'f.last_out_memo': { kind: 'latest_field', types: ['TRANSFER', 'MFS_CASHOUT'], key: 'account_id', field: 'memo' },
  'f.last_reset_method': { kind: 'latest_field', types: ['PASSWORD_RESET'], key: 'customer.id', field: 'method' },
  'f.mins_since_device_change': { kind: 'mins_since', types: ['DEVICE_CHANGE'], key: 'customer.id' },
  'f.mins_since_fail': { kind: 'mins_since', types: ['LOGIN'], key: 'customer.id', filter: (e) => e.success === false },
  'f.mins_since_login': { kind: 'mins_since', types: ['LOGIN'], key: 'customer.id', filter: (e) => e.success === true },
  'f.mins_since_out': { kind: 'mins_since', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id' },
  'f.mins_since_reset': { kind: 'mins_since', types: ['PASSWORD_RESET'], key: 'customer.id' },
  'f.mins_since_sim_swap': { kind: 'mins_since', types: ['SIM_SWAP'], key: 'customer.id' },
  'f.new_device': { kind: 'latest_field', types: ['DEVICE_CHANGE'], key: 'customer.id', field: 'new_device_id' },
  'f.out_cnt_60m': { kind: 'count', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', window: 60, includeCurrent: false },
  'f.out_count_10m': { kind: 'count', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', window: 10, includeCurrent: false },
  'f.out_count_15m': { kind: 'count', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', window: 15, includeCurrent: false },
  'f.out_count_20m': { kind: 'count', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', window: 20, includeCurrent: false },
  'f.out_count_25m': { kind: 'count', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', window: 25, includeCurrent: false },
  'f.out_count_30m': { kind: 'count', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', window: 30, includeCurrent: false },
  'f.out_new_sum_90m': { kind: 'sum', types: ['TRANSFER'], key: 'account_id', field: 'amount', filter: (e) => !e.counterparty || e.counterparty.first_seen === null || e.counterparty.first_seen === undefined, window: 90, includeCurrent: false },
  'f.out_sum_30m_inc': { kind: 'sum', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', field: 'amount', window: 30, includeCurrent: true },
  'f.out_sum_15m': { kind: 'sum', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', field: 'amount', window: 15, includeCurrent: false },
  'f.out_sum_30m': { kind: 'sum', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', field: 'amount', window: 30, includeCurrent: false },
  'f.out_sum_60m': { kind: 'sum', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', field: 'amount', window: 60, includeCurrent: false },
  'f.out_sum_90m': { kind: 'sum', types: ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], key: 'account_id', field: 'amount', window: 90, includeCurrent: false },
  'f.payers_60m': { kind: 'distinct', types: ['TRANSFER'], key: 'counterparty.account_id', field: 'account_id', window: 60, includeCurrent: false },
  'f.senders_15m': { kind: 'distinct', types: ['TRANSFER'], key: 'counterparty.account_id', field: 'account_id', window: 15, includeCurrent: true },
  'f.senders_to_cp_60m': { kind: 'distinct', types: ['TRANSFER'], key: 'counterparty.account_id', field: 'account_id', window: 60, includeCurrent: true },
  'f.small_card_10m': { kind: 'count', types: ['CARD_TXN'], key: 'card_id', filter: (e) => typeof e.amount === 'number' && e.amount <= 100, window: 10, includeCurrent: false },
  'f.tr_max_60m': { kind: 'max', types: ['TRANSFER'], key: 'account_id', field: 'amount', window: 60, includeCurrent: false },
};

function isKnownGradableFact(name) {
  return BUILTIN_FACTS.has(name) || Object.prototype.hasOwnProperty.call(FEATURE_DEFS, name);
}

/**
 * Resolves a dotted path on an object (array elements cannot be addressed per §1.5).
 * Returns `null` if absent or null. Empty string `""` is preserved.
 */
function getNestedPath(obj, path) {
  const parts = path.split('.');
  let current = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object' || Array.isArray(current)) {
      return null;
    }
    if (!Object.prototype.hasOwnProperty.call(current, part)) {
      return null;
    }
    current = current[part];
  }
  return current === undefined ? null : current;
}

/**
 * Computes a built-in fact (§1.5 / §2).
 */
function computeBuiltinFact(factName, event, session) {
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);

  switch (factName) {
    case 'account.balance': {
      if (!isMoneyOut || !event.account_id) return null;
      const acc = session.accounts.get(event.account_id);
      return acc ? acc.balance : null;
    }

    case 'txn.hour': {
      if (!isMoneyOut) return null;
      return getDhakaHour(event.ts);
    }

    case 'txn.geo_is_home': {
      if (!isMoneyOut) return null;
      if (typeof event.geo !== 'string' || !event.customer || typeof event.customer.home_geo !== 'string') {
        return null;
      }
      return event.geo === event.customer.home_geo;
    }

    case 'txn.amount_pct_of_monthly_avg': {
      if (!isMoneyOut || typeof event.amount !== 'number' || !event.customer) return null;
      const denom = Math.max(1, event.customer.avg_monthly_out);
      return Math.floor((event.amount * 100) / denom);
    }

    case 'counterparty.is_new': {
      if (event.type !== 'TRANSFER' || !event.counterparty) return null;
      return event.counterparty.first_seen === null;
    }

    case 'counterparty.first_seen_days': {
      if (event.type !== 'TRANSFER' || !event.counterparty || event.counterparty.first_seen === null) {
        return null;
      }
      return diffCalendarDaysDhaka(event.ts, event.counterparty.first_seen);
    }

    case 'counterparty.confirmed_fraud': {
      if (event.type !== 'TRANSFER' || !event.counterparty) return null;
      return session.confirmedFraudPayees.has(event.counterparty.account_id);
    }

    case 'counterparty.mins_since_beneficiary_add': {
      if (event.type !== 'TRANSFER' || !event.counterparty || !event.customer) return null;
      const custId = event.customer.id;
      const payeeId = event.counterparty.account_id;
      const history = session.history || [];
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const h = history[i];
        if (
          h.type === 'BENEFICIARY_ADD' &&
          h.customer &&
          h.customer.id === custId &&
          h.beneficiary &&
          h.beneficiary.account_id === payeeId
        ) {
          return diffWholeMinutes(event.ts, h.ts);
        }
      }
      return null;
    }

    default:
      return null;
  }
}

/**
 * Computes a §2 historical feature (§1.6 rules).
 */
function computeFeature(featureName, event, session) {
  const def = FEATURE_DEFS[featureName];
  if (!def) return null;

  const currentKeyVal = getNestedPath(event, def.key);
  // §1.6 item 3: If the current event has no value at the feature's key, the feature is missing.
  if (currentKeyVal === null) return null;

  const history = session.history || [];
  const eventTsMs = parseDhakaTimestampMs(event.ts);

  // Latest-event features (no time window)
  if (def.kind === 'latest_field' || def.kind === 'mins_since') {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const h = history[i];
      if (!def.types.includes(h.type)) continue;
      if (getNestedPath(h, def.key) !== currentKeyVal) continue;
      if (def.filter && !def.filter(h)) continue;

      if (def.kind === 'mins_since') {
        return diffWholeMinutes(event.ts, h.ts);
      }
      const val = getNestedPath(h, def.field);
      return val === null ? null : val;
    }
    return null;
  }

  // Windowed features: [t - W, t] inclusive on both ends (§1.6 item 4)
  const windowStartMs = eventTsMs - def.window * 60000;
  const candidates = [];

  for (let i = 0; i < history.length; i += 1) {
    const h = history[i];
    if (!def.types.includes(h.type)) continue;
    const hKey = getNestedPath(h, def.key);
    if (hKey === null || hKey !== currentKeyVal) continue;
    if (def.filter && !def.filter(h)) continue;

    const hTsMs = parseDhakaTimestampMs(h.ts);
    if (hTsMs >= windowStartMs && hTsMs <= eventTsMs) {
      candidates.push(h);
    }
  }

  if (def.includeCurrent) {
    if (def.types.includes(event.type) && (!def.filter || def.filter(event))) {
      candidates.push(event);
    }
  }

  switch (def.kind) {
    case 'count':
      return candidates.length;

    case 'sum': {
      let total = 0;
      for (const c of candidates) {
        const val = getNestedPath(c, def.field);
        if (typeof val === 'number') {
          total += val;
        }
      }
      return total;
    }

    case 'max': {
      let maxVal = null;
      for (const c of candidates) {
        const val = getNestedPath(c, def.field);
        if (typeof val === 'number') {
          if (maxVal === null || val > maxVal) maxVal = val;
        }
      }
      return maxVal;
    }

    case 'distinct': {
      const seen = new Set();
      for (const c of candidates) {
        const val = getNestedPath(c, def.field);
        if (val !== null) {
          seen.add(`${typeof val}:${String(val)}`);
        }
      }
      return seen.size;
    }

    default:
      return null;
  }
}

function computeFact(factName, event, session) {
  if (BUILTIN_FACTS.has(factName)) {
    return computeBuiltinFact(factName, event, session);
  }
  if (Object.prototype.hasOwnProperty.call(FEATURE_DEFS, factName)) {
    return computeFeature(factName, event, session);
  }
  return null;
}

/**
 * Resolves a leaf's fact value (event.* or computed fact/feature).
 */
function resolveFactValue(factName, event, facts) {
  if (factName.startsWith('event.')) {
    return getNestedPath(event, factName.slice('event.'.length));
  }
  if (Object.prototype.hasOwnProperty.call(facts, factName)) {
    return facts[factName];
  }
  return null;
}

/**
 * Evaluates a condition AST strictly following Rule Language §1.3 & §1.4.
 */
function evaluateCondition(cond, event, facts) {
  if (!cond || typeof cond !== 'object') return false;

  if (Array.isArray(cond.all)) {
    return cond.all.every((child) => evaluateCondition(child, event, facts));
  }
  if (Array.isArray(cond.any)) {
    return cond.any.some((child) => evaluateCondition(child, event, facts));
  }
  if (Object.prototype.hasOwnProperty.call(cond, 'not')) {
    return !evaluateCondition(cond.not, event, facts);
  }

  const { fact, op, value } = cond;
  const actual = resolveFactValue(fact, event, facts);

  if (op === 'is_missing') {
    return actual === null || actual === undefined;
  }

  // §1.4: For every operator except is_missing, missing/null fact is ALWAYS false (including neq and not_in).
  if (actual === null || actual === undefined) {
    return false;
  }

  switch (op) {
    case 'eq':
      return typeof actual === typeof value && actual === value;

    case 'neq':
      if (typeof actual !== typeof value) return false;
      return actual !== value;

    case 'gt':
      return typeof actual === 'number' && typeof value === 'number' && actual > value;

    case 'gte':
      return typeof actual === 'number' && typeof value === 'number' && actual >= value;

    case 'lt':
      return typeof actual === 'number' && typeof value === 'number' && actual < value;

    case 'lte':
      return typeof actual === 'number' && typeof value === 'number' && actual <= value;

    case 'in':
      if (!Array.isArray(value)) return false;
      return value.some((item) => typeof item === typeof actual && item === actual);

    case 'not_in':
      if (!Array.isArray(value)) return false;
      return !value.some((item) => typeof item === typeof actual && item === actual);

    case 'contains_any': {
      if (typeof actual !== 'string' || !Array.isArray(value)) return false;
      const normActual = actual.normalize('NFC').toLowerCase();
      return value.some((needle) => {
        if (typeof needle !== 'string') return false;
        const normNeedle = needle.normalize('NFC').toLowerCase();
        return normActual.includes(normNeedle);
      });
    }

    default:
      return false;
  }
}

/**
 * Evaluates the live compiled ruleset for a money-out event.
 */
function evaluateRuleset(event, session) {
  const compiled = session.liveRuleset;
  const facts = {};

  // Compute every feature & built-in fact read by enabled rules (Problem Statement §8.2)
  for (const factName of compiled.requiredFacts) {
    if (isKnownGradableFact(factName)) {
      facts[factName] = computeFact(factName, event, session);
    }
  }

  const matchedRuleObjects = [];
  const matched_rules = [];
  const reason_codes = [];

  for (const rule of compiled.rules) {
    if (!rule.enabled) continue;

    if (evaluateCondition(rule.when, event, facts)) {
      matchedRuleObjects.push(rule);
      matched_rules.push(rule.id);

      const reason = rule.then && rule.then.reason ? rule.then.reason : 'NONE';
      if (reason !== 'NONE' && !reason_codes.includes(reason)) {
        reason_codes.push(reason);
      }

      if (rule.stop) {
        break;
      }
    }
  }

  let decision = compiled.defaultOutcome.decision;
  let finalReasons = reason_codes;

  if (matchedRuleObjects.length > 0) {
    let best = matchedRuleObjects[0].then.decision;
    for (const r of matchedRuleObjects) {
      if ((DECISION_SEVERITY[r.then.decision] || 0) > (DECISION_SEVERITY[best] || 0)) {
        best = r.then.decision;
      }
    }
    decision = best;
    if (finalReasons.length === 0) {
      finalReasons = ['NONE'];
    }
  } else {
    finalReasons = [compiled.defaultOutcome.reason || 'NONE'];
  }

  return {
    decision,
    reason_codes: finalReasons,
    matched_rules,
    matchedRuleObjects,
    facts,
  };
}

module.exports = {
  BUILTIN_FACTS,
  FEATURE_DEFS,
  isKnownGradableFact,
  getNestedPath,
  computeFact,
  evaluateCondition,
  evaluateRuleset,
};
