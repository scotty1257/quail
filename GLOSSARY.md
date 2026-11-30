# Glossary

**Task success**: whether a code-mode change does what was asked, judged by the task's hidden check (its tests pass,
or the behaviour matches the request). What "coding ability" means.

**Diff quality**: how good the produced diff is apart from passing: minimal, no stray edits, the project's
conventions followed, lint and types clean, tests added when behaviour changes, no dead code or debug leftovers.
What "code quality" means.

**Lever**: one change to the harness (a prompt, tool, context source, edit format, check loop or escalation rule)
made to raise task success or diff quality. Changes to model weights are not levers.
