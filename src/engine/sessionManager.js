'use strict';

const { validateEvent } = require('../validation/eventValidator');
const { OrderingBuffer } = require('./orderingBuffer');
const { compileRuleset, CompilationError } = require('./ruleCompiler');
const { executeEvent } = require('./bankPipeline');

/**
 * Per-Session State & Async Mutex Manager (Problem Statement §2, §3, §6)
 */

class AsyncMutex {
  constructor() {
    this._queue = Promise.resolve();
  }

  runExclusive(fn) {
    const next = this._queue.then(() => fn());
    this._queue = next.catch(() => {});
    return next;
  }
}

class SessionManager {
  constructor() {
    this.sessions = new Map();
    this.sessionLocks = new Map();
  }

  getSession(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  _getLock(sessionId) {
    let lock = this.sessionLocks.get(sessionId);
    if (!lock) {
      lock = new AsyncMutex();
      this.sessionLocks.set(sessionId, lock);
    }
    return lock;
  }

  _createSession(startEvent, compiledRuleset, compilationFailed) {
    const { config } = startEvent;
    const accounts = new Map();
    for (const acc of config.accounts) {
      accounts.set(acc.account_id, {
        account_id: acc.account_id,
        customer_id: acc.customer_id,
        balance: acc.balance,
        frozen: false,
      });
    }

    const fallbackDefault =
      config.rules && config.rules.default && typeof config.rules.default === 'object'
        ? {
            decision: config.rules.default.decision || 'APPROVE',
            reason: config.rules.default.reason || 'NONE',
          }
        : { decision: 'APPROVE', reason: 'NONE' };

    const liveRuleset = compilationFailed
      ? {
          version: config.rules.version,
          defaultOutcome: fallbackDefault,
          rules: [],
          requiredFacts: [],
        }
      : compiledRuleset;

    const responses = new Map();
    const compiledMetaBySeq = new Map();
    compiledMetaBySeq.set(startEvent.seq, { compiledRuleset, compilationFailed });

    const session = {
      session_id: startEvent.session_id,
      config: {
        night_start: config.night_start,
        night_end: config.night_end,
        hold_capacity_per_hour: config.hold_capacity_per_hour,
        gap_timeout_ms: config.gap_timeout_ms || 1500,
      },
      accounts,
      liveRuleset,
      responses,
      compiledMetaBySeq,
      processedEvents: new Map(),
      history: [],
      openHolds: new Map(),
      holdCountByHour: new Map(),
      confirmedFraudPayees: new Set(),
      ended: false,
      orderingBuffer: null,
    };

    session.orderingBuffer = new OrderingBuffer({
      gapTimeoutMs: session.config.gap_timeout_ms,
      responsesMap: responses,
      onExecute: (ev) => {
        const meta = session.compiledMetaBySeq.get(ev.seq) || {};
        return executeEvent(ev, session, meta);
      },
    });

    this.sessions.set(startEvent.session_id, session);
    return session;
  }

  /**
   * Main entry point for POST /decide.
   */
  async handleEvent(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return { status: 400, body: { error: 'MALFORMED_JSON' } };
    }

    const sessionId =
      typeof event.session_id === 'string' && event.session_id.length > 0
        ? event.session_id
        : null;

    if (!sessionId) {
      const validation = validateEvent(event, this);
      return { status: validation.status, body: { error: validation.error } };
    }

    // Validate before doing any async rule compilation (invalid 400 events do nothing)
    const preValidation = validateEvent(event, this);
    if (!preValidation.ok) {
      return { status: preValidation.status, body: { error: preValidation.error } };
    }

    // Pre-compile ruleset asynchronously outside the mutex so we never block the lock
    let compiledRuleset = null;
    let compilationFailed = false;
    if (event.type === 'SESSION_START' || event.type === 'RULES_UPDATE') {
      const rawRuleset = event.type === 'SESSION_START' ? event.config.rules : event.rules;
      try {
        compiledRuleset = await compileRuleset(rawRuleset);
      } catch (err) {
        if (err instanceof CompilationError) {
          compilationFailed = true;
        } else {
          throw err;
        }
      }
    }

    const lock = this._getLock(sessionId);

    const { promise } = await lock.runExclusive(() => {
      // Re-validate inside lock in case session state changed concurrently
      const validation = validateEvent(event, this);
      if (!validation.ok) {
        return {
          promise: Promise.resolve({
            status: validation.status,
            body: { error: validation.error },
          }),
        };
      }

      let session = this.sessions.get(sessionId);
      if (event.type === 'SESSION_START' && !session) {
        session = this._createSession(event, compiledRuleset, compilationFailed);
      } else if (event.type === 'RULES_UPDATE' && session) {
        if (!session.compiledMetaBySeq.has(event.seq)) {
          session.compiledMetaBySeq.set(event.seq, { compiledRuleset, compilationFailed });
        }
      }

      return { promise: session.orderingBuffer.submit(event) };
    });

    return promise;
  }

  clearAll() {
    for (const session of this.sessions.values()) {
      if (session.orderingBuffer) {
        session.orderingBuffer.destroy();
      }
    }
    this.sessions.clear();
    this.sessionLocks.clear();
  }
}

module.exports = {
  SessionManager,
  AsyncMutex,
};
