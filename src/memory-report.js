// What the engine is holding, for finding out where a long-running process's memory goes. Counts and sizes only:
// no session names, paths or output.
const v8 = require('v8');

const mb = (bytes) => Math.round(bytes / 1048576 * 10) / 10;

function sessionReport(session, persistence) {
  const tail = persistence.history.get(String(session.id));
  return {
    id: session.id,
    closed: Boolean(session.closed),
    screenHistoryRows: session.screen?.history?.length || 0,
    outputBufferChars: session.outputBuffer?.length || 0,
    screenBufferChars: session.screenBuffer?.length || 0,
    userPrompts: session.userPrompts?.length || 0,
    historyTail: tail ? { bytes: tail.length, chunks: tail.chunks.length, marks: tail.marks.length } : null,
  };
}

function memoryReport(server, now = Date.now()) {
  const usage = process.memoryUsage();
  const heap = v8.getHeapStatistics();
  const sessions = [...server.sessions.values()].map((session) => sessionReport(session, server.persistence));
  const sockets = [...server.clients].map((client) => ({
    open: client.readyState === 1,
    bufferedKB: Math.round((client.bufferedAmount || 0) / 1024),
    heldOutputMessages: [...(client.heldOutput?.values() || [])].reduce((sum, held) => sum + held.length, 0),
  }));
  const tails = [...server.persistence.history.values()];
  const sum = (list, key) => list.reduce((total, item) => total + (item[key] || 0), 0);
  return {
    at: new Date(now).toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    node: process.version,
    processMB: {
      rss: mb(usage.rss), heapTotal: mb(usage.heapTotal), heapUsed: mb(usage.heapUsed),
      external: mb(usage.external), arrayBuffers: mb(usage.arrayBuffers),
      // What is not JS heap or tracked buffers: malloc arenas and fragmentation show up here.
      untracked: mb(usage.rss - usage.heapTotal - usage.external),
      heapLimit: mb(heap.heap_size_limit), maxRss: mb(process.resourceUsage().maxRSS * 1024),
    },
    counts: {
      liveSessions: sessions.filter((s) => !s.closed).length,
      sessionObjects: sessions.length,
      historyTailsInMemory: tails.length,
      historyTailBytes: mb(tails.reduce((total, tail) => total + tail.length, 0)),
      screenHistoryRows: sum(sessions, 'screenHistoryRows'),
      browserSockets: sockets.length,
      maxSocketBufferedKB: Math.max(0, ...sockets.map((s) => s.bufferedKB)),
      heldOutputMessages: sum(sockets, 'heldOutputMessages'),
      activeHandles: process.getActiveResourcesInfo().length,
    },
    sessions,
  };
}

module.exports = { memoryReport };
