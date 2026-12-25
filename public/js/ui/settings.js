import { updateControls } from "./updates.js";
// The Settings surface (§M) — a full-screen overlay opened from the sidebar-footer gear. A left category nav
// (General / CLI Agents / Notifications / Appearance) + a content pane + a version footer. Built structurally
// (createElement) so it's introspectable. Config keys ride the store's config projections; custom-agent edits
// save 500ms-debounced (no config.update flood); availability drives the per-agent health.
import { store } from "../store.js";
import { h, esc } from "../util.js";
import { updateConfig, checkAvailability, refreshPlugins, installPlugin, installPluginFromGithub, updatePluginFromGithub, removePlugin, openPluginFolder, setPluginEnabled, updatePluginSettings } from "../ws.js";
import { openFolderPicker } from "./folder-picker.js";
import { openMenu, closeMenu, isMenuOpen } from "./menu.js";
import { commandIcon, providerOf, PROVIDER_LIST } from "../providers-ui.js";
import { AGENT_PRESETS, providerHealth } from "../agent-presets.js";
import { allThemes, getTheme, defaultThemeId, setDefaultTheme } from "../terminal-themes.js";
import { previewHtml } from "./theme-picker.js";
import { themePref, setThemePref, onThemePref, THEME_PREFS, THEME_LABELS } from "../theme.js";
import { getPrefs, setPref, onPrefs, enableBrowser, notifyPermission, previewSound, SOUND_OPTS, DISPATCH_OPTS, MINWORK_OPTS } from "../notify.js";
import { pluginClientError, onPluginHostChange, pluginActionContext } from "./plugin-host.js";
import { resolveActions, runAction, onActionsChange } from "./action-registry.js";
import { actionIcon, isNamedIcon } from "./action-icon.js";
import { realtimeMediaOwner } from "./plugin-media.js";
import { backupControls, isRestoreOpen, isBackupBusy } from "./backup-restore.js";
import { isDesktop, desktop, desktopState } from "./desktop.js";
import { hotkeyComboFromEvent, hotkeyConflict, hotkeyCodeFromEvent, isFunctionKey, ctrlVPasteEnabled } from "./hotkeys.js";

const CLOSE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const FOLDER = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
const TERMINAL = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8l3 3-3 3"/><path d="M12 16h5"/></svg>';
const CATS = [
  { id: "general", label: "General" },
  { id: "agents", label: "CLI Agents" },
  { id: "plugins", label: "Plugins" },
  { id: "notifications", label: "Notifications" },
  { id: "appearance", label: "Appearance" },
  ...(isDesktop() ? [{ id: "desktop", label: "Desktop app" }] : []),
];

let overlay = null, els = null, cat = "general", offs = [];
let cmds = null;                 // working copy of config.commands while the Agents panel is open (edits don't touch the store)
const providerSwitches = new Map(); // providerId -> live switch; config echoes sync without rebuilding command edits
const providerArgInputs = new Map(); // providerId -> {input,warning}; echoes sync without collapsing Advanced
let providerArgsOpen = false;
let copyOnSelectOpen = false;
let guidanceSelect = null;
const copyOnSelectSwitches = new Map(); // providerId -> live switch; config echoes sync without collapsing the panel
let unsaved = false;
let selectedPlugin = null, pluginQuery = "", pluginTrust = false, pluginNotice = null, pluginBusy = null;
const quietSettingRequests = new Set();
const pluginSettingGroups = new Set();
const IS_MAC = /Mac|iPhone|iPad/i.test((typeof navigator !== "undefined" && (navigator.platform || navigator.userAgent)) || "");

const genId = () => "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export function openSettings() {
  if (overlay) { close(); return; }
  build();
  const stopHiddenPreview = () => { if (document.hidden) stopPluginPreview(); };
  window.addEventListener("blur", stopPluginPreview);
  document.addEventListener("visibilitychange", stopHiddenPreview);
  offs.push(() => { window.removeEventListener("blur", stopPluginPreview); document.removeEventListener("visibilitychange", stopHiddenPreview); });
  offs.push(store.on("archive.status", paintArchiveStatus), store.on("connection", () => { settingsSection("archive")?._syncArchive?.(); paintArchiveStatus(); }));
  offs.push(store.on("engine.update", renderFooter), store.on("engine.restart", renderFooter), store.on("connection", renderFooter));
  // The installed-agents check that opening Settings starts can answer seconds later. Rebuilding the pane then
  // would remove the button an open "+ Add agent" or icon menu hangs from and close it under the pointer, so the
  // rebuild waits until that menu closes.
  offs.push(store.on("availability", () => {
    if (cat !== "agents") return;
    if (addHandle || iconHandle) availabilityPending = true; else renderBody();
  }));
  offs.push(store.on("plugins", () => {
    if (cat !== "plugins") return;
    const active = document.activeElement;
    if (active && overlay && overlay.contains(active) && active.closest && active.closest(".plg-setting")) return; // a settings echo must not steal typing focus
    renderBody();
  }));
  offs.push(store.on("plugin:result", onPluginResult));
  offs.push(onPluginHostChange(() => { if (cat === "plugins") renderBody(); }));
  offs.push(onActionsChange(() => { if (cat === "plugins" && selectedPlugin) renderBody(); }));
  offs.push(onThemePref(() => { if (cat === "appearance") renderNav(); }));
  offs.push(onPrefs(() => { if (cat === "notifications") renderBody(); }));
  offs.push(store.on("config", () => {
    renderFooter();
    if (isBackupBusy() || isRestoreOpen()) return;
    if (cat === "agents") { syncProviderControls(); return; }   // agents keeps its in-flight edits
    // A debounced About me save comes back as a config echo. Rebuilding the pane under a caret would drop the
    // user mid-word, so an echo that lands while they are still typing in that section is a no-op for the body.
    const active = document.activeElement;
    if (cat === "general" && active?.closest?.('[data-sec="archive"]')) { settingsSection("archive")?._syncArchive?.(true); paintArchiveStatus(); return; }
    if (cat === "general" && active?.closest?.('[data-sec="about"]')) return;
    renderBody();
  }));
  checkAvailability();
  document.addEventListener("keydown", onKey, true);
  render();
  requestAnimationFrame(() => overlay && overlay.classList.add("show"));
}

// Open (or switch) Settings AT a category. ⚠️ Not openSettings(): that one TOGGLES, so calling it to reach a
// pane would close Settings for anyone who already had it open.
export function openSettingsAt(category) {
  const wanted = CATS.some((c) => c.id === category) ? category : "general";
  if (!overlay) { cat = wanted; openSettings(); return; }
  if (cat !== wanted) { flushSettingsEdits(); cmds = null; cat = wanted; render(); }
}
export function closeSettings() { close(); }
export function isSettingsOpen() { return !!overlay; }
// The element for a tagged section, or null when Settings is shut or that pane is not rendered.
export function settingsSection(key) { return overlay ? overlay.querySelector('[data-sec="' + key + '"]') : null; }

function build() {
  overlay = h("div", "set-overlay");
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  const modal = h("div", "set-modal");
  const nav = h("aside", "set-nav");
  const navTitle = h("div", "set-nav-title", "Settings");
  const navList = h("div", "set-nav-list");
  const footer = h("div", "set-version");
  nav.append(navTitle, navList, footer);
  const main = h("section", "set-main");
  const head = h("div", "set-head");
  const title = h("div", "set-title", "");
  const x = h("button", "set-x", CLOSE); x.type = "button"; x.setAttribute("aria-label", "Close settings"); x.addEventListener("click", close);
  head.append(title, x);
  const body = h("div", "set-body");
  main.append(head, body);
  modal.append(nav, main);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  els = { navList, footer, title, body };
}

function render() { renderNav(); renderBody(); renderFooter(); }

function renderNav() {
  els.navList.replaceChildren();
  for (const c of CATS) {
    const b = h("button", "set-cat" + (c.id === cat ? " on" : "")); b.type = "button"; b.textContent = c.label;
    b.addEventListener("click", () => { if (cat !== c.id) { flushSettingsEdits(); cmds = null; cat = c.id; render(); } });
    els.navList.appendChild(b);
  }
}

function renderFooter() {
  const restoreFocus = els.footer.contains(document.activeElement);
  const v = store.engineVersion;
  els.footer.replaceChildren(
    h("div", "set-ver-name", "CliDeck v2"),
    h("div", "set-ver-eng", v ? "engine " + esc(v) : "engine version unavailable"),
    updateControls(),
  );
  if (restoreFocus) els.footer.querySelector("button")?.focus();
}

function renderBody() {
  if (!els) return;
  stopPluginPreview(); // every surface/detail rebuild retires controls that own media
  els.title.textContent = (CATS.find((c) => c.id === cat) || {}).label || "Settings";
  els.body.replaceChildren();
  if (cat === "general") renderGeneral();
  else if (cat === "agents") renderAgents();
  else if (cat === "plugins") renderPlugins();
  else if (cat === "notifications") renderNotifications();
  else if (cat === "appearance") renderAppearance();
  else if (cat === "desktop") renderDesktopApp();
}

// ── shared bits ─────────────────────────────────────────────────────────────
function switchEl(on, onToggle) {
  const b = h("button", "set-switch" + (on ? " on" : "")); b.type = "button";
  b.setAttribute("role", "switch"); b.setAttribute("aria-checked", on ? "true" : "false");
  b.addEventListener("click", () => { const now = !b.classList.contains("on"); b.classList.toggle("on", now); b.setAttribute("aria-checked", now ? "true" : "false"); onToggle(now); });
  return b;
}
function toggleRow(title, sub, on, onToggle) {
  const r = h("div", "set-row");
  const lbl = h("div", "set-row-lbl"); lbl.append(h("div", "set-row-t", title)); if (sub) lbl.append(h("div", "set-row-s", sub));
  r.append(lbl, switchEl(on, onToggle));
  return r;
}
// `key` is a STABLE handle on the section, independent of its wording — the tour spotlights regions by key, and
// a copy edit must not silently unanchor a stop. Untagged sections keep working exactly as before.
// `note` rides ON the heading rather than in a paragraph under the fields. The tour used to spend a whole stop
// saying who About me is shared with; four words beside the title say it where the question is actually asked.
function section(title, key, note) {
  const s = h("div", "set-section");
  if (key) s.setAttribute("data-sec", key);
  const head = h("div", "set-sec-h", title);
  if (note) head.append(h("span", "set-sec-note", note));
  s.appendChild(head);
  return s;
}
// ── Desktop app (only inside the Electron shell) ───────────────────────────
// The shell stores these; the page shows them from its last state and writes changes straight back.
function renderDesktopApp() {
  const prefs = { externalLinks: "browser", closeToTray: true, startAtLogin: false, ...((desktopState() || {}).preferences || {}) };
  const mac = desktop.platform === "darwin";
  const save = (patch, control) => Promise.resolve().then(() => desktop.setPreferences(patch)).catch(() => {
    if (control) control();
    import("./toast.js").then(({ toast }) => toast({ type: "error", body: "Could not save this desktop setting." }));
  });
  const sec = section("Window and links", "desktop");
  const links = h("div", "set-row");
  const lbl = h("div", "set-row-lbl");
  lbl.append(h("div", "set-row-t", "Open web links"), h("div", "set-row-s", "From agents, documents and plugins. Google sign-in always uses your browser."));
  const wrap = h("div", "set-sel-wrap"), sel = h("select", "set-select");
  sel.setAttribute("aria-label", "Open web links");
  for (const [value, label] of [["browser", "In your browser"], ["app", "In CliDeck"]]) { const op = h("option"); op.value = value; op.textContent = label; sel.append(op); }
  sel.value = prefs.externalLinks === "app" ? "app" : "browser";
  sel.addEventListener("change", () => { const was = sel.value === "app" ? "browser" : "app"; save({ externalLinks: sel.value }, () => { sel.value = was; }); });
  wrap.append(sel); links.append(lbl, wrap); sec.append(links);
  const tray = toggleRow(mac ? "Keep in the menu bar" : "Keep in the system tray",
    "Closing the window leaves CliDeck " + (mac ? "in the menu bar" : "in the tray") + ". Agents keep running either way.",
    prefs.closeToTray !== false, (on) => save({ closeToTray: on }, () => revert(tray, !on)));
  const linux = desktop.platform === "linux";
  const login = toggleRow("Open at login", linux ? "Not available on Linux yet." : "Start CliDeck when you sign in to this computer.",
    !linux && prefs.startAtLogin === true, (on) => save({ startAtLogin: on }, () => revert(login, !on)));
  if (linux) { const b = login.querySelector("[role=switch]"); b.disabled = true; b.setAttribute("aria-disabled", "true"); }
  sec.append(tray, login);
  els.body.append(sec);
}
function revert(row, on) {
  const b = row.querySelector("[role=switch]"); if (!b) return;
  b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on));
}

// ── General ─────────────────────────────────────────────────────────────────
function renderGeneral() {
  renderAboutMe();

  const sec = section("Defaults", "defaults");
  const field = h("div", "set-field");
  field.append(h("label", "set-field-l", "Default working directory"));
  const row = h("div", "set-path-row");
  const input = h("input", "set-input mono"); input.value = cwdDraft == null ? (store.defaultCwd || "") : cwdDraft; input.placeholder = "/Users/you/projects — blank = engine default"; input.spellcheck = false; input.autocomplete = "off";
  const browse = h("button", "set-browse", FOLDER); browse.type = "button"; browse.title = "Browse folders"; browse.setAttribute("aria-label", "Browse folders");
  input.addEventListener("input", () => { cwdDraft = input.value; clearTimeout(cwdTimer); cwdTimer = setTimeout(flushCwd, 500); });
  browse.addEventListener("click", () => openFolderPicker(input.value.trim(), (p) => { input.value = p; cwdDraft = p; flushCwd(); }));
  row.append(input, browse); field.append(row);
  field.append(h("div", "set-hint", "New sessions start here unless you pick another folder."));
  sec.append(field);
  els.body.append(sec);

  const beh = section("Behavior", "behavior");
  beh.append(toggleRow("Confirm before closing a session", "When off, Delete closes immediately — no confirm step.", store.confirmClose !== false, (on) => updateConfig({ confirmClose: on })));
  beh.append(historyPromptsRow());
  beh.append(agentTabsRow());
  beh.append(sessionSortRow());
  const paste = toggleRow("Paste with Ctrl+V", "In terminals on this browser. Off keeps the terminal’s normal Ctrl+V behavior.", ctrlVPasteEnabled(), (on) => {
    try { localStorage.setItem("clideck.ctrlVPaste", String(on)); }
    catch {
      const button = paste.querySelector("[role=switch]");
      button.classList.toggle("on", ctrlVPasteEnabled());
      button.setAttribute("aria-checked", String(ctrlVPasteEnabled()));
      import("./toast.js").then(({ toast }) => toast("Could not save this browser setting."));
    }
  });
  paste.querySelector("[role=switch]").setAttribute("aria-label", "Paste with Ctrl+V");
  beh.append(paste);
  els.body.append(beh);

  renderNetwork();

  // Say what is in the file, in the row. A backup nobody understands the scope of is a backup nobody trusts.
  const data = section("Backup & restore", "data");
  const backupRow = h("div", "set-row backup-row");
  const backupLabel = h("div", "set-row-lbl");
  backupLabel.append(h("div", "set-row-t", "Workspace backup"),
    h("div", "set-row-s", "Settings, projects and sessions. Project files and native agent conversations are not included."));
  backupRow.append(backupLabel, backupControls(prepareBackup));
  data.append(backupRow);
  els.body.append(data);

  renderArchive();

  const started = section("Getting started", "started");
  started.append(buttonRow("Take the tour",
    "A short tour of CliDeck. Tips you have already dismissed stay dismissed.",
    "Start", () => import("./tour.js").then(({ startTour }) => startTour({ replay: true }))));
  els.body.append(started);
}

// Saved on Enter or blur, never per keystroke: a half-typed name would replace the working one.
function renderNetwork() {
  const sec = section("Network", "network");
  const field = h("div", "set-field");
  const label = h("label", "set-field-l", "Allowed hostnames"); label.htmlFor = "allowed-hosts";
  const input = h("input", "set-input mono"); input.id = "allowed-hosts";
  input.value = hostsDraft == null ? store.allowedHosts.join(", ") : hostsDraft;
  input.placeholder = "deck.example.com"; input.spellcheck = false; input.autocomplete = "off";
  const hint = h("div", "set-hint", "Only needed if you open CliDeck by a name, such as a reverse proxy's. IP addresses and localhost always work. Separate several with commas.");
  hint.id = "allowed-hosts-hint";
  const warning = h("div", "set-agent-arg-warning", "Not saved. Enter hostnames only, without http:// or a port."); warning.setAttribute("role", "status");
  input.setAttribute("aria-describedby", hint.id);
  warning.hidden = hostsDraft == null || parseHosts(hostsDraft) !== null;
  input.addEventListener("input", () => { hostsDraft = input.value; });
  input.addEventListener("change", () => { warning.hidden = flushHosts(); });
  field.append(label, input, warning, hint); sec.append(field); els.body.append(sec);
}
function parseHosts(text) {
  const names = [...new Set(text.toLowerCase().split(/[\s,]+/).filter(Boolean))];
  return names.length <= 50 && names.every((n) => n.length <= 253 && /^[a-z0-9_.-]+$/.test(n)) ? names : null;
}
// False when the draft isn't valid; it is kept so it can be corrected.
function flushHosts() {
  if (hostsDraft == null) return true;
  const names = parseHosts(hostsDraft);
  if (!names) return false;
  hostsDraft = null;
  if (names.join() !== store.allowedHosts.join()) updateConfig({ allowedHosts: names });
  return true;
}

// ── About me ────────────────────────────────────────────────────────────────
// Three optional fields shared with an agent when a session starts. Or cut the long "shared with …" disclosure
// (09-09): the pane reads as a profile, not a consent form. What stays is the one line the user cannot infer —
// which agents will silently IGNORE what they type here.
//
// ⚠️ BLANK MEANS NOT SHARED, so every control must be able to EXPRESS blank. That is why the time zone is a
// select whose first option is a real "Not shared" rather than the detected zone: a select always has a value,
// and seeding it with the detected one would share a zone nobody chose.
const ABOUT_NAME_MAX = 80;
const ABOUT_NOTES_MAX = 500;
const NOTES_MAX_H = 178;            // ~8 lines of the box's own type — past that it scrolls rather than pushing the pane around
// Agents with no channel to receive a profile at startup. Naming them is not pedantry: a user who fills this
// in and then watches a shell ignore it concludes the whole feature is broken.
const ABOUT_NO_CHANNEL = new Set(["shell", "antigravity"]);
// Fields the user has TOUCHED while Settings has been open, by key. A config echo (their own debounced save
// coming back, or another tab's edit) and a category round-trip both rebuild this pane from the store — and
// would type over them. The draft wins until Settings closes; untouched fields still repaint from the store.
let aboutDirty = {};
let aboutTimer = null;

function paintArchiveStatus() {
  const status = settingsSection("archive")?.querySelector(".archive-status"); if (!status) return;
  const snapshot = store.archiveStatus;
  status.textContent = !store.connected ? "Reconnect to see archive status." : snapshot?.state === "error"
    ? "Archiving paused: " + (snapshot.error || "Could not write the archive.")
    : snapshot?.state === "recording" ? "Recording new records to the archive." + (snapshot.warning ? " Warning: " + snapshot.warning : "")
    : store.archive.enabled ? "Waiting for archive status…" : "Off";
}
function renderArchive() {
  const sec = section("Session archive", "archive"), saved = store.archive;
  const input = h("input", "set-input mono"); input.value = saved.directory; input.placeholder = "/path/to/archive";
  input.setAttribute("aria-label", "Archive folder"); input.spellcheck = false;
  const hint = h("div", "set-hint"); hint.id = "archive-folder-hint"; input.setAttribute("aria-describedby", hint.id);
  const absolute = () => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(input.value.trim());
  const save = (enabled) => {
    if (!store.connected || (enabled && !absolute())) { button.classList.toggle("on", store.archive.enabled); button.setAttribute("aria-checked", String(store.archive.enabled)); return; }
    updateConfig({ archive: { enabled, directory: absolute() ? input.value.trim() : store.archive.directory } });
  };
  const toggle = toggleRow("Save session records", "Off by default. Saves JSONL files from enablement, including available provider tool and reasoning records. Archives may contain sensitive conversation data.", saved.enabled, save);
  const button = toggle.querySelector("[role=switch]"); button.setAttribute("aria-label", "Save session records");
  const sync = (fromConfig = false) => {
    if (fromConfig === true) { button.classList.toggle("on", store.archive.enabled); button.setAttribute("aria-checked", String(store.archive.enabled)); }
    button.disabled = !store.connected || (button.getAttribute("aria-checked") !== "true" && !absolute());
    hint.textContent = absolute() ? "Organized by project, session, day and run. Earlier or unavailable content is not included. This setting stays on this machine and is not part of workspace backups." : "Choose an absolute folder path before enabling.";
    input.setAttribute("aria-invalid", input.value.trim() && !absolute() ? "true" : "false");
  };
  input.addEventListener("input", sync);
  input.addEventListener("change", () => { if (absolute()) save(button.getAttribute("aria-checked") === "true"); });
  const browse = h("button", "set-browse", FOLDER); browse.type = "button"; browse.title = "Choose archive folder"; browse.setAttribute("aria-label", browse.title);
  browse.addEventListener("click", () => openFolderPicker(absolute() ? input.value.trim() : store.defaultCwd || "/", (path) => { input.value = path; sync(); save(button.getAttribute("aria-checked") === "true"); }));
  const path = h("div", "set-path-row"); path.append(input, browse);
  const status = h("div", "set-hint archive-status"); status.setAttribute("role", "status");
  sec._syncArchive = sync; sec.append(toggle, labeled("Archive folder", path), hint, status); els.body.append(sec); sync(); paintArchiveStatus();
}

function renderAboutMe() {
  const about = store.about || {};
  const sec = section("About me", "about", "shared with supported agents");
  const stored = (key) => (typeof about[key] === "string" ? about[key] : "");
  const shown = (key) => (key in aboutDirty ? aboutDirty[key] : stored(key));
  const fields = {};
  const touch = (key, value) => { aboutDirty[key] = value; };
  const saveAbout = () => { clearTimeout(aboutTimer); aboutTimer = setTimeout(saveAboutNow, 500); };

  const nameField = h("div", "set-field");
  nameField.append(h("label", "set-field-l", "Preferred name"));
  const name = h("input", "set-input"); name.value = shown("name");
  name.placeholder = "How agents should address you"; name.maxLength = ABOUT_NAME_MAX; name.autocomplete = "off"; name.spellcheck = false;
  name.addEventListener("input", () => { touch("name", name.value); saveAbout(); });
  nameField.append(name); fields.name = name;

  const zoneField = h("div", "set-field");
  zoneField.append(h("label", "set-field-l", "Time zone"));
  const zone = h("select", "set-select set-wide");
  const current = shown("timeZone");
  const zones = supportedZones();
  const list = (current && !zones.includes(current) ? [current, ...zones] : zones).slice().sort(byCity);   // keep an unknown stored zone selectable
  zone.appendChild(option("", "Not shared"));
  for (const z of list) zone.appendChild(option(z, zoneLabel(z)));
  zone.value = current;
  zone.addEventListener("change", () => { touch("timeZone", zone.value); saveAboutNow(); paintZoneHint(); });
  zoneField.append(zone); fields.timeZone = zone;
  const zoneHint = h("div", "set-hint set-tz");
  zoneField.append(zoneHint);

  const notesField = h("div", "set-field");
  const notesHead = h("div", "set-field-head");
  notesHead.append(h("label", "set-field-l", "Anything else worth knowing"));
  const count = h("span", "set-count");
  notesHead.append(count);
  const notes = h("textarea", "set-input set-textarea");
  notes.value = shown("notes");
  notes.placeholder = "How you like to work, the stack you are on, a house style to follow…";
  notes.maxLength = ABOUT_NOTES_MAX; notes.rows = 1; notes.spellcheck = true;
  notes.addEventListener("input", () => { touch("notes", notes.value); paintCount(); autosizeNotes(); saveAbout(); });
  notesField.append(notesHead, notes); fields.notes = notes;

  sec.append(nameField, zoneField, notesField);
  sec.append(h("div", "set-hint", "Not shared with " + noChannelNames("or") + "."));
  els.body.append(sec);

  function saveAboutNow() { clearTimeout(aboutTimer); aboutTimer = null; sendAboutPatch(); }
  function paintCount() {
    const used = String(notes.value || "").length;
    count.textContent = used ? used + " / " + ABOUT_NOTES_MAX : "";
    count.classList.toggle("full", used >= ABOUT_NOTES_MAX);
  }
  // The detected zone is a SUGGESTION, never a default — it appears as something to click, and doing nothing
  // leaves the field unshared.
  function paintZoneHint() {
    const detected = detectedZone();
    zoneHint.replaceChildren();
    if (!detected || zone.value === detected) { zoneHint.hidden = true; return; }
    zoneHint.hidden = false;
    zoneHint.append(document.createTextNode("Detected: " + detected + " · "));
    const use = h("button", "set-link", "use it"); use.type = "button";
    // ⚠️ Filling the field IS an edit. Without marking it dirty the draft still held whatever was chosen
    // before, and the next rebuild or flush quietly put that back — the click looked like it worked and had not.
    use.addEventListener("click", () => { zone.value = detected; touch("timeZone", detected); saveAboutNow(); paintZoneHint(); });
    zoneHint.append(use);
  }
  // An empty box is one line; it grows with what is typed and stops at NOTES_MAX_H, after which it scrolls.
  // ⚠️ Height must be cleared BEFORE reading scrollHeight, or a shrinking box keeps the tallest height it ever
  // had. `offsetHeight - clientHeight` adds the borders back, because everything here is border-box.
  function autosizeNotes() {
    if (!(notes.scrollHeight > 0)) return;   // no layout (headless): rows=1 is already the right shape
    notes.style.height = "auto";
    const chrome = (notes.offsetHeight || 0) - (notes.clientHeight || 0);
    notes.style.height = Math.min(notes.scrollHeight + chrome, NOTES_MAX_H) + "px";
  }
  paintCount(); paintZoneHint(); autosizeNotes();
}

// Derived from the provider list rather than written out, so adding an agent cannot leave this copy lying.
function joinNames(list, joiner = "and") { return list.length < 2 ? (list[0] || "") : list.slice(0, -1).join(", ") + " " + joiner + " " + list[list.length - 1]; }
function noChannelNames(joiner) { return joinNames([...PROVIDER_LIST.filter((p) => ABOUT_NO_CHANNEL.has(p.id)).map((p) => p.label), "custom commands"], joiner); }

function option(value, label) { const o = h("option", ""); o.value = value; o.textContent = label; return o; }
// ⚠️ A native select's type-ahead matches the START of an option's label, and nobody hunting for Bangkok types
// "Asia" first — they type "b". So the label LEADS with the city and the list is ordered by it; the IANA id is
// still the value, and still shown, because the zone hint and the stored profile both speak in ids.
function zoneCity(zone) { return String(zone).split("/").pop().replace(/_/g, " "); }
function zoneLabel(zone) { const city = zoneCity(zone); return city === zone ? zone : city + " — " + zone; }
function byCity(a, b) { return zoneCity(a).localeCompare(zoneCity(b)) || String(a).localeCompare(String(b)); }
function supportedZones() {
  try { return typeof Intl !== "undefined" && typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : []; } catch { return []; }
}
function detectedZone() {
  try { return (Intl.DateTimeFormat().resolvedOptions().timeZone) || ""; } catch { return ""; }
}

// actionRow's sibling for a control that runs something in-app rather than fetching a file.
function buttonRow(title, sub, label, onClick) {
  const r = h("div", "set-row");
  const lbl = h("div", "set-row-lbl"); lbl.append(h("div", "set-row-t", title)); if (sub) lbl.append(h("div", "set-row-s", sub));
  const action = h("button", "set-action"); action.type = "button"; action.textContent = label;
  action.addEventListener("click", onClick);
  r.append(lbl, action); return r;
}

// ── CLI Agents ──────────────────────────────────────────────────────────────
function renderAgents() {
  if (!cmds) cmds = JSON.parse(JSON.stringify(store.commands || []));
  const avail = store.availability;
  const hidden = new Set(store.hiddenProviders);
  providerSwitches.clear(); providerArgInputs.clear(); copyOnSelectSwitches.clear();

  // Built-ins remain engine-owned; this one preference controls only whether each appears in New Session.
  const built = section("Built-in agents", "builtin");
  for (const p of PROVIDER_LIST) {
    const entry = avail && avail.providers.get(p.id);
    const health = providerHealth(p.id, entry);
    const row = h("div", "set-agent-row" + (health.state === "missing" || health.state === "outdated" ? " dim" : ""));
    const icon = h("div", "set-agent-ic " + p.cls); icon.appendChild(p.mark());
    const meta = h("div", "set-agent-meta");
    meta.append(h("div", "set-agent-name", esc(p.label)));
    const cmd = (AGENT_PRESETS[p.id] || {}).command || p.id;
    meta.append(h("div", "set-agent-sub mono", esc(cmd)));
    const actions = h("div", "set-agent-actions"); actions.appendChild(healthChip(health));
    const visibility = h("div", "set-agent-toggle"); visibility.appendChild(h("span", null, "Show in New Session"));
    const toggle = switchEl(!hidden.has(p.id), (shown) => setProviderShown(p.id, shown));
    toggle.setAttribute("aria-label", "Show " + p.label + " in New Session");
    toggle.title = "Show " + p.label + " in New Session";
    providerSwitches.set(p.id, toggle); visibility.appendChild(toggle); actions.appendChild(visibility);
    row.append(icon, meta, actions);
    built.append(row);
  }
  built.append(providerArgsPanel(), copyOnSelectPanel());
  els.body.append(built);
  els.body.append(guidancePanel());

  // custom commands — EDITABLE cards on config.commands[]
  const custom = section("Custom agents");
  const head = custom.querySelector(".set-sec-h");
  const add = h("button", "set-add", "+ Add agent"); add.type = "button";
  add.addEventListener("click", (e) => { e.stopPropagation(); openAddMenu(add); });
  const headWrap = h("div", "set-sec-head"); head.replaceWith(headWrap); headWrap.append(h("div", "set-sec-h", "Custom agents"), add);
  if (!cmds.length) custom.append(h("div", "set-empty", "No custom agents yet. Add one to run your own CLI or override a built-in."));
  cmds.forEach((c, i) => custom.append(agentCard(c, i, avail)));
  els.body.append(custom);
  if (unsaved) els.body.append(h("div", "set-unsaved", "Some agents are incomplete (need a name and command) — not saved yet."));
}

function setProviderShown(providerId, shown) {
  const next = new Set(store.hiddenProviders);
  if (shown) next.delete(providerId); else next.add(providerId);
  const ids = [...next];
  store.setHiddenProviders(ids);              // optimistic: Settings + any open picker update now
  updateConfig({ hiddenProviders: ids });     // engine echo/reload re-affirms through the same store key
}
function syncProviderControls() {
  const hidden = new Set(store.hiddenProviders);
  for (const [id, toggle] of providerSwitches) {
    const shown = !hidden.has(id);
    toggle.classList.toggle("on", shown); toggle.setAttribute("aria-checked", shown ? "true" : "false");
  }
  for (const [id, field] of providerArgInputs) {
    if (document.activeElement !== field.input) field.input.value = String(store.providerArgs[id] || "");
    paintProviderArgWarning(field.input, field.warning);
  }
  if (guidanceSelect && document.activeElement !== guidanceSelect) guidanceSelect.value = store.agentGuidance;
  const copying = new Set(store.copyOnSelectProviders);
  for (const [id, toggle] of copyOnSelectSwitches) {
    const on = copying.has(id);
    toggle.classList.toggle("on", on); toggle.setAttribute("aria-checked", on ? "true" : "false");
  }
}

const BYPASS_FLAGS = new Set(["--dangerously-skip-permissions", "--dangerously-bypass-approvals-and-sandbox", "--yolo"]);
function hasPermissionBypass(value) {
  return String(value || "").trim().split(/\s+/).some((token) => BYPASS_FLAGS.has(token.replace(/^["']|["']$/g, "").toLowerCase()));
}
function paintProviderArgWarning(input, warning) {
  const show = hasPermissionBypass(input.value);
  warning.hidden = !show;
  input.classList.toggle("warn", show);
}
function saveProviderArgs(providerId, value) {
  const next = { ...store.providerArgs }, cleaned = String(value || "").trim();
  if (cleaned) next[providerId] = cleaned; else delete next[providerId];
  store.setProviderArgs(next);                // optimistic; engine echo/reload reaffirms the same map
  updateConfig({ providerArgs: next });
}
function providerArgsPanel() {
  const shell = h("div", "set-agent-advanced");
  const button = h("button", "set-agent-advanced-toggle"); button.type = "button";
  const copy = h("span", "set-agent-advanced-copy"); copy.append(h("strong", null, "Extra launch arguments"), h("small", null, "Optional · advanced"));
  const chevron = h("span", "set-agent-advanced-chevron", '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m8 10 4 4 4-4"/></svg>');
  button.append(copy, chevron);
  const body = h("div", "set-agent-advanced-body");
  const note = h("div", "set-agent-args-note"); note.textContent = "Applies on the next create, resume, or restart. Running sessions are not changed."; body.appendChild(note);
  for (const provider of PROVIDER_LIST) {
    const row = h("div", "set-agent-arg-row");
    const label = h("label", "set-agent-arg-label"); label.setAttribute("for", "provider-args-" + provider.id);
    label.append(h("strong", null, esc(provider.label)), h("small", "mono", esc((AGENT_PRESETS[provider.id] || {}).command || provider.id)));
    const field = h("div", "set-agent-arg-field");
    const input = h("input", "set-input mono set-agent-arg-input"); input.id = "provider-args-" + provider.id; input.value = String(store.providerArgs[provider.id] || ""); input.placeholder = "No extra arguments"; input.spellcheck = false; input.autocomplete = "off";
    const warning = h("div", "set-agent-arg-warning"); warning.id = input.id + "-warning"; warning.setAttribute("role", "status"); warning.textContent = "This bypasses the agent’s permission checks. Use only in folders you trust."; input.setAttribute("aria-describedby", warning.id);
    let timer = null;
    const persist = () => { clearTimeout(timer); timer = null; saveProviderArgs(provider.id, input.value); };
    input.addEventListener("input", () => { paintProviderArgWarning(input, warning); clearTimeout(timer); timer = setTimeout(persist, 400); });
    input.addEventListener("change", persist);
    providerArgInputs.set(provider.id, { input, warning }); paintProviderArgWarning(input, warning);
    field.append(input, warning); row.append(label, field); body.appendChild(row);
  }
  const paint = () => { body.hidden = !providerArgsOpen; button.classList.toggle("open", providerArgsOpen); button.setAttribute("aria-expanded", String(providerArgsOpen)); };
  button.addEventListener("click", () => { providerArgsOpen = !providerArgsOpen; paint(); });
  shell.append(button, body); paint(); return shell;
}

const HISTORY_PROMPT_OPTS = [1, 2, 3, 5, 10, 20];
function historyPromptsRow() {
  const r = h("div", "set-row");
  const lbl = h("div", "set-row-lbl");
  lbl.append(h("div", "set-row-t", "Open sessions at"),
    h("div", "set-row-s", "How far back a Claude Code session's terminal starts when you open it. Older output loads from the top of the terminal when you want it. Other agents open with all saved output."));
  const sel = h("select", "set-select");
  sel.id = "history-prompts";
  sel.setAttribute("aria-label", "Open sessions at");
  const current = store.historyPrompts;
  const values = HISTORY_PROMPT_OPTS.includes(current) || current === 0 ? HISTORY_PROMPT_OPTS : [...HISTORY_PROMPT_OPTS, current].sort((a, b) => a - b);
  for (const n of values) { const op = h("option"); op.value = String(n); op.textContent = n === 1 ? "Last prompt" : `Last ${n} prompts`; sel.appendChild(op); }
  const all = h("option"); all.value = "0"; all.textContent = "All saved output"; sel.appendChild(all);
  sel.value = String(current);
  sel.addEventListener("change", () => { const n = Number(sel.value); store.setHistoryPrompts(n); updateConfig({ historyPrompts: n }); });
  r.append(lbl, sel);
  return r;
}

const AGENT_TAB_OPTS = [
  { v: "first", label: "The first time" },
  { v: "always", label: "Every time" },
  { v: "never", label: "Never" },
];
function agentTabsRow() {
  const r = h("div", "set-row");
  const lbl = h("div", "set-row-lbl");
  lbl.append(h("div", "set-row-t", "Switch to files agents open"),
    h("div", "set-row-s", "When an agent shows a file in the session you're viewing. The first time switches to its new tab, and showing it again updates the tab without switching. A tab you haven't looked at is marked with a dot. Files you open yourself always come to the front."));
  const sel = h("select", "set-select");
  sel.id = "agent-tabs";
  sel.setAttribute("aria-label", "Switch to files agents open");
  for (const o of AGENT_TAB_OPTS) { const op = h("option"); op.value = o.v; op.textContent = o.label; sel.appendChild(op); }
  sel.value = store.switchToAgentTabs;
  sel.addEventListener("change", () => { store.setSwitchToAgentTabs(sel.value); updateConfig({ switchToAgentTabs: sel.value }); });
  r.append(lbl, sel);
  return r;
}

const SESSION_SORT_OPTS = [
  { v: "status", label: "By status" },
  { v: "manual", label: "As you drag them" },
];
function sessionSortRow() {
  const r = h("div", "set-row");
  const lbl = h("div", "set-row-lbl");
  lbl.append(h("div", "set-row-t", "Order sessions in a project"),
    h("div", "set-row-s", "By status keeps sessions that need you, then working ones, above idle and stopped ones. As you drag them keeps the order you set. Pinned sessions stay on top either way."));
  const sel = h("select", "set-select");
  sel.id = "session-sort";
  sel.setAttribute("aria-label", "Order sessions in a project");
  for (const o of SESSION_SORT_OPTS) { const op = h("option"); op.value = o.v; op.textContent = o.label; sel.appendChild(op); }
  sel.value = store.sessionSort;
  sel.addEventListener("change", () => { store.setSessionSort(sel.value); updateConfig({ sessionSort: sel.value }); });
  r.append(lbl, sel);
  return r;
}

const GUIDANCE_OPTS = [
  { v: "minimal", label: "Minimal" },
  { v: "full", label: "Full" },
  { v: "off", label: "Off" },
];
function guidancePanel() {
  const sec = section("Agent teamwork");
  const r = h("div", "set-row");
  const lbl = h("div", "set-row-lbl");
  lbl.append(h("div", "set-row-t", "Instructions for new agents"),
    h("div", "set-row-s", "Minimal: agents prefer their own messaging and use CliDeck as a fallback. Full: agents coordinate through CliDeck by default. Off: no instructions. Applies to sessions started, resumed or restarted afterwards."));
  guidanceSelect = h("select", "set-select");
  guidanceSelect.id = "agent-guidance";
  guidanceSelect.setAttribute("aria-label", "Instructions for new agents");
  for (const o of GUIDANCE_OPTS) { const op = h("option"); op.value = o.v; op.textContent = o.label; guidanceSelect.appendChild(op); }
  guidanceSelect.value = store.agentGuidance;
  guidanceSelect.addEventListener("change", () => { store.setAgentGuidance(guidanceSelect.value); updateConfig({ agentGuidance: guidanceSelect.value }); });
  r.append(lbl, guidanceSelect); sec.append(r);
  return sec;
}

function setCopyOnSelect(providerId, on) {
  const next = new Set(store.copyOnSelectProviders);
  if (on) next.add(providerId); else next.delete(providerId);
  const ids = [...next];
  store.setCopyOnSelectProviders(ids);
  updateConfig({ copyOnSelectProviders: ids });
}
function copyOnSelectPanel() {
  const shell = h("div", "set-agent-advanced");
  const button = h("button", "set-agent-advanced-toggle"); button.type = "button";
  const copy = h("span", "set-agent-advanced-copy"); copy.append(h("strong", null, "Copy on select"), h("small", null, "Optional · clipboard"));
  const chevron = h("span", "set-agent-advanced-chevron", '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m8 10 4 4 4-4"/></svg>');
  button.append(copy, chevron);
  const body = h("div", "set-agent-advanced-body");
  const note = h("div", "set-agent-args-note"); note.textContent = "Copies terminal text to the clipboard as soon as you select it. Claude Code already copies its own selections, so leave it off there to avoid double copies."; body.appendChild(note);
  const copying = new Set(store.copyOnSelectProviders);
  for (const provider of PROVIDER_LIST) {
    const row = h("div", "set-agent-arg-row");
    const label = h("div", "set-agent-arg-label");
    label.append(h("strong", null, esc(provider.label)), h("small", "mono", esc((AGENT_PRESETS[provider.id] || {}).command || provider.id)));
    const toggle = switchEl(copying.has(provider.id), (on) => setCopyOnSelect(provider.id, on));
    toggle.setAttribute("aria-label", "Copy on select for " + provider.label);
    copyOnSelectSwitches.set(provider.id, toggle);
    row.append(label, toggle); body.appendChild(row);
  }
  const paint = () => { body.hidden = !copyOnSelectOpen; button.classList.toggle("open", copyOnSelectOpen); button.setAttribute("aria-expanded", String(copyOnSelectOpen)); };
  button.addEventListener("click", () => { copyOnSelectOpen = !copyOnSelectOpen; paint(); });
  shell.append(button, body); paint(); return shell;
}

function healthChip(health) {
  if (health.state === "ok") { const c = h("div", "set-chip ok"); c.textContent = health.version ? "✓ " + trimVer(health.version) : "✓ ready"; return c; }
  if (health.state === "missing") { const w = h("div", "set-chip-wrap"); w.append(h("div", "set-chip miss", "not installed"), installBtn("Add", health.installCmd)); return w; }
  if (health.state === "outdated") { const w = h("div", "set-chip-wrap"); w.append(h("div", "set-chip old", "update — need " + health.minVersion + "+"), installBtn("Update", health.installCmd)); return w; }
  return h("div", "set-chip unknown", "checking…");
}
function trimVer(s) { const m = String(s).match(/\d+\.\d+\.\d+/); return m ? m[0] : String(s).slice(0, 24); }
function installBtn(label, installCmd) {
  const b = h("button", "set-install", label); b.type = "button"; b.disabled = !installCmd;
  if (installCmd) b.title = installCmd;
  b.addEventListener("click", () => showInstall(label, installCmd));
  return b;
}
function showInstall(label, installCmd) {
  if (!installCmd) return;
  // relies on the toast module lazily; import at call to avoid a cycle
  import("./toast.js").then(({ toast }) => toast.info({ id: "install", title: label + " agent", body: "Run this to install:\n\n`" + installCmd + "`", markdown: true, duration: 0 }));
}

function agentCard(c, i, avail) {
  const card = h("div", "set-card");
  const head = h("div", "set-card-head");
  const iconBtn = h("button", "set-card-ic"); iconBtn.type = "button"; iconBtn.title = "Change icon"; renderIconMark(iconBtn, commandIcon(c));
  iconBtn.addEventListener("click", (e) => { e.stopPropagation(); openIconMenu(iconBtn, i); });
  const name = h("input", "set-card-name"); name.value = c.label || ""; name.placeholder = "Agent name"; name.spellcheck = false;
  name.addEventListener("input", () => { cmds[i].label = name.value; scheduleSave(); });
  const on = switchEl(c.enabled !== false, (v) => { cmds[i].enabled = v; scheduleSave(); });
  const delSlot = h("div", "set-del-slot"); delSlot.appendChild(delBtn(i, delSlot));
  head.append(iconBtn, name, h("div", "set-card-on", "On"), on, delSlot);
  card.append(head);

  const cmd = h("input", "set-input mono"); cmd.value = c.command || ""; cmd.placeholder = "e.g. claude, codex, /bin/zsh"; cmd.spellcheck = false;
  cmd.addEventListener("input", () => { cmds[i].command = cmd.value; scheduleSave(); });
  card.append(labeled("Command", cmd));

  // Based on a built-in agent: CliDeck runs it as that agent (status, replies, hooks, resume) with this command.
  const base = baseProvider(c);
  const basedOn = h("select", "set-select");
  basedOn.setAttribute("aria-label", "Based on");
  const generic = h("option"); generic.value = ""; generic.textContent = "Generic CLI"; basedOn.appendChild(generic);
  for (const p of PROVIDER_LIST) { const op = h("option"); op.value = p.id; op.textContent = p.label; basedOn.appendChild(op); }
  basedOn.value = base ? base.id : "";
  basedOn.addEventListener("change", () => setBase(i, basedOn.value));
  card.append(labeled("Based on", basedOn));
  if (base && base.id !== "shell") {
    card.append(h("div", "set-hint", `Runs as ${base.label}: status, replies and resume work as for ${base.label}. Resume runs this command with ${base.label}'s own resume options.`));
  }

  // AI-agent + resume, for generic CLIs only: a built-in base brings its own.
  if (!base) card.append(toggleRow("AI agent", "Enables session-resume support.", !!c.isAgent, (v) => { cmds[i].isAgent = v; if (!v) { cmds[i].canResume = false; } scheduleSave(); renderBody(); }));
  if (!base && c.isAgent) {
    const resume = h("div", "set-resume");
    resume.append(toggleRow("Supports resume", "", !!c.canResume, (v) => { cmds[i].canResume = v; scheduleSave(); renderBody(); }));
    if (c.canResume) {
      const rc = h("input", "set-input mono"); rc.value = c.resumeCommand || ""; rc.placeholder = "e.g. claude --resume {{sessionId}}"; rc.spellcheck = false;
      rc.addEventListener("input", () => { cmds[i].resumeCommand = rc.value; scheduleSave(); });
      resume.append(labeled("Resume command — {{sessionId}} is substituted", rc));
      const sp = h("input", "set-input mono"); sp.value = c.sessionIdPattern || ""; sp.placeholder = "session-id regex (optional)"; sp.spellcheck = false;
      sp.addEventListener("input", () => { cmds[i].sessionIdPattern = sp.value; scheduleSave(); });
      resume.append(labeled("Session-id pattern", sp));
    }
    card.append(resume);
  }

  card.append(toggleRow("Copy on select", "Copies terminal text to the clipboard as soon as you select it.", !!c.copyOnSelect, (v) => { cmds[i].copyOnSelect = v; scheduleSave(); }));

  const env = h("textarea", "set-input mono set-env"); env.value = envText(c.env); env.rows = 2; env.spellcheck = false;
  env.placeholder = base && base.id === "claude-code" ? "CLAUDE_CONFIG_DIR=/home/you/.claude-work or CLAUDE_CODE_USE_VERTEX=1  (one KEY=value per line)"
    : base && base.id === "codex" ? "CODEX_HOME=/home/you/.codex-work  (a second account; one KEY=value per line)"
      : "KEY=value (one per line; invalid lines ignored)";
  env.addEventListener("input", () => { cmds[i].env = parseEnv(env.value); scheduleSave(); });
  card.append(labeled("Environment", env));

  const entry = avail && avail.commands.get(c.id);
  if (entry) card.append(commandHealth(entry));
  return card;
}
// The built-in agent a custom command is based on, or null for a generic CLI.
function baseProvider(c) { return c.providerId && PROVIDER_LIST.some((p) => p.id === c.providerId) ? providerOf(c.providerId) : null; }
function setBase(i, providerId) {
  const c = cmds[i];
  const iconFollows = !c.icon || c.icon === "terminal" || PROVIDER_LIST.some((p) => p.id === c.icon);
  if (providerId) {
    c.providerId = providerId;
    c.isAgent = providerId !== "shell";
    c.canResume = false; c.resumeCommand = null; c.sessionIdPattern = null;   // the base agent resumes natively
  } else {
    delete c.providerId;
  }
  if (iconFollows) c.icon = providerId || "terminal";
  renderBody(); saveNow();
}
function labeled(label, control) { const f = h("div", "set-field"); f.append(h("label", "set-field-l", label), control); return f; }
function commandHealth(entry) {
  const c = h("div", "set-card-health");
  if (entry.available === false) { c.className += " miss"; c.textContent = entry.error || "Not installed"; }
  else { c.className += " ok"; c.textContent = entry.version ? "✓ " + trimVer(entry.version) : "✓ found"; }
  return c;
}
function delBtn(i, slot) {
  const b = h("button", "set-del", CLOSE); b.type = "button"; b.title = "Remove agent"; b.setAttribute("aria-label", "Remove agent");
  b.addEventListener("click", () => {
    const confirm = h("div", "set-del-confirm");
    const q = h("button", "set-del-yes", "Delete?"); q.type = "button";
    const no = h("button", "set-del-no", "✕"); no.type = "button"; no.title = "Cancel";
    q.addEventListener("click", () => { cmds.splice(i, 1); renderBody(); saveNow(); });
    no.addEventListener("click", () => { slot.replaceChildren(delBtn(i, slot)); });
    confirm.append(q, no); slot.replaceChildren(confirm);
  });
  return b;
}

// icon menu — the 6 provider marks + a terminal glyph
function renderIconMark(iconBtn, icon) {
  iconBtn.replaceChildren();
  if (icon && PROVIDER_LIST.some((x) => x.id === icon)) iconBtn.appendChild(providerOf(icon).mark());
  else iconBtn.innerHTML = TERMINAL;
}
// icon picker — a menu.js popover (13c) hosting the 4-column icon grid, so it shares Escape / outside-click /
// scroll dismissal with every other menu instead of hand-rolling an outside-click-only listener.
let iconHandle = null;
let availabilityPending = false;   // an availability answer arrived while an agents-panel menu was open
function renderAfterMenu() { if (availabilityPending && overlay && cat === "agents") { availabilityPending = false; renderBody(); } }
function openIconMenu(anchor, i) {
  if (iconHandle) { iconHandle.close(); return; }   // toggle off on the same trigger
  const grid = h("div", "set-icon-menu");
  const pick = (icon) => { cmds[i].icon = icon; renderBody(); saveNow(); if (iconHandle) iconHandle.close(); };
  const defaultIcon = commandIcon({ ...cmds[i], icon: "terminal" });
  const term = h("button", "set-icon-cell"); renderIconMark(term, defaultIcon); term.type = "button"; term.title = defaultIcon === "terminal" ? "Terminal" : "Default (" + providerOf(defaultIcon).label + ")"; term.addEventListener("click", () => pick("terminal"));
  grid.append(term);
  for (const p of PROVIDER_LIST) { const cell = h("button", "set-icon-cell " + p.cls); cell.type = "button"; cell.title = p.label; cell.appendChild(p.mark()); cell.addEventListener("click", () => pick(p.id)); grid.append(cell); }
  iconHandle = openMenu(anchor, [{ render: () => grid }], { align: "start", className: "menu-form", returnFocus: anchor, onClose: () => { iconHandle = null; renderAfterMenu(); } });
}

// add-agent menu — the 6 presets (seed a custom command) + Custom (blank). Also a menu.js popover.
let addHandle = null;
function openAddMenu(anchor) {
  if (addHandle) { addHandle.close(); return; }   // toggle off
  const listEl = h("div", "set-add-menu");
  const item = (label, markEl, onPick) => { const b = h("button", "set-add-item"); b.type = "button"; const ic = h("span", "set-add-ic"); if (markEl) ic.appendChild(markEl); b.append(ic, h("span", null, label)); b.addEventListener("click", () => { onPick(); if (addHandle) addHandle.close(); }); return b; };
  for (const p of PROVIDER_LIST) listEl.append(item(p.label, p.mark(), () => addCommand(p.id)));
  listEl.append(h("div", "set-add-sep"));
  listEl.append(item("Custom", null, () => addCommand(null)));
  addHandle = openMenu(anchor, [{ render: () => listEl }], { align: "end", className: "menu-form", returnFocus: anchor, onClose: () => { addHandle = null; renderAfterMenu(); } });
}
function addCommand(presetId) {
  const p = presetId ? AGENT_PRESETS[presetId] : null;
  cmds.push({
    id: genId(),
    label: presetId ? providerOf(presetId).label : "",
    icon: presetId || "terminal",
    command: (p && p.command) || "",
    enabled: true, isAgent: presetId !== "shell" && !!presetId, canResume: false,
    env: {}, resumeCommand: null, sessionIdPattern: null,
    ...(presetId && { providerId: presetId }),
  });
  renderBody(); saveNow();
}

// ── save (500ms-debounced for typing, immediate for structural changes) ──────
function serialize() {
  return (cmds || []).map((c) => ({
    id: c.id, label: String(c.label || "").trim(), icon: c.icon || "terminal",
    command: String(c.command || "").trim(),
    ...(c.providerId ? { providerId: c.providerId } : {}),
    enabled: c.enabled !== false, isAgent: !!c.isAgent, canResume: !!(c.isAgent && c.canResume),
    copyOnSelect: !!c.copyOnSelect,
    env: c.env && typeof c.env === "object" ? c.env : {},
    resumeCommand: c.isAgent && c.canResume && c.resumeCommand ? String(c.resumeCommand) : null,
    sessionIdPattern: c.isAgent && c.canResume && c.sessionIdPattern ? String(c.sessionIdPattern) : null,
    // Dropping this would silently turn an agent-based command (e.g. a second Claude account) into a generic CLI.
    ...(baseProvider(c) && { providerId: c.providerId }),
  }));
}
function allValid(list) { return list.every((c) => c.label && c.command && /^[A-Za-z0-9_-]{1,100}$/.test(c.id)); }
// A hand-rolled debounce (not util.debounce) so teardown can FLUSH a pending edit before nulling cmds.
let saveTimer = null;
let cwdTimer = null, cwdDraft = null, hostsDraft = null;
const pendingPluginEdits = new Map();
function flushCwd() {
  clearTimeout(cwdTimer); cwdTimer = null;
  if (cwdDraft == null) return;
  const value = cwdDraft.trim(); cwdDraft = null;
  updateConfig({ defaultCwd: value });
}
function flushSettingsEdits() {
  flushSave(); flushAbout(); flushCwd(); flushHosts();
  for (const commit of [...pendingPluginEdits.values()]) commit();
}
async function prepareBackup() {
  flushSettingsEdits();
  if (unsaved) throw new Error("Finish or correct your CLI agent edits before continuing.");
  const waiting = new Set(quietSettingRequests);
  if (pluginBusy?.requestId) waiting.add(pluginBusy.requestId);
  if (!waiting.size) return;
  await new Promise((resolve, reject) => {
    const off = store.on("plugin:result", (result) => {
      if (!waiting.delete(result.requestId)) return;
      if (!result.success) { clearTimeout(timer); off(); reject(new Error(result.error || "A plugin setting could not be saved.")); }
      else if (!waiting.size) { clearTimeout(timer); off(); resolve(); }
    });
    const timer = setTimeout(() => { off(); reject(new Error("Plugin settings are still saving. Please try again.")); }, 8000);
  });
}

// A pending About me edit must reach the engine before the pane that holds it goes away — the same reason
// flushSave exists for command edits. Nothing to flush unless a field was actually touched.
function flushAbout() {
  if (aboutTimer == null) return;
  clearTimeout(aboutTimer); aboutTimer = null;
  sendAboutPatch();
}

// ONLY the fields this pane was asked to change. A blank one is still sent — clearing a field is a decision,
// and the engine reads blank as "drop it" — but a field nobody touched must not ride along, or this tab
// overwrites another tab's edit of it with a value nobody asked to change.
const ABOUT_CAPS = { name: ABOUT_NAME_MAX, notes: ABOUT_NOTES_MAX };
function sendAboutPatch() {
  const about = {};
  for (const key of Object.keys(aboutDirty)) {
    const value = String(aboutDirty[key] == null ? "" : aboutDirty[key]);
    about[key] = key in ABOUT_CAPS ? value.trim().slice(0, ABOUT_CAPS[key]) : value;
  }
  if (Object.keys(about).length) updateConfig({ about });
}

function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 500); }
function flushSave() { if (saveTimer != null) saveNow(); }   // persist a pending debounced edit BEFORE cmds is nulled
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  if (cmds == null) return;   // teardown raced the debounce — NEVER serialize a null cmds to [] (would wipe every command)
  const list = serialize();
  if (!allValid(list)) { unsaved = true; return; }   // an incomplete card — keep editing, don't reject the whole patch
  unsaved = false;
  updateConfig({ commands: list });
}

// ── Plugins ─────────────────────────────────────────────────────────────────
const PLUGIN_ICON = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6" height="6" rx="1.5"/><rect x="14" y="4" width="6" height="6" rx="1.5"/><rect x="4" y="14" width="6" height="6" rx="1.5"/><rect x="14" y="14" width="6" height="6" rx="1.5"/></svg>';
const BACK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M19 12H5m6-6-6 6 6 6"/></svg>';
const RELOAD = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/></svg>';
const OPEN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/></svg>';
const PREVIEW_PLAY = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m7 5 8 5-8 5z"/></svg>';
const PREVIEW_PAUSE = '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5.5" y="4.5" width="3" height="11" rx="1"/><rect x="11.5" y="4.5" width="3" height="11" rx="1"/></svg>';
let pluginPreview = null;

function previewOption(select, definition) {
  return (definition.options || []).find((option) => String(option.value) === String(select.value));
}
function previewUrl(plugin, source) {
  const path = String(source || "").trim();
  if (!path) return "";
  if (/^(?:https?:)?\/\//i.test(path) || path[0] === "/") return path;
  return "/plugins/" + encodeURIComponent(plugin.id) + "/" + path.replace(/^\.\//, "");
}
function paintPreviewButton(button, option, playing) {
  const name = String(option && option.label || "voice");
  button.classList.toggle("playing", playing);
  button.innerHTML = playing ? PREVIEW_PAUSE : PREVIEW_PLAY;
  button.setAttribute("aria-pressed", playing ? "true" : "false");
  button.setAttribute("aria-label", (playing ? "Pause " : "Play ") + name + " preview");
  button.title = (playing ? "Pause " : "Play ") + name + " preview";
}
function stopPluginPreview() {
  const active = pluginPreview; pluginPreview = null;
  if (!active) return;
  active.attempt++;
  try { active.audio.pause(); active.audio.removeAttribute("src"); active.audio.load(); } catch {}
  active.button.removeAttribute("aria-busy");
  paintPreviewButton(active.button, active.option, false);
}
function playPluginPreview(active) {
  const attempt = ++active.attempt;
  active.playing = true; active.button.setAttribute("aria-busy", "true");
  paintPreviewButton(active.button, active.option, true);
  try {
    Promise.resolve(active.audio.play()).then(() => {
      if (pluginPreview !== active || !active.playing) { active.audio.pause(); return; }
      if (active.attempt === attempt) active.button.removeAttribute("aria-busy");
    }).catch(() => { if (pluginPreview === active && active.attempt === attempt) active.failed(); });
  } catch { active.failed(); }
}
function togglePluginPreview(plugin, definition, select, button) {
  if (realtimeMediaOwner()) {
    import("./toast.js").then(({ toast }) => toast.info({ title: "Voice is active", body: "Pause your voice conversation before playing a sample." }));
    return;
  }
  if (pluginPreview && pluginPreview.button === button) {
    const active = pluginPreview;
    if (active.playing) {
      active.attempt++; active.playing = false; active.audio.pause(); button.removeAttribute("aria-busy");
      paintPreviewButton(button, active.option, false);
    } else playPluginPreview(active);
    return;
  }
  stopPluginPreview();
  const option = previewOption(select, definition), url = previewUrl(plugin, option && option.preview);
  if (!url) return;
  let audio;
  try { audio = new Audio(url); } catch { paintPreviewButton(button, option, false); return; }
  const active = { audio, button, option, attempt: 0, playing: false }; pluginPreview = active;
  const finish = () => { if (pluginPreview === active) stopPluginPreview(); };
  // A preview that cannot play must SAY so. The button paints itself back to Play either way, and on a
  // missing or unplayable file that is indistinguishable from a dead control — which is what a user reports
  // when one clip in a long voice list did not ship. Only the failure paths speak; a clip that simply
  // finished is its own confirmation.
  const failed = () => {
    if (pluginPreview !== active) return;
    finish();
    import("./toast.js").then(({ toast }) => toast.error({
      title: plugin.name || plugin.id,
      body: "Couldn't play the " + String(option && option.label || "voice") + " preview.",
    }));
  };
  audio.addEventListener("ended", finish, { once: true });
  audio.addEventListener("error", failed, { once: true });
  active.failed = failed; playPluginPreview(active);
}

function pluginById(id) { return store.plugins.find((plugin) => plugin.id === id) || null; }
function statusOf(plugin) {
  const client = pluginClientError(plugin.id);
  if (client) return { state: "failed", label: "client failed", error: client };
  const state = String(plugin.status || (plugin.enabled ? "loading" : "disabled"));
  return { state, label: ({ ready: "ready", disabled: "disabled", loading: "loading", failed: "failed", incompatible: "incompatible" })[state] || state, error: plugin.error || "" };
}
function pluginMark(plugin) {
  const mark = h("div", "plg-icon");
  const icon = String(plugin.icon || "").trim();
  if (isNamedIcon(icon)) mark.append(actionIcon(icon));      // a named mark ("mic", "send") is drawn, never spelled out
  else if (icon && icon.length <= 4 && !/[<>]/.test(icon)) mark.textContent = icon;
  else { mark.innerHTML = PLUGIN_ICON; mark.dataset.letter = String(plugin.name || plugin.id || "P").slice(0, 1).toUpperCase(); }
  return mark;
}
function actionButton(label, cls, icon, fn) {
  const button = h("button", cls || "plg-btn"); button.type = "button"; button.disabled = !store.connected || !!pluginBusy;
  if (icon) button.innerHTML = icon + "<span>" + esc(label) + "</span>"; else button.textContent = label;
  button.addEventListener("click", fn); return button;
}
function setPluginBusy(operation, requestId, pluginId) { pluginBusy = { operation, requestId, pluginId: pluginId || "" }; pluginNotice = null; renderBody(); }
function savePluginSetting(pluginId, key, value) {
  // Setting edits save quietly: replacing the whole detail form on each debounced keystroke would move focus.
  quietSettingRequests.add(updatePluginSettings(pluginId, { [key]: value }));
}
function onPluginResult(result) {
  if (result && result.requestId && quietSettingRequests.delete(result.requestId)) {
    if (!result.success) { pluginNotice = { ok: false, text: result.error || "The setting could not be saved." }; if (cat === "plugins") renderBody(); }
    return;
  }
  if (!result || !pluginBusy) return;
  const sameRequest = result.requestId && result.requestId === pluginBusy.requestId;
  const sameLegacyOperation = !result.requestId && result.operation === pluginBusy.operation;
  if (!sameRequest && !sameLegacyOperation) return;
  const operation = pluginBusy.operation; pluginBusy = null;
  if (result.success) {
    if (operation === "install" && result.pluginId) selectedPlugin = result.pluginId;
    if (operation === "remove") selectedPlugin = null;
    if (operation === "githubInstall" && result.pluginId) selectedPlugin = result.pluginId;
    pluginNotice = { ok: true, text: ({ githubInstall: "Plugin installed from GitHub and ready.", githubUpdate: "Plugin updated from GitHub.", install: "Plugin installed and ready.", remove: "Plugin removed.", setEnabled: "Plugin state updated.", settings: "Settings saved.", refresh: "Plugin folders refreshed.", openFolder: "Plugin folder opened." })[operation] || "Done." };
  } else pluginNotice = { ok: false, text: result.error || "The plugin operation failed." };
  if (cat === "plugins") renderBody();
}

function renderPlugins() {
  const selected = selectedPlugin && pluginById(selectedPlugin);
  if (selected) { renderPluginDetail(selected); return; }
  selectedPlugin = null;
  const hero = h("div", "plg-head");
  // Plugins that ship with CliDeck are always in the list (optional ones start off); the folder action is only
  // for a plugin someone downloaded, so it says so rather than reading like the way to get the shipped ones.
  const intro = h("div", "plg-intro"); intro.append(h("div", "plg-kicker", "Local extensions"), h("div", "plg-copy", "Plugins that come with CliDeck are already listed; turn on the ones you want. Downloaded plugins are added from their folder."));
  const install = actionButton("Add from folder", "plg-primary", "+", () => { pluginTrust = true; renderBody(); });
  install.title = "Add a plugin you downloaded, from its unpacked folder";
  hero.append(intro, install); els.body.append(hero);

  if (pluginTrust) {
    const trust = h("div", "plg-trust");
    const shield = h("div", "plg-trust-ic", PLUGIN_ICON);
    const copy = h("div", "plg-trust-copy"); copy.append(h("div", "plg-trust-title", "Add a downloaded plugin"), h("div", "plg-trust-sub", "Choose its unpacked folder, the one with clideck-plugin.json. Plugins run with your files and network access, like a command-line tool. CliDeck checks and copies the folder; it never runs an installer."));
    const acts = h("div", "plg-trust-actions");
    const choose = actionButton("Choose plugin folder", "plg-primary", FOLDER, () => openFolderPicker(store.defaultCwd || "/", (path) => setPluginBusy("install", installPlugin(path))));
    const cancel = h("button", "plg-quiet", "Cancel"); cancel.type = "button"; cancel.onclick = () => { pluginTrust = false; renderBody(); };
    acts.append(cancel, choose);
    const gh = h("form", "plg-github");
    const ghInput = h("input", "set-input mono"); ghInput.id = "plugin-github-source"; ghInput.placeholder = "owner/repo or owner/repo/path/to/plugin"; ghInput.spellcheck = false; ghInput.autocomplete = "off";
    ghInput.setAttribute("aria-label", "GitHub repository or plugin folder");
    const ghBtn = h("button", "plg-btn", "Install from GitHub"); ghBtn.type = "submit";
    gh.addEventListener("submit", (e) => { e.preventDefault(); if (ghInput.value.trim()) setPluginBusy("githubInstall", installPluginFromGithub(ghInput.value)); });
    gh.append(ghInput, ghBtn);
    trust.append(shield, copy, acts, gh); els.body.append(trust);
  }

  const tools = h("div", "plg-tools");
  const search = h("div", "plg-search"); search.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>';
  const input = h("input"); input.type = "search"; input.placeholder = "Search plugins"; input.value = pluginQuery; input.setAttribute("aria-label", "Search plugins"); search.append(input);
  const open = actionButton("Open folder", "plg-tool", OPEN, () => setPluginBusy("openFolder", openPluginFolder()));
  open.title = "Open CliDeck’s plugins folder";
  const refresh = actionButton("Refresh", "plg-tool", RELOAD, () => setPluginBusy("refresh", refreshPlugins()));
  tools.append(search, open, refresh); els.body.append(tools);
  if (pluginNotice) els.body.append(pluginNoticeEl());
  if (!store.connected) { els.body.append(stateCard("offline", "Engine offline", "Plugin management will return when CliDeck reconnects.")); return; }
  if (!store.pluginsLoaded) { els.body.append(pluginLoading()); return; }
  if (!store.plugins.length) { els.body.append(stateCard("empty", "No plugins installed", "Add a downloaded plugin from its folder, or copy one into CliDeck’s plugins folder and press Refresh.")); return; }
  const list = h("div", "plg-list"); for (const plugin of store.plugins) list.append(pluginRow(plugin));
  const noMatches = stateCard("empty", "No matching plugins", "Try a name, ID or capability."); noMatches.hidden = true;
  const filter = () => {
    pluginQuery = input.value; const query = pluginQuery.trim().toLowerCase(); let visible = 0;
    for (const row of list.children) { const show = !query || String(row.dataset.search || "").includes(query); row.hidden = !show; if (show) visible++; }
    list.hidden = visible === 0; noMatches.hidden = visible !== 0;
  };
  input.addEventListener("input", filter);
  els.body.append(list, noMatches); filter();
}

function pluginLoading() { const wrap = h("div", "plg-skeleton"); for (let i = 0; i < 3; i++) wrap.append(h("div", "plg-sk-row", '<i></i><span></span><b></b>')); return wrap; }
function stateCard(kind, title, text) { const state = h("div", "plg-state " + kind); state.append(h("div", "plg-state-ic", PLUGIN_ICON), h("div", "plg-state-title", title), h("div", "plg-state-sub", text)); return state; }
function pluginNoticeEl() { const notice = h("div", "plg-notice " + (pluginNotice.ok ? "ok" : "bad")); notice.setAttribute("role", pluginNotice.ok ? "status" : "alert"); notice.textContent = pluginNotice.text; return notice; }
function pluginRow(plugin) {
  const status = statusOf(plugin), row = h("div", "plg-row " + status.state);
  row.dataset.search = [plugin.name, plugin.id, plugin.description].map((value) => String(value || "").toLowerCase()).join("\0");
  const open = h("button", "plg-row-main"); open.type = "button"; open.setAttribute("aria-label", "Open " + plugin.name + " settings"); open.onclick = () => { selectedPlugin = plugin.id; pluginNotice = null; renderBody(); };
  const meta = h("div", "plg-meta");
  const line = h("div", "plg-name-line"); line.append(h("span", "plg-name", esc(plugin.name)), h("span", "plg-version", "v" + esc(plugin.version || "—")));
  meta.append(line, h("div", "plg-desc", esc(plugin.description || plugin.id)));
  open.append(pluginMark(plugin), meta);
  const right = h("div", "plg-row-right"); right.append(statusChip(status));
  const sw = switchEl(plugin.enabled !== false, (enabled) => { setPluginBusy("setEnabled", setPluginEnabled(plugin.id, enabled), plugin.id); });
  sw.disabled = !store.connected || !!pluginBusy || status.state === "incompatible"; sw.setAttribute("aria-label", (plugin.enabled ? "Disable " : "Enable ") + plugin.name);
  right.append(sw); row.append(open, right); return row;
}
function statusChip(status) { const chip = h("span", "plg-status " + status.state); if (status.state === "loading") chip.append(h("i", "plg-spinner")); chip.append(h("span", null, esc(status.label))); return chip; }

function renderPluginDetail(plugin) {
  const status = statusOf(plugin);
  const top = h("div", "plg-detail-head");
  const back = h("button", "plg-back", BACK); back.type = "button"; back.setAttribute("aria-label", "Back to plugins"); back.onclick = () => { selectedPlugin = null; pluginNotice = null; renderBody(); };
  const ident = h("div", "plg-detail-ident"); ident.append(pluginMark(plugin));
  const names = h("div"); names.append(h("div", "plg-detail-name", esc(plugin.name)), h("div", "plg-detail-id mono", esc(plugin.id) + " · v" + esc(plugin.version || "—")));
  ident.append(names); top.append(back, ident, statusChip(status)); els.body.append(top);
  if (plugin.description) els.body.append(h("p", "plg-detail-desc", esc(plugin.description)));
  if (pluginNotice) els.body.append(pluginNoticeEl());
  els.body.append(pluginSettingsActions(plugin));
  if (status.error) {
    const failure = h("div", "plg-failure"); failure.setAttribute("role", "alert"); failure.append(h("div", "plg-failure-title", status.state === "incompatible" ? "This plugin is incompatible" : "This plugin could not start"), h("div", "plg-failure-copy", esc(status.error)));
    els.body.append(failure);
  }
  const control = section("Plugin state");
  const sw = toggleRow("Enabled", plugin.source === "bundled" ? "Bundled with CliDeck; disabling removes its contributions." : "Stops the plugin and removes its actions, viewers and hotkeys.", plugin.enabled !== false, (enabled) => setPluginBusy("setEnabled", setPluginEnabled(plugin.id, enabled), plugin.id));
  const toggle = sw.querySelector(".set-switch"); if (toggle) toggle.disabled = !!pluginBusy || status.state === "incompatible" || !store.connected;
  control.append(sw); els.body.append(control);
  renderPluginSettingFields(plugin);
  if (Array.isArray(plugin.commands) && plugin.commands.length) {
    const commands = section("Agent commands");
    for (const command of plugin.commands) { const row = h("div", "plg-command"); row.append(h("code", null, "clideck " + esc(command.usage || (plugin.id + "/" + command.name))), h("span", null, esc(command.description))); commands.append(row); }
    els.body.append(commands);
  }
  const danger = section("Management");
  const githubSource = store.pluginSources[plugin.id];
  if (githubSource) {
    const from = h("div", "plg-source"); from.append(h("span", null, "Installed from GitHub: "), h("code", null, esc(githubSource)));
    danger.append(from);
  }
  const actions = h("div", "plg-manage"); actions.append(actionButton("Open plugins folder", "plg-btn", OPEN, () => setPluginBusy("openFolder", openPluginFolder())));
  if (githubSource && plugin.source === "user") {
    const update = actionButton("Update from GitHub", "plg-btn", RELOAD, () => setPluginBusy("githubUpdate", updatePluginFromGithub(plugin.id), plugin.id));
    update.disabled = !!pluginBusy || !store.connected; actions.append(update);
  }
  if (plugin.source === "user") {
    const remove = h("button", "plg-remove", "Remove plugin"); remove.type = "button"; remove.disabled = !!pluginBusy || !store.connected;
    remove.onclick = () => showRemoveConfirm(actions, plugin); actions.append(remove);
  } else actions.append(h("span", "plg-bundled", "Bundled plugin · cannot be removed"));
  danger.append(actions); els.body.append(danger);
}
// A plugin's own buttons on its card (placement "plugin.settings"), e.g. Configure → its workspace. Generic:
// any plugin may add them; they run with the active session's context and close Settings so the result shows.
let pluginActionSeq = 0;
function pluginSettingsActions(plugin) {
  const host = h("div", "plg-card-actions"); host.hidden = true;
  const seq = ++pluginActionSeq;
  resolveActions("plugin.settings", pluginActionContext("settings", "", { plugin: { id: plugin.id } })).then((actions) => {
    if (seq !== pluginActionSeq || !host.isConnected) return;
    const mine = actions.filter((action) => action.pluginId === plugin.id);
    host.hidden = !mine.length;
    host.replaceChildren(...mine.map((action, index) => {
      const button = h("button", index ? "plg-btn" : "plg-primary"); button.type = "button"; button.textContent = action.label;
      if (action.description) button.title = action.description;
      button.disabled = !store.connected;
      button.onclick = () => { close(); runAction(action, action.context); };
      return button;
    }));
  }).catch(() => {});
  return host;
}
function showRemoveConfirm(host, plugin) {
  const confirm = h("div", "plg-remove-confirm"); confirm.append(h("span", null, "Remove “" + esc(plugin.name) + "”?"));
  const cancel = h("button", "plg-quiet", "Cancel"); cancel.type = "button"; cancel.onclick = () => renderBody();
  const yes = h("button", "plg-remove", "Remove"); yes.type = "button"; yes.onclick = () => setPluginBusy("remove", removePlugin(plugin.id), plugin.id);
  confirm.append(cancel, yes); host.replaceChildren(confirm);
}
function renderPluginSettingFields(plugin) {
  if (!Array.isArray(plugin.settings) || !plugin.settings.length) return;
  const sec = section("Settings");
  const groups = new Map();
  for (const definition of plugin.settings) {
    if (!definition.group) { sec.append(pluginSetting(plugin, definition)); continue; }
    let group = groups.get(definition.group);
    if (!group) {
      group = h("details", "plg-setting-group");
      const key = plugin.id + ":" + definition.group;
      group.open = pluginSettingGroups.has(key);
      group.style.cssText = "border-top:1px solid var(--border);padding:14px 0 4px;margin-top:10px";
      const title = h("summary", ""); title.textContent = definition.group;
      title.style.cssText = "cursor:pointer;color:var(--dim);font-size:13px;font-weight:550;padding:4px 0 12px";
      group.append(title); group.addEventListener("toggle", () => { if (group.open) pluginSettingGroups.add(key); else pluginSettingGroups.delete(key); });
      groups.set(definition.group, group);
    }
    group.append(pluginSetting(plugin, definition));
  }
  for (const group of groups.values()) sec.append(group);
  els.body.append(sec);
}
function pluginSetting(plugin, definition) {
  const value = plugin.values && Object.hasOwn(plugin.values, definition.key) ? plugin.values[definition.key] : definition.default;
  const row = h("div", "plg-setting" + (definition.type === "textarea" ? " tall" : ""));
  const label = h("label", "plg-setting-label"); label.append(h("span", null, esc(definition.label)));
  if (definition.description) label.append(h("small", null, esc(definition.description)));
  const save = (next) => savePluginSetting(plugin.id, definition.key, next);
  let input;
  if (definition.type === "toggle") {
    input = switchEl(!!value, save); input.setAttribute("aria-label", definition.label); label.setAttribute("for", ""); row.append(label, input); return row;
  }
  if (definition.type === "shortcut") { label.setAttribute("for", ""); row.append(label, shortcutControl(plugin, definition, value, save)); return row; }
  if (definition.type === "textarea") { input = h("textarea", "set-input plg-textarea"); input.rows = 4; input.value = String(value == null ? "" : value); }
  else if (definition.type === "select" || definition.type === "dynamic-select") {
    input = h("select", "set-select plg-select"); for (const option of definition.options || []) { const op = h("option"); op.value = option.value; op.textContent = option.label; op.selected = option.value === value; input.append(op); } input.value = String(value == null ? "" : value);
  } else { input = h("input", "set-input" + (definition.type === "path" ? " mono" : "")); input.type = definition.type === "secret" ? "password" : definition.type === "number" ? "number" : definition.type === "color" ? "color" : "text"; if (definition.type !== "secret") input.value = String(value == null ? "" : value); if (definition.min != null) input.min = definition.min; if (definition.max != null) input.max = definition.max; }
  input.id = "plugin-setting-" + plugin.id + "-" + definition.key; label.setAttribute("for", input.id);
  if (definition.type === "secret") input.placeholder = plugin.configured && plugin.configured[definition.key] ? "Saved — type to replace" : "Not configured";
  const control = input; // wrappers add preview/browse chrome later; values always belong to the native control
  const commit = () => { let next = control.value; if (definition.type === "number") { next = Number(next); if (!Number.isFinite(next)) return; } if (definition.type === "secret" && !next) return; save(next); };
  if (["select", "dynamic-select", "number", "color"].includes(definition.type)) input.addEventListener("change", () => { stopPluginPreview(); commit(); });
  else {
    let timer = null;
    const flush = () => { clearTimeout(timer); pendingPluginEdits.delete(control); commit(); };
    input.addEventListener("input", () => { clearTimeout(timer); pendingPluginEdits.set(control, flush); timer = setTimeout(flush, 450); });
  }
  if (definition.type === "secret" && plugin.configured && plugin.configured[definition.key]) {
    const wrap = h("div", "plg-secret"); const clear = h("button", "plg-clear", "Clear saved secret"); clear.type = "button";
    clear.setAttribute("aria-label", "Clear " + definition.label); clear.onclick = () => { input.value = ""; input.placeholder = "Not configured"; clear.disabled = true; clear.textContent = "Cleared"; save(""); };
    wrap.append(input, clear); input = wrap;
  }
  if (definition.type === "path") {
    const wrap = h("div", "plg-path"); const browse = h("button", "set-browse", FOLDER); browse.type = "button"; browse.title = "Browse folders"; browse.setAttribute("aria-label", "Browse " + definition.label); browse.onclick = () => openFolderPicker(input.value || store.defaultCwd || "/", (path) => { input.value = path; save(path); }); wrap.append(input, browse); input = wrap;
  }
  if ((definition.type === "select" || definition.type === "dynamic-select") && (definition.options || []).some((option) => option.preview)) {
    const select = input, wrap = h("div", "plg-select-wrap");
    const preview = h("button", "plg-preview"); preview.type = "button";
    const refresh = () => { const option = previewOption(select, definition), available = !!(option && option.preview); preview.hidden = !available; if (available) paintPreviewButton(preview, option, false); };
    preview.addEventListener("click", () => togglePluginPreview(plugin, definition, select, preview));
    select.addEventListener("change", refresh); refresh(); wrap.append(select, preview); input = wrap;
  }
  row.append(label, input); return row;
}

function shortcutText(combo) {
  if (!combo) return "Not set";
  return String(combo).split("+").map((part) => {
    if (part === "Ctrl") return IS_MAC ? "⌘" : "Ctrl";
    if (part === "Alt") return IS_MAC ? "⌥" : "Alt";
    if (part === "Shift") return IS_MAC ? "⇧" : "Shift";
    return part.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Arrow/, "");
  }).join(IS_MAC ? "" : " + ");
}
function shortcutControl(plugin, definition, initial, save) {
  let value = String(initial || ""), recording = false;
  const wrap = h("div", "plg-shortcut");
  const record = h("button", "plg-shortcut-record"); record.type = "button"; record.dataset.hotkeyRecorder = "true";
  const keys = h("kbd", "plg-shortcut-keys"); const state = h("span", "plg-shortcut-state"); state.setAttribute("aria-live", "polite");
  const clear = h("button", "plg-shortcut-clear", CLOSE); clear.type = "button";
  const paint = (message = "", error = false) => {
    record.classList.toggle("recording", recording); record.setAttribute("aria-pressed", recording ? "true" : "false");
    record.setAttribute("aria-label", (recording ? "Press " : "Record ") + definition.label + " keyboard shortcut");
    record.title = recording ? "Press a shortcut · Escape to cancel" : "Record keyboard shortcut";
    keys.textContent = recording ? "Press keys…" : shortcutText(value); keys.classList.toggle("empty", !value && !recording);
    state.textContent = message; state.classList.toggle("error", error);
    clear.hidden = !value || recording;
  };
  record.addEventListener("click", () => { recording = !recording; paint(); });
  record.addEventListener("keydown", (event) => {
    if (!recording) return;
    event.preventDefault(); event.stopPropagation();
    if (event.code === "Escape") { recording = false; paint("Recording cancelled"); return; }
    if (/^(?:Control|Meta|Alt|Shift)(?:Left|Right)$/.test(event.code || "")) return;
    const hasModifier = event.ctrlKey || event.metaKey || event.altKey;
    // A bare FUNCTION key is allowed; anything else needs a modifier, or the shortcut would swallow ordinary
    // typing. The set and the spelling both come from hotkeys.js, which is what the dispatcher keys the
    // registry on — a recorder with its own idea of either would save a shortcut that never fires.
    if (!hasModifier && !isFunctionKey(hotkeyCodeFromEvent(event))) { paint("Add Control, Command, or Alt", true); return; }
    const next = hotkeyComboFromEvent(event), conflict = hotkeyConflict(next, plugin.id);
    if (conflict) { paint("Already used by " + conflict.pluginId, true); return; }
    value = next; recording = false; paint(); save(value);
  });
  clear.setAttribute("aria-label", "Clear " + definition.label + " keyboard shortcut"); clear.title = "Clear keyboard shortcut";
  clear.addEventListener("click", () => { value = ""; recording = false; paint("Shortcut cleared"); save(""); record.focus(); });
  record.append(keys); wrap.append(record, clear, state); paint(); return wrap;
}

// ── Notifications (reuses notify.js — single source of truth) ────────────────
function renderNotifications() {
  const prefs = getPrefs();
  const master = section("Delivery", "delivery");
  master.append(toggleRow("Notifications", "Pause or restore all automatic sounds and browser alerts.", !!prefs.enabled, (v) => setPref("enabled", v)));
  if (!prefs.enabled) master.append(h("div", "set-hint", "Delivery is paused. Your preferences below stay saved."));
  els.body.append(master);
  const sec = section("Idle & dispatch");
  const soundRow = toggleRow("Idle sound", "Beep when an agent finishes working.", !!prefs.sound, (v) => setPref("sound", v));
  sec.append(soundRow);
  sec.append(selectRow("Sound", SOUND_OPTS, "id", prefs.pick, (v) => setPref("pick", v), () => previewSound("sound")));
  sec.append(selectRow("Minimum work before alerting", MINWORK_OPTS, "v", prefs.minWorkSec, (v) => setPref("minWorkSec", Number(v))));
  sec.append(toggleRow(isDesktop() ? "Desktop alerts" : "Browser alerts", isDesktop() ? "A notification when CliDeck’s window isn’t in front." : "A desktop notification when the tab is hidden.", !!prefs.browser, (v) => { if (v) enableBrowser(); else setPref("browser", false); }));
  const perm = notifyPermission();
  if (perm === "denied") sec.append(h("div", "set-hint warn", "Notifications are blocked — enable them for this site in your browser settings."));
  else if (perm === "unsupported") sec.append(h("div", "set-hint", "This browser doesn't support notifications."));
  sec.append(toggleRow("Dispatch sound", "Cue when /ask sends work into a session.", !!prefs.dispatch, (v) => setPref("dispatch", v)));
  sec.append(selectRow("Dispatch sound", DISPATCH_OPTS, "id", prefs.dispatchPick, (v) => setPref("dispatchPick", v), () => previewSound("dispatch")));
  els.body.append(sec);
}
function selectRow(label, opts, keyField, cur, onChange, onPreview) {
  const r = h("div", "set-row");
  r.append(h("div", "set-row-lbl", label));
  const wrap = h("div", "set-sel-wrap");
  const sel = h("select", "set-select");
  for (const o of opts) { const op = h("option"); op.value = String(o[keyField]); op.textContent = o.label; if (String(o[keyField]) === String(cur)) op.selected = true; sel.appendChild(op); }
  sel.addEventListener("change", () => onChange(sel.value));
  wrap.append(sel);
  if (onPreview) { const prev = h("button", "set-prev", "▶"); prev.type = "button"; prev.title = "Preview"; prev.addEventListener("click", onPreview); wrap.append(prev); }
  r.append(wrap);
  return r;
}

// ── Appearance ──────────────────────────────────────────────────────────────
function renderAppearance() {
  const mode = section("App mode");
  const seg = h("div", "set-seg");
  for (const p of THEME_PREFS) {
    const b = h("button", "set-seg-b" + (themePref() === p ? " on" : "")); b.type = "button"; b.textContent = THEME_LABELS[p].split(" ")[0];
    b.addEventListener("click", () => { setThemePref(p); renderBody(); });
    seg.append(b);
  }
  mode.append(seg, h("div", "set-hint", "Auto follows your system. The active app mode picks the matching default terminal theme below."));
  els.body.append(mode);

  for (const m of ["dark", "light"]) {
    const sec = section(m === "dark" ? "Default dark-mode terminal theme" : "Default light-mode terminal theme");
    const curId = defaultThemeId(m);
    const big = h("div", "set-theme-big"); paintBig(big, curId);
    sec.append(big);
    const grid = h("div", "set-theme-grid");
    for (const t of allThemes().filter((x) => x.mode === m)) {
      const card = h("button", "set-theme-card" + (t.id === curId ? " sel" : "")); card.type = "button"; card.title = t.name; card.style.setProperty("--tc", t.accent);
      card.innerHTML = '<div class="set-theme-mini" style="background:' + t.theme.background + ';color:' + t.theme.foreground + '">' + previewHtml(t.theme) + '</div><div class="set-theme-name">' + esc(t.name) + "</div>";
      card.addEventListener("click", () => { setDefaultTheme(m, t.id); renderBody(); });
      grid.append(card);
    }
    sec.append(grid);
    els.body.append(sec);
  }
}
function paintBig(el, id) { const t = getTheme(id); el.innerHTML = '<div class="set-theme-preview" style="background:' + t.theme.background + ';color:' + t.theme.foreground + '">' + previewHtml(t.theme) + '</div><div class="set-theme-cur">Current: <b>' + esc(t.name) + "</b></div>"; }

// ── lifecycle ────────────────────────────────────────────────────────────────
function onKey(e) { if (e.key === "Escape") { if (isRestoreOpen()) return; const recorder = e.target && e.target.closest && e.target.closest("[data-hotkey-recorder]"); if ((recorder && recorder.getAttribute("aria-pressed") === "true") || isMenuOpen() || document.body.classList.contains("tour-active")) return; close(); } }   // an active recorder/sub-menu/tour owns Escape before Settings
function close() {
  if (!overlay) return;
  stopPluginPreview();
  flushSettingsEdits(); // Save drafts before their controls are removed.
  document.removeEventListener("keydown", onKey, true);
  offs.forEach((off) => off()); offs = [];
  closeMenu();   // close any open icon/add sub-menu popover
  const ov = overlay; overlay = null; els = null; cmds = null; unsaved = false; cat = "general"; providerSwitches.clear(); providerArgInputs.clear(); providerArgsOpen = false; copyOnSelectSwitches.clear(); copyOnSelectOpen = false; guidanceSelect = null;
  selectedPlugin = null; pluginQuery = ""; pluginTrust = false; pluginNotice = null; pluginBusy = null;
  quietSettingRequests.clear();
  aboutDirty = {};
  ov.classList.remove("show");
  setTimeout(() => ov.remove(), 160);
}

export function openPluginSettings(pluginId) {
  cat = "plugins"; selectedPlugin = String(pluginId || ""); pluginNotice = null;
  if (!overlay) openSettings(); else render();
}

function envText(env) { return Object.entries(env || {}).map(([k, v]) => k + "=" + (v == null ? "" : v)).join("\n"); }
function parseEnv(text) {
  const env = {};
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === "#") continue;
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;   // drop invalid lines (v1 settings.js:179-191)
    env[k] = line.slice(i + 1).trim();
  }
  return env;
}
