// The per-session actions shown through the shared popover — used by the row ▾ button and the
// terminal context-menu. Order mirrors v1 [terminals.js:416-470]: Copy / Paste (terminal clipboard),
// then the session actions, then Delete. Rename, selection and liveness are supplied by the opener
// via opts, so this module stays decoupled from the terminal (no import cycle).
import { actionIcon } from "./action-icon.js";
import { openMenu } from "./menu.js";
import { store } from "../store.js";
import { closeSession, stopSession, setMute, send, setSessionProject, requestProcessInfo, updateConfig } from "../ws.js";
import { copyText, askAddress } from "../util.js";
import { openThemePicker } from "./theme-picker.js";
import { restartWithTheme } from "../terminal-themes.js";
import { pastePayload } from "./paste.js";
import { pasteKeys } from "./hotkeys.js";
import { toast } from "./toast.js";
import { pickAndUpload } from "./drop.js";

const mb = (kb) => (kb / 1024).toFixed(1) + " MB";
store.on("session:procInfo", (ev) => {
  const name = store.sessions.get(ev.sessionId)?.name || "Session";
  if (ev.error) toast.error({ id: "procinfo", title: name, body: ev.error, duration: 4000 });
  else toast.info({ id: "procinfo", title: name, body: `pid ${ev.pid} · RSS ${mb(ev.rssKb)} · VSZ ${mb(ev.vszKb)}`, duration: 6000 });
});
import { userInputFrame } from "./user-activity.js";

// THE TERMINAL'S MENU IS NOT THE SESSION'S MENU. On a row you right-click a SESSION, so the menu offers
// session things — rename, theme, restart, delete. In the terminal you right-click TEXT, with a selection
// under the cursor, so the menu offers text things: copy it, paste over it, hear it. Carrying the whole
// session menu here made the common case (copy) sit inside a list mostly about something else, and every
// session action is still one right-click away on the row.
//
// "Read selection aloud" is NOT hardcoded: it is the Supertonic plugin's `read-selection` action arriving
// through opts.pluginItems, already gated on a non-empty selection. If the plugin is off, the item is
// absent rather than dead — which is the whole point of the plugin action surface.
export function openTerminalMenu(point, id, opts = {}) {
  const sel = opts.selection || "";
  const live = opts.live !== false;
  const plugin = Array.isArray(opts.pluginItems) && opts.pluginItems.length
    ? [{ separator: true }, ...opts.pluginItems] : [];
  openMenu(point, [
    { label: "Copy", icon: actionIcon("copy"), disabled: !sel, onSelect: (c) => { copyText(sel); c.close(); } },
    { label: "Paste", icon: actionIcon("paste"), disabled: !live, onSelect: (c) => { c.close(); pasteInto(id); } },
    { label: "Upload file…", disabled: !live, onSelect: (c) => { c.close(); pickAndUpload(); } },
    ...plugin,
  ], {
    align: opts.align || "start",
    returnFocus: opts.returnFocus,
    sourceEvent: opts.sourceEvent,
    onClose: opts.onClose,
  });
}

export function openSessionMenu(anchor, id, opts = {}) {
  openMenu(anchor, baseItems(id, opts), {
    align: opts.align,
    returnFocus: opts.returnFocus,
    pointerReturnFocus: opts.pointerReturnFocus,
    sourceEvent: opts.sourceEvent,
    onClose: opts.onClose,
  });
}

// @address = exactly what /ask resolves: @Project/name when the session belongs to a project, else name||id.
function address(id) { return askAddress(store.sessions.get(id), store.projects); }

// MOVING between projects is a drag now — a project list in here was a second way to do an already
// intuitive gesture, and it was the longest block in the menu. What stays is the one thing a drag CANNOT
// express: dropping outside a project is deliberately a no-op (drag.js "never silently manufacture a cwd
// group"), so removal has no gesture and would otherwise become unreachable. Empty unless the session is
// actually in a project, so an ungrouped session sees no project block at all.
export function __projectItemsForTest(id, s) { return projectItems(id, s); }
function projectItems(id, s) {
  if (!(s && s.projectId)) return [];
  return [
    { html: '<span class="mi-dot mi-none"></span><span class="mi-label">Remove from project</span>',
      onSelect: (c) => { c.close(); setSessionProject(id, null); } },
    { separator: true },
  ];
}

// Shared by the row menu and the session header's ⋯ menu, so the open session can be pinned without finding its row.
export function pinItem(id) {
  const pinned = store.pinnedSessions.includes(id);
  return { label: pinned ? "Unpin" : "Pin to top", onSelect: (c) => { c.close(); togglePin(id); } };
}
function togglePin(id) {
  const pins = store.pinnedSessions.filter((pinned) => pinned !== id && store.sessions.has(pinned));
  if (!store.pinnedSessions.includes(id)) pins.push(id);
  store.setPinnedSessions(pins);
  updateConfig({ pinnedSessions: pins });
}

// Frees the process and its memory; the session stays, to resume later. Mid-turn it asks first, since that work
// is cut off. `items()` rebuilds the menu Cancel returns to.
export function stopItem(id, items) {
  const s = store.sessions.get(id);
  return { label: "Stop session", disabled: !s || s.live === false, onSelect: (c) => {
    if (store.sessions.get(id)?.status !== "working") { c.close(); stopSession(id); return; }
    c.replace([
      { label: "Stop while it's working?", caption: true },
      { label: "Cancel", onSelect: (ctl) => ctl.replace(items()) },
      { label: "Stop", danger: true, onSelect: (ctl) => { ctl.close(); stopSession(id); } },
    ]);
  } };
}

async function pasteInto(id) {
  try { const t = await navigator.clipboard.readText(); if (t) send(userInputFrame(id, pastePayload(t))); }
  catch { toast({ id: "paste-blocked", type: "error", title: "Not pasted", body: `The browser does not let this menu read the clipboard. Click in the terminal and press ${pasteKeys()}.` }); }
}

function baseItems(id, opts) {
  const sel = opts.selection || "";           // current terminal selection for this session ("" if none / not active)
  const live = opts.live !== false;           // dormant sessions have no PTY → no paste/restart
  const s = store.sessions.get(id);
  const proj = projectItems(id, s);
  const plugin = Array.isArray(opts.pluginItems) && opts.pluginItems.length ? [...opts.pluginItems, { separator: true }] : [];
  const items = [
    { label: "Copy", disabled: !sel, onSelect: (c) => { copyText(sel); c.close(); } },
    { label: "Paste", disabled: !live, onSelect: (c) => { c.close(); pasteInto(id); } },
    { separator: true },
    ...plugin,
    ...proj,
    { label: "Rename", onSelect: (c) => { c.close(); opts.onRename && opts.onRename(); } },
    { label: "Copy @address", _copyAddress: true, onSelect: (c) => {
        copyText(address(id));
        const items = baseItems(id, opts);
        const copyIdx = items.findIndex((item) => item._copyAddress);
        items[copyIdx] = { label: "Copied", ok: true, disabled: true };   // calm in-place confirmation (its own slot)
        c.replace(items, true);                                           // keepFocus: no jump during the flash
        setTimeout(() => c.close(), 850);
      } },
    pinItem(id),
    { label: opts.muted ? "Unmute" : "Mute", onSelect: (c) => { c.close(); setMute(id, !opts.muted); } },
    { label: "Theme…", onSelect: (c) => { c.close(); openThemePicker(id); } },
    { label: "Restart session", disabled: !live, onSelect: (c) => { c.close(); restartWithTheme(id); } },
    stopItem(id, () => baseItems(id, opts)),
    { label: "Process info", disabled: !live, onSelect: (c) => { c.close(); requestProcessInfo(id); } },
    { separator: true },
    // Confirm-before-close is a General setting: when OFF, Delete closes immediately (skips the inline confirm).
    { label: "Delete", danger: true, onSelect: (c) => (store.confirmClose === false ? (c.close(), closeSession(id)) : c.replace(confirmItems(id, opts))) },
  ];
  return items;
}

// Delete never fires on the first click — it flips the menu to an inline confirm (no browser dialog).
// Cancel returns to the actions; Delete closes and closes the session (live OR dormant).
function confirmItems(id, opts) {
  return [
    { label: "Delete this session?", caption: true },
    { label: "Cancel", onSelect: (c) => c.replace(baseItems(id, opts)) },
    { label: "Delete", danger: true, onSelect: (c) => { c.close(); closeSession(id); } },
  ];
}
