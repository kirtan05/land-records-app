// Shared network availability & error classification helpers (zero external deps).
// Used by runners & orchestrators to distinguish local Wi-Fi / Ethernet / ISP / electricity
// outages from server-side WAF drops so outages pause cleanly and resume on reconnect without
// burning village attempts or triggering WAF cooldowns.
import { createConnection } from 'node:net';

const OFFLINE_RE = /ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|Timeout \d+ms exceeded|fetch timeout after/i;
const DROP_RE = /Failed to fetch|Load failed|NetworkError|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_CONNECTION_CLOSED|ERR_CONNECTION_ABORTED|ERR_SSL_PROTOCOL_ERROR|ERR_FAILED/i;
const HARD_DROP_RE = /ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_CONNECTION_CLOSED|ERR_CONNECTION_ABORTED|ERR_SSL_PROTOCOL_ERROR/i;

export function classifyNetError(msg) {
  const s = String(msg || '');
  if (OFFLINE_RE.test(s)) return 'offline';
  if (DROP_RE.test(s)) return 'drop';
  return 'other';
}

export function isHardDrop(msg) {
  return HARD_DROP_RE.test(String(msg || ''));
}

export function hasInternet({ timeoutMs = 2500, targets = [['1.1.1.1', 443], ['8.8.8.8', 53]] } = {}) {
  if (!targets.length) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false, pending = targets.length;
    const sockets = [];
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const s of sockets) s.destroy();
      resolve(ok);
    };
    const onFail = () => { if (--pending <= 0) finish(false); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    for (const [host, port] of targets) {
      const sock = createConnection({ host, port });
      sockets.push(sock);
      sock.once('connect', () => finish(true));
      sock.once('error', onFail);
      sock.once('timeout', onFail);
    }
  });
}
