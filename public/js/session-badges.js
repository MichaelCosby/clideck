// Per-session badges that plugins set (e.g. "✓ Auto-approve"): a short label, a one- or two-character glyph and
// a tooltip, all plain text. The host renders them in the terminal header and on the session's sidebar row
// (beside the name, or at the start of the preview line); plugins never supply markup.
const badges = new Map();      // sessionId -> Map(pluginId -> badge)   (set by plugin client parts)
const serverBadges = new Map();   // sessionId -> [badge]                (set by plugin server parts, via the engine)
const listeners = new Set();

const MAX_LABEL = 32, MAX_TITLE = 200;
const text = (value, max) => String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

function emit(sessionId) { for (const fn of listeners) { try { fn(sessionId); } catch {} } }

// The plain-text badge the host keeps, or null. placement "preview" puts it at the start of the sidebar's
// preview line (optionally with its label) instead of beside the name.
function normalize(pluginId, badge) {
  const label = badge && typeof badge === "object" ? text(badge.label, MAX_LABEL) : "";
  if (!label) return null;
  const glyph = text(badge.icon, 8);
  const preview = badge.placement === "preview";
  return { pluginId, label, icon: [...glyph].length <= 2 ? glyph : "", title: text(badge.title, MAX_TITLE),
    placement: preview ? "preview" : "name", showLabel: preview && badge.showLabel === true };
}
const same = (a, b) => ["label", "icon", "title", "placement", "showLabel"].every((k) => a[k] === b[k]);

// A badge object sets or replaces this plugin's badge on the session; null (or an empty label) clears it.
export function setSessionBadge(pluginId, sessionId, badge) {
  sessionId = String(sessionId || "");
  if (!pluginId || !sessionId || sessionId.length > 200) return;
  const next = normalize(pluginId, badge);
  const forSession = badges.get(sessionId);
  if (!next) {
    if (!forSession || !forSession.delete(pluginId)) return;
    if (!forSession.size) badges.delete(sessionId);
  } else {
    const map = forSession || new Map();
    const prev = map.get(pluginId);
    if (prev && same(prev, next)) return;
    map.set(pluginId, next);
    badges.set(sessionId, map);
  }
  emit(sessionId);
}

// Called when a plugin's client stops, so a disabled or failed plugin leaves nothing behind.
export function clearPluginBadges(pluginId) {
  for (const [sessionId, map] of [...badges]) {
    if (!map.delete(pluginId)) continue;
    if (!map.size) badges.delete(sessionId);
    emit(sessionId);
  }
}

// The engine's full list for one session (session.badges); an empty list clears it.
export function setServerBadges(sessionId, list) {
  sessionId = String(sessionId || "");
  if (!sessionId || sessionId.length > 200) return;
  const next = (Array.isArray(list) ? list : []).flatMap((badge) => {
    const pluginId = text(badge && badge.pluginId, 63);
    const clean = pluginId ? normalize(pluginId, badge) : null;
    return clean ? [clean] : [];
  });
  if (!next.length && !serverBadges.has(sessionId)) return;
  if (next.length) serverBadges.set(sessionId, next); else serverBadges.delete(sessionId);
  emit(sessionId);
}
export function clearServerBadges() {
  const ids = [...serverBadges.keys()]; serverBadges.clear();
  for (const id of ids) emit(id);
}

export function sessionBadges(sessionId) {
  sessionId = String(sessionId || "");
  const merged = new Map();
  for (const badge of serverBadges.get(sessionId) || []) merged.set(badge.pluginId, badge);
  for (const [pluginId, badge] of badges.get(sessionId) || []) merged.set(pluginId, badge);
  return [...merged.values()].sort((a, b) => a.pluginId.localeCompare(b.pluginId));
}

export function onSessionBadges(fn) { listeners.add(fn); return () => listeners.delete(fn); }
