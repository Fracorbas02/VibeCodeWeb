// src/core/sse.js — hub SSE par session : hello/entry/status/error + heartbeat ": ping" toutes les 25 s
export function createSseHub(logger) {
  const clients = new Map(); // sessionId -> Set<res>

  function send(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // client parti : le 'close' fera le ménage
    }
  }

  function add(sessionId, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    send(res, 'hello', { sessionId });
    let set = clients.get(sessionId);
    if (!set) {
      set = new Set();
      clients.set(sessionId, set);
    }
    set.add(res);
    res.on('close', () => {
      set.delete(res);
      if (set.size === 0) clients.delete(sessionId);
    });
  }

  function broadcast(sessionId, event, data) {
    const set = clients.get(sessionId);
    if (!set) return;
    for (const res of set) send(res, event, data);
  }

  // heartbeat §4.1
  const timer = setInterval(() => {
    for (const set of clients.values()) {
      for (const res of set) {
        try {
          res.write(': ping\n\n');
        } catch {}
      }
    }
  }, 25_000);
  if (typeof timer.unref === 'function') timer.unref();

  function closeAll() {
    clearInterval(timer);
    for (const set of clients.values()) {
      for (const res of set) {
        try {
          res.end();
        } catch {}
      }
    }
    clients.clear();
  }

  return { add, broadcast, closeAll };
}
