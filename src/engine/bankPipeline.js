'use strict';

const { MONEY_IN_TYPES, MONEY_OUT_TYPES } = require('../validation/eventValidator');
const { getDhakaHourBucket } = require('../utils/time');
const { evaluateRuleset } = require('./ruleEvaluator');

/**
 * Bank Mechanics & 7-Step Decision Pipeline (Problem Statement §10)
 */

function buildAckResponse() {
  return {
    decision: 'ACK',
    reason_codes: ['NONE'],
    matched_rules: [],
    actions: [],
  };
}

/**
 * Handles Problem Statement §10.4 ANALYST_VERDICT side effects on open holds
 * and confirmed fraudster payees.
 */
function processAnalystVerdict(event, session) {
  const { ref_seq, verdict } = event;
  const targetEvent = session.processedEvents.get(ref_seq);
  const targetResp = session.responses.get(ref_seq);

  // §10.4: A FRAUD verdict on a TRANSFER marks its payee as a confirmed fraudster,
  // regardless of the earlier decision on that transfer.
  if (
    verdict === 'FRAUD' &&
    targetEvent &&
    targetEvent.type === 'TRANSFER' &&
    targetEvent.counterparty &&
    targetEvent.counterparty.account_id
  ) {
    session.confirmedFraudPayees.add(targetEvent.counterparty.account_id);
  }

  const hold = session.openHolds.get(ref_seq);
  if (!hold || hold.status !== 'OPEN') return;
  if (!targetResp || targetResp.body.decision !== 'HOLD') return;

  const senderAccount = session.accounts.get(hold.account_id);
  if (verdict === 'FRAUD') {
    senderAccount.balance += hold.amount;
    hold.status = 'RELEASED';
  } else if (verdict === 'LEGIT') {
    hold.status = 'CAPTURED';
    if (hold.is_internal_transfer && hold.receiver_account_id) {
      const receiverAccount = session.accounts.get(hold.receiver_account_id);
      if (receiverAccount) {
        receiverAccount.balance += hold.amount;
      }
    }
  }
}

function buildExplanation({ decision, reason_codes, matched_rules, facts, stepNote }) {
  if (stepNote) return stepNote;
  const factsStr = facts
    ? Object.entries(facts)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')
    : '';
  if (matched_rules.length === 0) {
    return `${decision} by default (${reason_codes.join(', ')})${factsStr ? `; facts: ${factsStr}` : ''}.`;
  }
  return `${decision} by ${matched_rules.join(', ')} (${reason_codes.join(', ')})${factsStr ? `; facts: ${factsStr}` : ''}.`;
}

/**
 * Executes a single ordered, validated event against the session state.
 *
 * @param {object} event
 * @param {object} session
 * @param {{ compiledRuleset?: object|null, compilationFailed?: boolean }} [meta]
 * @returns {{ status: number, body: object }}
 */
function executeEvent(event, session, meta = {}) {
  if (event.type === 'SESSION_START') {
    session.processedEvents.set(event.seq, event);
    if (meta.compilationFailed) {
      return { status: 422, body: { error: 'COMPILATION_FAILED' } };
    }
    return { status: 200, body: buildAckResponse() };
  }

  if (event.type === 'SESSION_END') {
    session.ended = true;
    session.processedEvents.set(event.seq, event);
    return { status: 200, body: buildAckResponse() };
  }

  if (event.type === 'RULES_UPDATE') {
    session.processedEvents.set(event.seq, event);
    if (meta.compilationFailed || !meta.compiledRuleset) {
      // Rule Language §1.8: Previous ruleset stays in force; 422 consumes seq turn.
      return { status: 422, body: { error: 'COMPILATION_FAILED' } };
    }
    session.liveRuleset = meta.compiledRuleset;
    return { status: 200, body: buildAckResponse() };
  }

  if (event.type === 'ANALYST_VERDICT') {
    processAnalystVerdict(event, session);
    session.processedEvents.set(event.seq, event);
    session.history.push(event);
    return { status: 200, body: buildAckResponse() };
  }

  // Non-money customer activity events
  if (!MONEY_IN_TYPES.has(event.type) && !MONEY_OUT_TYPES.has(event.type)) {
    session.processedEvents.set(event.seq, event);
    session.history.push(event);
    return { status: 200, body: buildAckResponse() };
  }

  // === MONEY EVENTS: Problem Statement §10.2 7-Step Decision Pipeline ===
  const account = session.accounts.get(event.account_id);

  // Step 1: Money coming in (SALARY_CREDIT, REMITTANCE_IN)
  if (MONEY_IN_TYPES.has(event.type)) {
    account.balance += event.amount;
    const body = {
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
      balance_after: account.balance,
      explanation: `Credited incoming ${event.type} of ${event.amount} BDT to ${event.account_id}.`,
    };
    session.processedEvents.set(event.seq, event);
    session.history.push(event);
    return { status: 200, body };
  }

  // Step 2: Frozen account
  if (account.frozen) {
    const body = {
      decision: 'DECLINE',
      reason_codes: ['ACCOUNT_FROZEN'],
      matched_rules: [],
      actions: [],
      balance_after: account.balance,
      explanation: `Declined ${event.type} of ${event.amount} BDT because account ${event.account_id} is frozen.`,
    };
    session.processedEvents.set(event.seq, event);
    session.history.push(event);
    return { status: 200, body };
  }

  // Step 3: Funds check
  if (account.balance < event.amount) {
    const body = {
      decision: 'DECLINE',
      reason_codes: ['INSUFFICIENT_FUNDS'],
      matched_rules: [],
      actions: [],
      balance_after: account.balance,
      explanation: `Declined ${event.type} of ${event.amount} BDT due to insufficient available balance (${account.balance} BDT).`,
    };
    session.processedEvents.set(event.seq, event);
    session.history.push(event);
    return { status: 200, body };
  }

  // Step 4: Rule engine
  const evalResult = evaluateRuleset(event, session);
  let decision = evalResult.decision;
  let reason_codes = evalResult.reason_codes;
  const matched_rules = evalResult.matched_rules;
  const matchedRuleObjects = evalResult.matchedRuleObjects;
  const facts = evalResult.facts;
  let stepNote = null;

  // Step 5: Hold capacity (§10.3 Dhaka clock hour bucket)
  const hourBucket = getDhakaHourBucket(event.ts);
  if (decision === 'HOLD') {
    const usedHolds = session.holdCountByHour.get(hourBucket) || 0;
    if (usedHolds >= session.config.hold_capacity_per_hour) {
      decision = 'APPROVE';
      reason_codes = ['HOLD_CAPACITY_EXCEEDED'];
      stepNote = `HOLD downgraded to APPROVE (HOLD_CAPACITY_EXCEEDED) for Dhaka hour ${hourBucket}.`;
    }
  }

  // Step 6: Freeze (§10.2 step 6 & §10.5)
  let actions = [];
  if (decision === 'DECLINE') {
    const shouldFreeze = matchedRuleObjects.some(
      (rule) => rule.then && rule.then.decision === 'DECLINE' && rule.then.freeze === true
    );
    if (shouldFreeze) {
      actions = [{ type: 'FREEZE', account_id: event.account_id }];
      account.frozen = true;
    }
  }

  // Step 7: Apply money effect, set balance_after, and record history
  if (decision === 'APPROVE') {
    account.balance -= event.amount;
    if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
      const receiver = session.accounts.get(event.counterparty.account_id);
      if (receiver) {
        receiver.balance += event.amount;
      }
    }
  } else if (decision === 'HOLD') {
    account.balance -= event.amount;
    const prevCount = session.holdCountByHour.get(hourBucket) || 0;
    session.holdCountByHour.set(hourBucket, prevCount + 1);

    session.openHolds.set(event.seq, {
      seq: event.seq,
      account_id: event.account_id,
      amount: event.amount,
      status: 'OPEN',
      is_internal_transfer: event.type === 'TRANSFER' && event.rail === 'INTERNAL',
      receiver_account_id:
        event.type === 'TRANSFER' && event.rail === 'INTERNAL'
          ? event.counterparty.account_id
          : null,
    });
  }

  const body = {
    decision,
    reason_codes,
    matched_rules,
    actions,
    balance_after: account.balance,
    facts,
    explanation: buildExplanation({ decision, reason_codes, matched_rules, facts, stepNote }),
  };

  session.processedEvents.set(event.seq, event);
  session.history.push(event);

  return { status: 200, body };
}

module.exports = {
  executeEvent,
  processAnalystVerdict,
  buildAckResponse,
};
