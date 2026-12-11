import type { CustomCommand } from './commands';
import { descriptorFor } from './interaction/commands';
import type { Skill } from './skills';

/**
 * Running a skill yourself as `/<skill-name> [request]`. The typed line becomes one user message that carries the
 * skill's instructions, its folder and the request, the way a custom command expands into its prompt. Built-in
 * commands win a name clash, then custom commands, then skills.
 */

/** The slash word that runs a skill. */
export const skillSlashName = (skill: Skill): string => `/${skill.name}`;

/**
 * The message `/<skill-name> args` sends. The first line says which skill and what for, so the session's title reads
 * well; the folder is named because a skill's instructions refer to its bundled files by relative path.
 */
export function skillMessage(skill: Skill, args: string): string {
  return [
    args.trim() ? `Use the ${skill.name} skill for this: ${args}` : `Use the ${skill.name} skill.`,
    '',
    `Its instructions are below. Files they mention are in its folder, ${skill.dir}.`,
    '',
    `<skill name="${skill.name}" folder="${skill.dir}">`,
    skill.body,
    '</skill>',
  ].join('\n');
}

/** A skill that can't be typed as a slash command, and what takes its name. */
export interface HiddenSkill {
  skill: Skill;
  by: 'built-in' | 'command';
}

/** The skills whose `/name` a built-in command (or alias) or a custom command already takes, in the skills' order. */
export function hiddenSkills(skills: Skill[], commands: Pick<CustomCommand, 'name'>[]): HiddenSkill[] {
  const custom = new Set(commands.map((c) => c.name));
  const out: HiddenSkill[] = [];
  for (const skill of skills) {
    const name = skillSlashName(skill);
    if (descriptorFor(name)) out.push({ skill, by: 'built-in' });
    else if (custom.has(name)) out.push({ skill, by: 'command' });
  }
  return out;
}

/** The skills that `/name` runs: those no built-in or custom command hides. */
export function slashSkills(skills: Skill[], commands: Pick<CustomCommand, 'name'>[]): Skill[] {
  const hidden = new Set(hiddenSkills(skills, commands).map((h) => h.skill));
  return skills.filter((s) => !hidden.has(s));
}
