'use strict';

const { isValidDhakaTimestamp, isValidDateString } = require('../utils/time');

/**
 * Request Schema & 400 Error Validation (Problem Statement §7, §8.4 & Rule Language §1.1)
 */

const EVENT_TYPES = new Set([
  'ANALYST_VERDICT',
  'BENEFICIARY_ADD',
  'BILL_PAY',
  'CARD_TXN',
  'DEVICE_CHANGE',
  'LOGIN',
  'MFS_CASHOUT',
  'PASSWORD_RESET',
  'REMITTANCE_IN',
  'RULES_UPDATE',
  'SALARY_CREDIT',
  'SESSION_END',
  'SESSION_START',
  'SIM_SWAP',
  'TRANSFER',
]);

const MONEY_IN_TYPES = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
const MONEY_OUT_TYPES = new Set(['TRANSFER', 'CARD_TXN', 'MFS_CASHOUT', 'BILL_PAY']);
const MONEY_TYPES = new Set([...MONEY_IN_TYPES, ...MONEY_OUT_TYPES]);

const VALID_RAILS = new Set(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const VALID_ENTRY_MODES = new Set(['ONLINE', 'POS']);
const VALID_VERDICTS = new Set(['FRAUD', 'LEGIT']);
const VALID_DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);
const VALID_SEGMENTS = new Set([
  'STUDENT',
  'SALARIED',
  'BUSINESS',
  'ELDERLY',
  'EXPAT_FAMILY',
  'GENERAL',
]);
const VALID_AGE_BANDS = new Set(['18-25', '26-35', '36-45', '46-59', '60+']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function err(code, status = 400) {
  return { ok: false, status, error: code };
}

function requireField(obj, key) {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined || obj[key] === null) {
    return err('MISSING_FIELD');
  }
  return null;
}

function validateNonEmptyStringField(obj, key) {
  const missing = requireField(obj, key);
  if (missing) return missing;
  if (!isNonEmptyString(obj[key])) return err('INVALID_FIELD');
  return null;
}

function validateCustomerBlock(customer) {
  if (customer === undefined || customer === null) return err('MISSING_FIELD');
  if (!isPlainObject(customer)) return err('INVALID_FIELD');

  const requiredFields = [
    'id',
    'segment',
    'age_band',
    'account_age_days',
    'last_active_days',
    'avg_monthly_out',
    'home_geo',
  ];

  for (const field of requiredFields) {
    const missing = requireField(customer, field);
    if (missing) return missing;
  }

  if (!isNonEmptyString(customer.id)) return err('INVALID_FIELD');
  if (typeof customer.segment !== 'string' || !VALID_SEGMENTS.has(customer.segment)) {
    return err('INVALID_FIELD');
  }
  if (typeof customer.age_band !== 'string' || !VALID_AGE_BANDS.has(customer.age_band)) {
    return err('INVALID_FIELD');
  }
  if (!isNonNegativeInt(customer.account_age_days)) return err('INVALID_FIELD');
  if (!isNonNegativeInt(customer.last_active_days)) return err('INVALID_FIELD');
  if (!isNonNegativeInt(customer.avg_monthly_out)) return err('INVALID_FIELD');
  if (!isNonEmptyString(customer.home_geo)) return err('INVALID_FIELD');

  return null;
}

function validateCounterpartyBlock(counterparty) {
  if (counterparty === undefined || counterparty === null) return err('MISSING_FIELD');
  if (!isPlainObject(counterparty)) return err('INVALID_FIELD');

  for (const key of ['account_id', 'bank', 'name']) {
    const res = validateNonEmptyStringField(counterparty, key);
    if (res) return res;
  }

  if (!Object.prototype.hasOwnProperty.call(counterparty, 'first_seen') || counterparty.first_seen === undefined) {
    return err('MISSING_FIELD');
  }
  if (counterparty.first_seen !== null && !isValidDateString(counterparty.first_seen)) {
    return err('INVALID_FIELD');
  }

  return null;
}

function validateBeneficiaryBlock(beneficiary) {
  if (beneficiary === undefined || beneficiary === null) return err('MISSING_FIELD');
  if (!isPlainObject(beneficiary)) return err('INVALID_FIELD');

  for (const key of ['account_id', 'bank', 'name']) {
    const res = validateNonEmptyStringField(beneficiary, key);
    if (res) return res;
  }
  return null;
}

function validateMerchantBlock(merchant) {
  if (merchant === undefined || merchant === null) return err('MISSING_FIELD');
  if (!isPlainObject(merchant)) return err('INVALID_FIELD');

  for (const key of ['id', 'category', 'country']) {
    const res = validateNonEmptyStringField(merchant, key);
    if (res) return res;
  }
  return null;
}

function validateRulesetBlock(ruleset) {
  if (ruleset === undefined || ruleset === null) return err('MISSING_FIELD');
  if (!isPlainObject(ruleset)) return err('INVALID_FIELD');

  for (const key of ['version', 'default', 'rules']) {
    const missing = requireField(ruleset, key);
    if (missing) return missing;
  }

  if (!isNonEmptyString(ruleset.version)) return err('INVALID_FIELD');

  // Rule Language §1.1: default is { "decision": decision, "reason": reason }
  if (!isPlainObject(ruleset.default)) return err('INVALID_FIELD');
  const dMissing = requireField(ruleset.default, 'decision') || requireField(ruleset.default, 'reason');
  if (dMissing) return dMissing;
  if (typeof ruleset.default.decision !== 'string' || !VALID_DECISIONS.has(ruleset.default.decision)) {
    return err('INVALID_FIELD');
  }
  if (!isNonEmptyString(ruleset.default.reason)) return err('INVALID_FIELD');

  if (!Array.isArray(ruleset.rules)) return err('INVALID_FIELD');
  for (const rule of ruleset.rules) {
    if (!isPlainObject(rule)) return err('INVALID_FIELD');
    for (const key of ['id', 'priority', 'enabled', 'text']) {
      const missing = requireField(rule, key);
      if (missing) return missing;
    }
    if (!isNonEmptyString(rule.id)) return err('INVALID_FIELD');
    if (typeof rule.priority !== 'number' || !Number.isInteger(rule.priority)) return err('INVALID_FIELD');
    if (typeof rule.enabled !== 'boolean') return err('INVALID_FIELD');
    if (typeof rule.text !== 'string') return err('INVALID_FIELD');
  }

  return null;
}

function validateConfigBlock(config) {
  if (config === undefined || config === null) return err('MISSING_FIELD');
  if (!isPlainObject(config)) return err('INVALID_FIELD');

  for (const key of ['night_start', 'night_end', 'hold_capacity_per_hour', 'gap_timeout_ms', 'accounts', 'rules']) {
    const missing = requireField(config, key);
    if (missing) return missing;
  }

  if (!isValidDhakaTimestamp(config.night_start)) return err('INVALID_FIELD');
  if (!isValidDhakaTimestamp(config.night_end)) return err('INVALID_FIELD');
  if (!isNonNegativeInt(config.hold_capacity_per_hour)) return err('INVALID_FIELD');
  if (!isPositiveInt(config.gap_timeout_ms)) return err('INVALID_FIELD');

  if (!Array.isArray(config.accounts)) return err('INVALID_FIELD');
  for (const acc of config.accounts) {
    if (!isPlainObject(acc)) return err('INVALID_FIELD');
    for (const key of ['account_id', 'customer_id', 'balance']) {
      const missing = requireField(acc, key);
      if (missing) return missing;
    }
    if (!isNonEmptyString(acc.account_id)) return err('INVALID_FIELD');
    if (!isNonEmptyString(acc.customer_id)) return err('INVALID_FIELD');
    if (!isNonNegativeInt(acc.balance)) return err('INVALID_FIELD');
  }

  return validateRulesetBlock(config.rules);
}

function validateOptionalMemo(event) {
  if (Object.prototype.hasOwnProperty.call(event, 'memo') && event.memo !== undefined && event.memo !== null) {
    if (typeof event.memo !== 'string') return err('INVALID_FIELD');
  }
  return null;
}

function validateMoneyCore(event) {
  let check = validateCustomerBlock(event.customer);
  if (check) return check;

  check = validateNonEmptyStringField(event, 'account_id');
  if (check) return check;

  check = requireField(event, 'amount');
  if (check) return check;
  if (!isPositiveInt(event.amount)) return err('INVALID_FIELD');

  return null;
}

function validateEvent(event, sessionManager) {
  if (!isPlainObject(event)) {
    return err('MALFORMED_JSON');
  }

  // 1. Envelope checks
  for (const field of ['session_id', 'seq', 'type', 'ts', 'received_at']) {
    const missing = requireField(event, field);
    if (missing) return missing;
  }

  if (!isNonEmptyString(event.session_id)) return err('INVALID_FIELD');
  if (!isPositiveInt(event.seq)) return err('INVALID_FIELD');
  if (typeof event.type !== 'string') return err('INVALID_FIELD');
  if (!EVENT_TYPES.has(event.type)) return err('UNKNOWN_TYPE');

  if (!isValidDhakaTimestamp(event.ts)) return err('INVALID_FIELD');
  if (!isValidDhakaTimestamp(event.received_at)) return err('INVALID_FIELD');

  // 2. Type-specific schema validation
  let check = null;
  switch (event.type) {
    case 'SESSION_START':
      check = validateConfigBlock(event.config);
      break;

    case 'SESSION_END':
      break;

    case 'RULES_UPDATE':
      check = validateRulesetBlock(event.rules);
      break;

    case 'ANALYST_VERDICT':
      check = requireField(event, 'ref_seq') || requireField(event, 'verdict');
      if (!check) {
        if (!isPositiveInt(event.ref_seq)) check = err('INVALID_FIELD');
        else if (typeof event.verdict !== 'string' || !VALID_VERDICTS.has(event.verdict)) {
          check = err('INVALID_FIELD');
        }
      }
      break;

    case 'BENEFICIARY_ADD':
      check = validateCustomerBlock(event.customer) || validateBeneficiaryBlock(event.beneficiary);
      break;

    case 'BILL_PAY':
      check = validateMoneyCore(event) || validateNonEmptyStringField(event, 'biller_category');
      break;

    case 'CARD_TXN':
      check =
        validateMoneyCore(event) ||
        validateNonEmptyStringField(event, 'card_id') ||
        validateMerchantBlock(event.merchant) ||
        requireField(event, 'entry_mode');
      if (!check && (typeof event.entry_mode !== 'string' || !VALID_ENTRY_MODES.has(event.entry_mode))) {
        check = err('INVALID_FIELD');
      }
      break;

    case 'DEVICE_CHANGE':
      check =
        validateCustomerBlock(event.customer) ||
        validateNonEmptyStringField(event, 'old_device_id') ||
        validateNonEmptyStringField(event, 'new_device_id');
      break;

    case 'LOGIN':
      check =
        validateCustomerBlock(event.customer) ||
        validateNonEmptyStringField(event, 'device_id') ||
        validateNonEmptyStringField(event, 'geo') ||
        requireField(event, 'success');
      if (!check && typeof event.success !== 'boolean') {
        check = err('INVALID_FIELD');
      }
      break;

    case 'MFS_CASHOUT':
      check =
        validateMoneyCore(event) ||
        validateNonEmptyStringField(event, 'agent_id') ||
        validateNonEmptyStringField(event, 'geo') ||
        validateOptionalMemo(event);
      break;

    case 'PASSWORD_RESET':
      check =
        validateCustomerBlock(event.customer) ||
        validateNonEmptyStringField(event, 'device_id') ||
        validateNonEmptyStringField(event, 'method');
      break;

    case 'REMITTANCE_IN':
      check = validateMoneyCore(event) || validateNonEmptyStringField(event, 'source_country');
      break;

    case 'SALARY_CREDIT':
      check = validateMoneyCore(event) || validateNonEmptyStringField(event, 'source');
      break;

    case 'SIM_SWAP':
      check = validateCustomerBlock(event.customer);
      break;

    case 'TRANSFER':
      check =
        validateMoneyCore(event) ||
        requireField(event, 'rail') ||
        validateNonEmptyStringField(event, 'device_id') ||
        validateNonEmptyStringField(event, 'geo') ||
        validateCounterpartyBlock(event.counterparty) ||
        validateOptionalMemo(event);
      if (!check && (typeof event.rail !== 'string' || !VALID_RAILS.has(event.rail))) {
        check = err('INVALID_FIELD');
      }
      break;

    default:
      return err('UNKNOWN_TYPE');
  }

  if (check) return check;

  // 3. Session existence check
  if (event.type !== 'SESSION_START') {
    const session = sessionManager.getSession(event.session_id);
    if (!session) {
      return err('UNKNOWN_SESSION');
    }

    // 4. Account membership check
    if (MONEY_TYPES.has(event.type)) {
      if (!session.accounts.has(event.account_id)) {
        return err('UNKNOWN_ACCOUNT');
      }
      if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
        if (!session.accounts.has(event.counterparty.account_id)) {
          return err('UNKNOWN_ACCOUNT');
        }
      }
    }
  }

  return { ok: true };
}

module.exports = {
  EVENT_TYPES,
  MONEY_IN_TYPES,
  MONEY_OUT_TYPES,
  MONEY_TYPES,
  VALID_RAILS,
  VALID_ENTRY_MODES,
  VALID_VERDICTS,
  VALID_DECISIONS,
  VALID_SEGMENTS,
  VALID_AGE_BANDS,
  validateEvent,
};
