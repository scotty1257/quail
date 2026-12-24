import { relative } from 'node:path';
import { loadCommands } from '../custom/commands';
import { hiddenSkills } from '../custom/skillcommand';
import { scanSkills } from '../custom/skills';
import { trustChanges } from '../settings';
import { surface } from '../util/surface';
import { displayText } from '../util/text';
import type { Check } from './check';

/**
 * The skills quail loads for `cwd`: how many from the user's folders, enabled plugins and the project's, the folders it skipped and
 * why, project skills waiting for /trust, and skills a built-in or custom command hides from being typed as `/name`.
 * Having no skills is fine; the line warns only about something to fix.
 */
export function skillsCheck(cwd: string, at = surface()): Check {
  const { skills, skipped, waiting } = scanSkills(cwd);
  // The names are the project's own words, so each is shown on one line, as plain text.
  const shown = (file: string) => {
    const rel = relative(cwd, file);
    return displayText(rel.startsWith('..') ? file : rel);
  };
  const project = skills.filter((s) => s.source === 'project').length;
  const plugin = skills.filter((s) => s.source === 'plugin').length;
  const user = skills.length - project - plugin;
  const counts = `${user} user, ${plugin ? `${plugin} plugin, ` : ''}${project} project`;
  const parts = [skills.length ? `${skills.length} loaded (${counts})` : 'none'];
  const fixes: string[] = [];
  if (skipped.length) {
    parts.push(`skipped ${skipped.map((s) => `${displayText(s.folder)} (${s.reason})`).join(', ')}`);
    fixes.push(`Fix the SKILL.md of ${skipped.map((s) => shown(s.file)).join(', ')}`);
  }
  if (waiting.length) {
    const one = waiting.length === 1;
    parts.push(`${waiting.map(shown).join(', ')} ${one ? 'waits' : 'wait'} for /trust`);
    const changed = trustChanges(cwd).filter((p) => /\/skills\//.test(p));
    if (changed.length) parts.push(`${changed.map(displayText).join(', ')} changed since /trust`);
    const how = at === 'terminal' ? '/trust (or `quail trust`)' : '/trust in a conversation there';
    fixes.push(`Read ${one ? 'it' : 'them'}, then run ${how} to load project skills`);
  }
  const hidden = hiddenSkills(skills, loadCommands(cwd));
  if (hidden.length) {
    const clash = hidden.map(
      ({ skill, by }) =>
        `/${skill.name} is hidden by the ${by === 'built-in' ? 'built-in' : 'custom command'} /${skill.name}`,
    );
    parts.push(clash.join(', '));
    const one = hidden.length === 1;
    const project = hidden.some((h) => h.skill.source === 'project');
    fixes.push(
      `Rename ${one ? 'that skill' : 'those skills'} (name: in SKILL.md) to type ${one ? 'it' : 'them'} as /name` +
        (project ? '; renaming a project skill needs /trust again' : ''),
    );
  }
  if (!fixes.length) return { name: 'Skills', status: 'ok', detail: parts[0] };
  return { name: 'Skills', status: 'warn', detail: parts.join('; '), fix: fixes.join('. ') };
}
