'use strict';

/**
 * Per-Session Sequence Ordering Buffer (Sections 6, 6.2, 8.4)
 *
 * Guarantees:
 * - Events execute strictly in ascending `seq` order (1..N) per session.
 * - Duplicate deliveries (same `seq`, same canonical payload) return the exact stored
 *   response from the first execution, even if rules changed since.
 * - Conflicting duplicates (same `seq`, different payload) return 409 PAYLOAD_MISMATCH.
 * - Late events whose `seq` was already skipped after `gap_timeout_ms` return 409 STALE_SEQ.
 * - Out-of-order events (`seq > nextExpectedSeq`) wait up to `gap_timeout_ms` (1500ms)
 *   for missing predecessor(s), then advance cleanly so requests never hang past 8s.
 */

/**
 * Deterministic canonical JSON stringifier (sorts object keys recursively)
 * so duplicate payload comparison is independent of key ordering.
 */
function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`);
  return `{${entries.join(',')}}`;
}

class OrderingBuffer {
  /**
   * @param {object} options
   * @param {number} options.gapTimeoutMs
   * @param {(event: object) => { status: number, body: object }} options.onExecute
   * @param {Map<number, { status: number, body: object }>} options.responsesMap
   */
  constructor({ gapTimeoutMs = 1500, onExecute, responsesMap }) {
    this.gapTimeoutMs = gapTimeoutMs;
    this.onExecute = onExecute;
    this.responses = responsesMap;

    this.nextExpectedSeq = 1;
    this.payloadHashes = new Map(); // seq -> canonical JSON string
    this.skippedSeqs = new Set();   // seqs given up after gap_timeout_ms
    this.pending = new Map();       // seq -> { event, canonical, waiters: Array<{ resolve, reject }> }
    this.gapTimer = null;
  }

  /**
   * Submits a validated event into the ordering buffer.
   * Returns a Promise resolving to `{ status, body }`.
   *
   * @param {object} event
   * @returns {Promise<{ status: number, body: object }>}
   */
  submit(event) {
    const { seq } = event;
    const canonical = canonicalStringify(event);

    // 1. Check already-processed events (idempotency & payload mismatch)
    if (this.responses.has(seq)) {
      if (this.payloadHashes.get(seq) !== canonical) {
        return Promise.resolve({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
      }
      return Promise.resolve(this.responses.get(seq));
    }

    // 2. Check if already skipped / stale
    if (seq < this.nextExpectedSeq || this.skippedSeqs.has(seq)) {
      return Promise.resolve({ status: 409, body: { error: 'STALE_SEQ' } });
    }

    // 3. Check if already buffered while waiting for an earlier gap
    if (this.pending.has(seq)) {
      const entry = this.pending.get(seq);
      if (entry.canonical !== canonical) {
        return Promise.resolve({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
      }
      return new Promise((resolve, reject) => {
        entry.waiters.push({ resolve, reject });
      });
    }

    // 4. Buffer the event and create its response promise
    return new Promise((resolve, reject) => {
      this.pending.set(seq, {
        event,
        canonical,
        waiters: [{ resolve, reject }],
      });

      this._drain();
      this._refreshGapTimer();
    });
  }

  /**
   * Processes all consecutive events starting at `this.nextExpectedSeq`.
   */
  _drain() {
    while (this.pending.has(this.nextExpectedSeq)) {
      const currentSeq = this.nextExpectedSeq;
      const entry = this.pending.get(currentSeq);
      this.pending.delete(currentSeq);

      let result;
      try {
        result = this.onExecute(entry.event);
      } catch (err) {
        for (const waiter of entry.waiters) {
          waiter.reject(err);
        }
        this.nextExpectedSeq += 1;
        continue;
      }

      // Store canonical payload & exact response for future duplicates
      this.payloadHashes.set(currentSeq, entry.canonical);
      this.responses.set(currentSeq, result);
      this.nextExpectedSeq += 1;

      for (const waiter of entry.waiters) {
        waiter.resolve(result);
      }
    }
  }

  /**
   * Manages the gap timeout timer whenever higher seqs are waiting on a missing seq.
   */
  _refreshGapTimer() {
    if (this.pending.size === 0) {
      this._clearGapTimer();
      return;
    }

    // If a timer is already running for the current missing seq, keep it
    if (this.gapTimer !== null) {
      return;
    }

    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      this._onGapTimeout();
    }, this.gapTimeoutMs);
  }

  /**
   * Called when `nextExpectedSeq` fails to arrive within `gapTimeoutMs`.
   * Gives up on missing seqs up to the lowest buffered seq, drains ready events,
   * and arms a new timer if another gap remains.
   */
  _onGapTimeout() {
    if (this.pending.size === 0) return;

    let minBufferedSeq = Infinity;
    for (const seq of this.pending.keys()) {
      if (seq < minBufferedSeq) minBufferedSeq = seq;
    }

    if (!Number.isFinite(minBufferedSeq)) return;

    for (let missing = this.nextExpectedSeq; missing < minBufferedSeq; missing += 1) {
      this.skippedSeqs.add(missing);
    }
    this.nextExpectedSeq = minBufferedSeq;

    this._drain();
    this._refreshGapTimer();
  }

  _clearGapTimer() {
    if (this.gapTimer !== null) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }
  }

  destroy() {
    this._clearGapTimer();
  }
}

module.exports = {
  OrderingBuffer,
  canonicalStringify,
};
