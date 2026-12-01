//! In-process fan-out of finished requests for live log viewers (dashboard SSE, TUI).

use serde_json::Value;
use std::sync::Arc;
use tokio::sync::broadcast;

#[derive(Clone)]
pub struct LogBus {
    tx: broadcast::Sender<Arc<Value>>,
}

impl Default for LogBus {
    fn default() -> Self {
        let (tx, _) = broadcast::channel(1024);
        LogBus { tx }
    }
}

impl LogBus {
    pub fn publish(&self, entry: Value) {
        let _ = self.tx.send(Arc::new(entry)); // no subscribers is fine
    }
    pub fn subscribe(&self) -> broadcast::Receiver<Arc<Value>> {
        self.tx.subscribe()
    }
}
