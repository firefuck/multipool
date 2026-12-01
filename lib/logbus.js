// In-process fan-out of finished requests for live log viewers (dashboard SSE, TUI).
import { EventEmitter } from 'node:events';

export const logBus = new EventEmitter();
logBus.setMaxListeners(200); // one listener per open log stream

const RING = 500; // recent entries kept in memory for instant replay
export const recent = [];

export function publishLog(entry) {
  recent.push(entry);
  if (recent.length > RING) recent.shift();
  logBus.emit('log', entry);
}
