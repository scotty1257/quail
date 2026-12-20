import type {
  ExtensionPluginRow,
  ExtensionServerRow,
  ExtensionSkillRow,
  ExtensionsList,
} from '../src/engine/protocol/results';

/* Rows of the Extensions page's list (extensions.list), for the page's tests. */

/** A skill row with the fields a test does not care about filled in. */
export function skillRow(over: Partial<ExtensionSkillRow> = {}): ExtensionSkillRow {
  return {
    name: 'pdf',
    description: 'Read PDFs',
    origin: 'user',
    source: 'user',
    file: '~/.config/quail/skills/pdf/SKILL.md',
    enabled: true,
    active: true,
    editable: true,
    ...over,
  };
}

/** A server row. */
export function serverRow(over: Partial<ExtensionServerRow> = {}): ExtensionServerRow {
  return {
    name: 'github',
    origin: 'config',
    transport: 'stdio',
    summary: 'npx · 2 arguments',
    enabled: true,
    active: true,
    trust: false,
    envKeys: [],
    headerKeys: [],
    editable: true,
    ...over,
  };
}

/** A plugin row. */
export function pluginRow(over: Partial<ExtensionPluginRow> = {}): ExtensionPluginRow {
  return {
    id: 'superpowers@market',
    name: 'superpowers',
    description: 'Skills for working well',
    version: '1.0.0',
    enabled: false,
    counts: { skills: 2, commands: 1, agents: 0, servers: 0 },
    problems: [],
    ...over,
  };
}

/** A whole list: the operator's desktop view by default. */
export function extensionsList(over: Partial<ExtensionsList> = {}): ExtensionsList {
  return {
    skills: [skillRow()],
    servers: [serverRow()],
    plugins: [pluginRow()],
    skippedPlugins: [],
    canEdit: true,
    mcpAvailable: true,
    ...over,
  };
}
