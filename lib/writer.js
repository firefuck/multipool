// Off-request-path database writes. Request logs, usage counters and affinity pins are queued
// and written in one transaction per event-loop turn, so a request never waits on SQLite.
// Admin reads call flush() first (it is synchronous), so dashboards stay exact.
import { db, stmt } from './db.js';
import { publishLog } from './logbus.js';

const queue = [];
let scheduled = false;

const writeBatch = db.transaction((ops) => {
  const events = [];
  for (const op of ops) {
    if (op.type === 'log') {
      const r = op.row;
      const res = stmt.insertLog.run(
        r.ts, r.poolId, r.gwKeyId, r.keyId, r.model, r.status, r.upstreamStatus,
        r.input, r.output, r.cached, r.cacheWrite, r.durationMs, r.error,
      );
      if (r.keyId != null) stmt.bumpUpstreamUsage.run(r.input, r.output, r.cached, r.ts, r.keyId);
      if (r.gwKeyId != null) stmt.bumpGatewayUsage.run(r.gwKeyId);
      op.event.id = Number(res.lastInsertRowid);
      events.push(op.event);
    } else if (op.type === 'pin') {
      stmt.upsertSession.run(op.hash, op.keyId, op.ts, op.ts);
    }
  }
  return events;
});

/** Write everything queued so far (synchronous). */
export function flush() {
  scheduled = false;
  if (!queue.length) return;
  const ops = queue.splice(0, queue.length);
  let events = [];
  try {
    events = writeBatch(ops);
  } catch {
    /* never let accounting break the gateway */
  }
  for (const e of events) publishLog(e);
}

function enqueue(op) {
  queue.push(op);
  if (queue.length >= 1000) return flush();
  if (!scheduled) {
    scheduled = true;
    setImmediate(flush);
  }
}

export const queueLog = (row, event) => enqueue({ type: 'log', row, event });
export const queuePin = (hash, keyId, ts) => enqueue({ type: 'pin', hash, keyId, ts });
