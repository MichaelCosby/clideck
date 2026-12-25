const { isIP } = require('net');

function isAllowedWebSocketOrigin(origin, host, bindHost) {
  if (!origin) return true;
  if (typeof origin !== 'string' || typeof host !== 'string' || !host.trim()) return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.host.toLowerCase() === host.trim().toLowerCase()
      && (!isLoopbackHost(bindHost) || isLoopbackHost(parsed.hostname));
  } catch {
    return false;
  }
}

// A website can point its own hostname at this machine (DNS rebinding); its pages then count as same-origin
// and the Origin check passes. The browser still sends that hostname as Host, so only expected names are
// served. IP literals can't be rebound, and browsers always send Host, so its absence means a local tool.
function isAllowedHost(host, bindHost, allowedHosts = []) {
  if (!host) return true;
  let name;
  try { name = new URL(`http://${host}`).hostname.toLowerCase(); } catch { return false; }
  return isIP(name.replace(/^\[|\]$/g, '')) !== 0
    || name === 'localhost' || name.endsWith('.localhost')
    || name === String(bindHost || '').trim().toLowerCase()
    || allowedHosts.includes(name);
}

// A plain lowercase hostname: no scheme, port or path.
function isHostname(value) {
  return typeof value === 'string' && value.length <= 253 && /^[a-z0-9_.-]+$/.test(value);
}

function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value === '::1') return true;
  return isIP(value) === 4 && value.startsWith('127.');
}

function isWildcardHost(host) {
  const value = String(host || '').trim().replace(/^\[|\]$/g, '');
  return value === '0.0.0.0' || value === '::';
}

function isLoopbackAddress(address) {
  const value = String(address || '').trim().toLowerCase();
  return value === '::1' || value === '127.0.0.1'
    || value.startsWith('127.') || value.startsWith('::ffff:127.');
}

module.exports = { isAllowedHost, isAllowedWebSocketOrigin, isHostname, isLoopbackAddress, isLoopbackHost, isWildcardHost };
