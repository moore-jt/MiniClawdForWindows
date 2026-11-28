import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Tolerant readers for the Claude Code configuration shown in the dashboard, plus the one writer
 * behind its plugin and skill switches. All of these files are Claude Code internals that can change shape, so every reader returns
 * whatever it could understand, never throws, and warns once per file when a file exists but
 * is not in the shape we expect. We never return `env` values (they commonly hold secrets).
 */
export type Source = 'user' | 'project' | 'plugin';

export interface PluginInfo {
  /** "name@marketplace" */
  id: string;
  /** In effect for the project: user, then shared project, then local project settings. */
  enabled: boolean;
  /** As set in the user (global) settings alone. */
  global: boolean;
  version?: string;
  scope?: string;
}
export interface SkillInfo {
  name: string;
  /** Folder name: what `skillOverrides` matches, whatever the frontmatter says. */
  key: string;
  source: Source;
  enabled: boolean;
  global: boolean;
}
export type Scope = 'project' | 'global';
export interface Toggle {
  kind: 'plugin' | 'skill';
  scope: Scope;
  /** Plugin ids or skill keys. */
  names: string[];
  on: boolean;
}
export interface McpInfo {
  name: string;
  source: Source;
  /** "stdio", "http", "sse", ... when the entry says. */
  transport?: string;
}
export interface ClaudeConfig {
  model?: string;
  permissionMode?: string;
  /** Hook event names configured in settings.json (e.g. Stop, Notification). */
  hookEvents: string[];
  plugins: PluginInfo[];
  skills: SkillInfo[];
  mcpServers: McpInfo[];
}

const warned = new Set<string>();
function warnOnce(file: string, why: string) {
  if (warned.has(file)) return;
  warned.add(file);
  console.warn(`[claudeConfig] ${file}: ${why}; that part of the dashboard shows n/a. The format may have changed.`);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Parses a JSON file. Returns undefined if it is missing, unreadable or not an object. */
function readJson(file: string): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined; // absent is normal
  }
  try {
    const j = JSON.parse(text);
    if (isObj(j)) return j;
    warnOnce(file, 'top level is not an object');
  } catch {
    warnOnce(file, 'not valid JSON');
  }
  return undefined;
}

/** `name:` from a SKILL.md's frontmatter, or null. */
export function skillNameFromMarkdown(text: string): string | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const n = m && /^name:\s*["']?([^\r\n"']+)["']?\s*$/m.exec(m[1]);
  return n ? n[1].trim() : null;
}

type Values = Record<string, unknown>;
type FoundSkill = Omit<SkillInfo, 'enabled' | 'global'>;
const SETTING = { plugin: 'enabledPlugins', skill: 'skillOverrides' } as const;

/** A plugin must be switched on (true or a version list); a skill is on unless it says "off". */
const isOn = (kind: Toggle['kind'], v: unknown) => (kind === 'plugin' ? v === true || Array.isArray(v) : v !== 'off');

const section = (settings: Values | undefined, kind: Toggle['kind']): Values => {
  const v = settings?.[SETTING[kind]];
  return isObj(v) ? v : {};
};

const userSettings = (home: string) => path.join(home, '.claude', 'settings.json');
const projectSettings = (dir: string, name: 'settings.json' | 'settings.local.json') => path.join(dir, '.claude', name);
/** In the home folder, the project's shared settings file is the user's own. */
const isHome = (dir: string, home: string) => path.relative(dir, home) === '';

function readSkills(dir: string, source: Source): FoundSkill[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: FoundSkill[] = [];
  for (const e of entries) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    try {
      const text = fs.readFileSync(path.join(dir, e.name, 'SKILL.md'), 'utf8');
      out.push({ name: skillNameFromMarkdown(text) ?? e.name, key: e.name, source });
    } catch { /* not a skill folder (e.g. "synced") */ }
  }
  return out;
}

function readMcp(file: string, source: Source, key = 'mcpServers'): McpInfo[] {
  const servers = readJson(file)?.[key];
  if (!isObj(servers)) return [];
  return Object.entries(servers).map(([name, v]) => ({
    name,
    source,
    transport: isObj(v) && typeof v.type === 'string' ? v.type : isObj(v) && typeof v.command === 'string' ? 'stdio' : undefined,
  }));
}

function readPlugins(claudeDir: string, user: Values, effective: Values): PluginInfo[] {
  const installed = readJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'))?.plugins;
  const byId = new Map<string, PluginInfo>();
  const state = (id: string) => ({ enabled: isOn('plugin', effective[id]), global: isOn('plugin', user[id]) });
  if (isObj(installed)) {
    for (const [id, installs] of Object.entries(installed)) {
      const first = Array.isArray(installs) ? installs.find(isObj) : undefined;
      byId.set(id, {
        id,
        ...state(id),
        version: typeof first?.version === 'string' ? first.version : undefined,
        scope: typeof first?.scope === 'string' ? first.scope : undefined,
      });
    }
  }
  // Enabled in settings but missing from the install list: still worth showing.
  for (const id of Object.keys(effective)) if (!byId.has(id)) byId.set(id, { id, ...state(id) });
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Reads the config relevant to a session. `cwd` is the folder the session started in (for project
 * settings, skills and .mcp.json); `home` is injectable for tests.
 */
export function readClaudeConfig(cwd?: string, home = os.homedir()): ClaudeConfig {
  const claudeDir = path.join(home, '.claude');
  const settings = readJson(userSettings(home)) ?? {};
  const shared = cwd && !isHome(cwd, home) ? readJson(projectSettings(cwd, 'settings.json')) : undefined;
  const local = cwd ? readJson(projectSettings(cwd, 'settings.local.json')) : undefined;
  // Claude Code merges both maps entry by entry across the three files.
  const merged = (kind: Toggle['kind']) => ({ ...section(settings, kind), ...section(shared, kind), ...section(local, kind) });

  const found = readSkills(path.join(claudeDir, 'skills'), 'user');
  const mcpServers = readMcp(path.join(home, '.claude.json'), 'user');
  if (cwd) {
    if (!isHome(cwd, home)) found.push(...readSkills(path.join(cwd, '.claude', 'skills'), 'project'));
    mcpServers.push(...readMcp(path.join(cwd, '.mcp.json'), 'project'));
  }
  const effective = merged('skill');
  const user = section(settings, 'skill');
  const skills = found.map((s) => ({ ...s, enabled: isOn('skill', effective[s.key]), global: isOn('skill', user[s.key]) }));

  return {
    model: typeof settings.model === 'string' ? settings.model : undefined,
    permissionMode: isObj(settings.permissions) && typeof settings.permissions.defaultMode === 'string' ? settings.permissions.defaultMode : undefined,
    hookEvents: isObj(settings.hooks) ? Object.keys(settings.hooks) : [],
    plugins: readPlugins(claudeDir, section(settings, 'plugin'), merged('plugin')),
    skills: skills.sort((a, b) => a.name.localeCompare(b.name)),
    mcpServers,
  };
}

/** Like readJson, but for a file we are about to rewrite: anything unexpected throws. */
function loadForWrite(file: string): { existed: boolean; json: Values } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { existed: false, json: {} };
    throw e;
  }
  let json: unknown;
  try {
    json = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${file} is not valid JSON; fix it first.`);
  }
  if (!isObj(json)) throw new Error(`${file} has an unexpected shape; not changing it.`);
  return { existed: true, json };
}

const backedUp = new Set<string>();

/**
 * Switches plugins or skills on or off in the user settings or the project's local settings,
 * touching no other key. A project entry that would only repeat the inherited value is removed.
 * `backupDir` receives a copy of each file before its first change in this run.
 */
export function writeToggle(t: Toggle, projectDir: string | undefined, backupDir: string, home = os.homedir()): void {
  if (t.scope === 'project' && !projectDir) throw new Error('The project folder is unknown.');
  let file = t.scope === 'global' ? userSettings(home) : projectSettings(projectDir!, 'settings.local.json');
  const { existed, json } = loadForWrite(file);
  const key = SETTING[t.kind];
  if (json[key] !== undefined && !isObj(json[key])) throw new Error(`${key} in ${file} has an unexpected shape; not changing it.`);
  const map: Values = { ...section(json, t.kind) };

  let inherited: Values = {};
  if (t.scope === 'project') {
    const user = section(loadForWrite(userSettings(home)).json, t.kind);
    const shared = isHome(projectDir!, home) ? {} : section(loadForWrite(projectSettings(projectDir!, 'settings.json')).json, t.kind);
    inherited = { ...user, ...shared };
  }

  // An absent plugin is not reliably off (a plugin can default to on), so only explicit values count.
  const already = (v: unknown) => (t.kind === 'skill' || v !== undefined) && isOn(t.kind, v) === t.on;
  for (const name of t.names) {
    if (already(map[name] ?? inherited[name])) continue; // keeps "name-only" and friends
    if (t.scope === 'project' && already(inherited[name])) delete map[name];
    else if (t.scope === 'global' && t.kind === 'skill' && t.on) delete map[name];
    else map[name] = t.kind === 'plugin' ? t.on : t.on ? 'on' : 'off';
  }

  if (JSON.stringify(map) === JSON.stringify(section(json, t.kind))) return;
  if (Object.keys(map).length) json[key] = map;
  else delete json[key];

  if (!existed) fs.mkdirSync(path.dirname(file), { recursive: true });
  else {
    file = fs.realpathSync(file); // replace a symlink's target, not the link
    if (!backedUp.has(file)) {
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(file, path.join(backupDir, `${file.replace(/[^\w.-]+/g, '_').slice(-100)}.${stamp}`));
      backedUp.add(file);
    }
  }
  const tmp = file + '.clawd-tmp';
  fs.writeFileSync(tmp, JSON.stringify(json, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
