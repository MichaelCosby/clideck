const {
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} = require('fs');
const { join, isAbsolute } = require('path');
const { ensurePrivateDataDir } = require('./private-data-dir');
const { isValidProfile, mergeProfile } = require('./user-profile');
const { isValidOnboarding, mergeOnboarding } = require('./onboarding');
const { AGENT_GUIDANCE_LEVELS } = require('./agent-session-guide');
const { isHostname } = require('./security');

// When a tab an agent opens comes to the front: whenever it is shown, the first time only, or never.
const TAB_SWITCH_MODES = Object.freeze(['always', 'first', 'never']);
const SESSION_SORT_MODES = Object.freeze(['status', 'manual']);

const STARTER_PROMPTS = Object.freeze([
  Object.freeze({
    id: 'starter-prompt-update-documentation',
    name: 'Update documentation',
    text: 'Our docs needs to be updated based on the latest diff changes. Please review the latest changes and udpate the docs accordingly. List the changes you did in concise points in your response. Thanks.',
  }),
  Object.freeze({
    id: 'starter-prompt-investigate-codebase',
    name: 'Investigate codebase',
    text: `Learn the codebase and investigate it for:
- Critical issues
- Serious logical issues
- Things you dont understand why they are there
- Redundent code
- Ugly workarounds / plasters / band-aids

list your fidings please.`,
  }),
  Object.freeze({
    id: 'starter-prompt-reviewer-findings',
    name: 'Reviewer findings',
    text: 'Here are the reviewer findings, if you find that any are valid and relevant, please fix with pure solutions, simple approaches, never apply workarounds / plasters.\nWhen finish, list what you fix and how:',
  }),
]);
const EMPTY_CONFIG = Object.freeze({
  prompts: Object.freeze([]),
  defaultCwd: '',
  commands: Object.freeze([]),
  projects: Object.freeze([]),
  providerArgs: Object.freeze({}),
});
const DEFAULT_CONFIG = Object.freeze({
  prompts: STARTER_PROMPTS,
  defaultCwd: '',
  commands: Object.freeze([]),
  projects: Object.freeze([]),
  providerArgs: Object.freeze({}),
});
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_CONFIG_KEYS = 100;
const MAX_PROMPTS = 500;
const MAX_PROMPT_BYTES = 64 * 1024;
const MAX_COMMANDS = 100;
const MAX_COMMAND_BYTES = 16 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_PROJECTS = 500;
const MAX_PROJECT_BYTES = 16 * 1024;
const MAX_PROVIDER_ARGS = 4096;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,99}$/;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonSize(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return Infinity;
  }
}

function isValidCommand(command) {
  if (!isObject(command) || jsonSize(command) > MAX_COMMAND_BYTES) return false;
  if (typeof command.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(command.id)) return false;
  if (typeof command.label !== 'string' || !command.label.trim() || command.label.length > 200) return false;
  if (typeof command.icon !== 'string' || command.icon.length > 200 || command.icon.includes('\0')) return false;
  if (typeof command.command !== 'string' || !command.command.trim()
    || command.command.length > 4096 || command.command.includes('\0')) return false;
  if (typeof command.enabled !== 'boolean' || typeof command.isAgent !== 'boolean'
    || typeof command.canResume !== 'boolean') return false;
  if (command.copyOnSelect !== undefined && typeof command.copyOnSelect !== 'boolean') return false;
  // Based on a built-in agent: launched and resumed through that provider with this command as the executable.
  if (command.providerId !== undefined
    && (typeof command.providerId !== 'string' || !require('./providers').getProvider(command.providerId))) return false;
  if (!isObject(command.env) || Object.keys(command.env).length > 100) return false;
  if (Object.entries(command.env).some(([key, value]) => !ENV_NAME.test(key)
    || typeof value !== 'string' || value.length > 4096 || value.includes('\0'))) return false;
  if (command.resumeCommand !== null
    && (typeof command.resumeCommand !== 'string' || command.resumeCommand.length > 4096
      || command.resumeCommand.includes('\0'))) return false;
  if (command.sessionIdPattern !== null
    && (typeof command.sessionIdPattern !== 'string' || command.sessionIdPattern.length > 1000
      || command.sessionIdPattern.includes('\0'))) return false;
  try {
    if (command.sessionIdPattern) new RegExp(command.sessionIdPattern, 'i');
  } catch {
    return false;
  }
  return true;
}

const GROUP_ID = /^[A-Za-z0-9_-]{1,100}$/;

// One level of grouping: a project may name the group it sits in; groups hold no paths or sessions.
function isValidProjectGroup(group) {
  return isObject(group)
    && jsonSize(group) <= MAX_PROJECT_BYTES
    && typeof group.id === 'string'
    && GROUP_ID.test(group.id)
    && typeof group.name === 'string'
    && group.name.trim().length > 0
    && group.name.length <= 200
    && !group.name.includes('\0')
    && typeof group.collapsed === 'boolean';
}

function isValidProject(project) {
  return isObject(project)
    && (project.groupId === undefined || (typeof project.groupId === 'string' && GROUP_ID.test(project.groupId)))
    && jsonSize(project) <= MAX_PROJECT_BYTES
    && typeof project.id === 'string'
    && /^[A-Za-z0-9_-]{1,100}$/.test(project.id)
    && typeof project.name === 'string'
    && project.name.trim().length > 0
    && project.name.length <= 200
    && !project.name.includes('\0')
    && typeof project.path === 'string'
    && project.path.length <= 4096
    && !project.path.includes('\0')
    && typeof project.color === 'string'
    && project.color.length <= 100
    && !project.color.includes('\0')
    && typeof project.collapsed === 'boolean';
}

function isValidProviderArgs(value) {
  return isObject(value)
    && Object.keys(value).length <= 100
    && Object.entries(value).every(([id, args]) => PROVIDER_ID.test(id)
      && typeof args === 'string'
      && args.length <= MAX_PROVIDER_ARGS
      && !/[\0\r\n]/.test(args));
}

function isValidConfigPatch(value) {
  if (!isObject(value)
    || Object.keys(value).length > MAX_CONFIG_KEYS
    || jsonSize(value) > MAX_CONFIG_BYTES) return false;
  if (value.defaultCwd !== undefined
    && (typeof value.defaultCwd !== 'string'
      || value.defaultCwd.length > 4096
      || value.defaultCwd.includes('\0'))) return false;
  if (value.prompts !== undefined
    && (!Array.isArray(value.prompts)
      || value.prompts.length > MAX_PROMPTS
      || value.prompts.some((prompt) => !isObject(prompt) || jsonSize(prompt) > MAX_PROMPT_BYTES))) {
    return false;
  }
  if (value.commands !== undefined
    && (!Array.isArray(value.commands)
      || value.commands.length > MAX_COMMANDS
      || value.commands.some((command) => !isValidCommand(command))
      || new Set(value.commands.map((command) => command.id)).size !== value.commands.length)) {
    return false;
  }
  if (value.projects !== undefined
    && (!Array.isArray(value.projects)
      || value.projects.length > MAX_PROJECTS
      || value.projects.some((project) => !isValidProject(project))
      || new Set(value.projects.map((project) => project.id)).size !== value.projects.length)) {
    return false;
  }
  if (value.projectGroups !== undefined
    && (!Array.isArray(value.projectGroups)
      || value.projectGroups.length > MAX_PROJECTS
      || value.projectGroups.some((group) => !isValidProjectGroup(group))
      || new Set(value.projectGroups.map((group) => group.id)).size !== value.projectGroups.length)) {
    return false;
  }
  if (value.providerArgs !== undefined && !isValidProviderArgs(value.providerArgs)) return false;
  if (value.copyOnSelectProviders !== undefined
    && (!Array.isArray(value.copyOnSelectProviders)
      || value.copyOnSelectProviders.length > 100
      || value.copyOnSelectProviders.some((id) => typeof id !== 'string' || !PROVIDER_ID.test(id)))) {
    return false;
  }
  if (value.pinnedSessions !== undefined
    && (!Array.isArray(value.pinnedSessions) || value.pinnedSessions.length > MAX_PROJECTS
      || value.pinnedSessions.some((id) => typeof id !== 'string' || !id || id.length > 200))) {
    return false;
  }
  if (value.pluginSources !== undefined
    && (!isObject(value.pluginSources) || Object.keys(value.pluginSources).length > 200
      || Object.entries(value.pluginSources).some(([id, source]) => !/^[a-z][a-z0-9-]{0,62}$/.test(id)
        || typeof source !== 'string' || !source || source.length > 500 || source.includes('\0')))) {
    return false;
  }
  if (value.allowedHosts !== undefined
    && (!Array.isArray(value.allowedHosts) || value.allowedHosts.length > 50
      || !value.allowedHosts.every(isHostname))) return false;
  if (value.agentGuidance !== undefined && !AGENT_GUIDANCE_LEVELS.includes(value.agentGuidance)) return false;
  if (value.switchToAgentTabs !== undefined && !TAB_SWITCH_MODES.includes(value.switchToAgentTabs)) return false;
  if (value.sessionSort !== undefined && !SESSION_SORT_MODES.includes(value.sessionSort)) return false;
  if (value.historyPrompts !== undefined
    && (!Number.isInteger(value.historyPrompts) || value.historyPrompts < 0 || value.historyPrompts > 20)) return false;
  if (value.archive !== undefined && (!isObject(value.archive)
    || typeof value.archive.enabled !== 'boolean'
    || typeof value.archive.directory !== 'string'
    || value.archive.directory.length > 4096
    || /[\0\r\n]/.test(value.archive.directory)
    || (value.archive.directory !== '' && !isAbsolute(value.archive.directory))
    || (value.archive.enabled && !value.archive.directory.trim()))) return false;
  if (value.about !== undefined && !isValidProfile(value.about)) return false;
  if (value.onboarding !== undefined && !isValidOnboarding(value.onboarding)) return false;
  return true;
}

class ConfigStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    if (!this.dataDir) throw new Error('ConfigStore requires a dataDir.');
    this.path = join(this.dataDir, 'config.json');
    const freshInstall = options.freshInstall ?? !existsSync(this.dataDir);
    ensurePrivateDataDir(this.dataDir);
    this.document = this.load();
    if (freshInstall && !existsSync(this.path)) {
      this.update({ onboarding: { completed: false, seenTips: [] } });
    }
  }

  load() {
    if (!existsSync(this.path)) return clone(DEFAULT_CONFIG);
    try {
      const value = JSON.parse(readFileSync(this.path, 'utf8'));
      // An older engine stores this key unchecked, and one bad name must not discard every other setting.
      if (isObject(value) && value.allowedHosts !== undefined && !isValidConfigPatch({ allowedHosts: value.allowedHosts })) {
        console.warn(`Ignoring invalid allowedHosts in ${this.path}.`);
        delete value.allowedHosts;
      }
      if (!isValidConfigPatch(value)) return clone(EMPTY_CONFIG);
      const document = { ...clone(EMPTY_CONFIG), ...value };
      return jsonSize(document) <= MAX_CONFIG_BYTES ? document : clone(EMPTY_CONFIG);
    } catch {
      return clone(EMPTY_CONFIG);
    }
  }

  get() {
    return clone(this.document);
  }

  update(patch) {
    if (!isValidConfigPatch(patch)) {
      const error = new Error('Invalid config update.');
      error.code = 'invalid_config';
      throw error;
    }
    const document = { ...this.document, ...clone(patch) };
    if (patch.about !== undefined) document.about = mergeProfile(this.document.about, patch.about);
    if (patch.onboarding !== undefined) {
      document.onboarding = mergeOnboarding(this.document.onboarding, patch.onboarding);
    }
    return this.replace(document);
  }

  replace(document) {
    if (!isValidConfigPatch(document)) {
      const error = new Error('Config exceeds the size limit.');
      error.code = 'config_too_large';
      throw error;
    }
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`);
    renameSync(temporary, this.path);
    this.document = clone(document);
    return this.get();
  }
}

module.exports = {
  ConfigStore,
  DEFAULT_CONFIG,
  STARTER_PROMPTS,
  MAX_CONFIG_BYTES,
  isValidCommand,
  isValidProject,
  isValidProjectGroup,
  isValidConfigPatch,
};
