'use strict';

// Timing for the steps of one agent turn.
//
// Every thinking_process entry carries started_ms (ms since the turn started)
// and duration_ms, so steps that run at the same time show as overlapping.

const { performance } = require('perf_hooks');

function createTurnClock() {
  const t0 = performance.now();
  const elapsed = () => Math.round(performance.now() - t0);
  return {
    elapsed,
    /** Timing fields for a step that started at `startedMs` and ends now. */
    since: startedMs => ({ started_ms: startedMs, duration_ms: elapsed() - startedMs }),
  };
}

/**
 * A thinking log whose push() stamps entries without timing as instant steps,
 * taken now. Entries are stamped in place, so a caller can keep a reference and
 * set duration_ms when the step ends.
 */
function createStepLog(clock) {
  const log = [];
  Object.defineProperty(log, 'push', {
    value: (...entries) => {
      const now = clock.elapsed();
      for (const entry of entries) {
        if (entry.started_ms === undefined) {
          entry.started_ms = now;
        }
        if (entry.duration_ms === undefined) {
          entry.duration_ms = 0;
        }
      }
      return Array.prototype.push.apply(log, entries);
    },
  });
  return log;
}

module.exports = { createTurnClock, createStepLog };
