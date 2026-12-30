import { Button } from '@astryxdesign/core/Button';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { type ReactNode, useLayoutEffect, useRef } from 'react';
import type { SessionRow } from '../../../src/engine/protocol/results';
import { nameInOneLine } from '../../../src/util/text';
import { type Next, useFocusAfter, useFocusAfterRow } from '../focus';
import {
  ChatPlusIn,
  Code,
  DesignPencil,
  Folder,
  GitBranch,
  MultiBubble,
  Page,
  Pin,
  PinSlash,
  PinSolid,
  Trash,
  Xmark,
} from '../icons';
import type { Activities, ChatActivity } from '../live';
import type { Mode } from '../pickers';
import { ProjectEgg } from '../pixel/Egg';
import { cardTitle, cardWhen, type Project } from '../projects';
import { routePath } from '../router';
import { rowAction, rowSubjects } from '../rowname';
import { modeLabel } from '../sessions';
import { ActivityMark } from './ActivityMark';
import { Confirm, useConfirmedDelete } from './Confirm';
import { FolderPath } from './FolderPath';
import { usePending } from './page';
import { RowMore, SteadyRows, useRowMenu } from './RowMenu';

/* The cards of the Projects page: a folder opened in the app, or a repository cloned on the server. */

/** What a card can do with its project. The page does it and says what was refused; what is not given is not offered. */
export interface ProjectActs {
  /** Starts a conversation in the project. */
  open: (project: Project, mode: Mode) => Promise<void>;
  /** Pins the project before the others (true), or unpins it. */
  pin?: (project: Project, pinned: boolean) => void;
  /** Opens the dialog that chooses the project's egg. */
  customizeEgg?: (project: Project) => void;
  /** Reveal in Finder: the app's. */
  reveal?: (path: string) => void;
  /** Takes the folder off the list, at once: the folder itself stays. The app's. */
  forget?: (project: Project) => void;
  /** Deletes the clone from the server, once the card has asked. The web's. */
  remove?: (project: Project) => Promise<void>;
}

/** The modes that work in a project. */
const PROJECT_MODES = [
  { mode: 'code', label: 'Open in code mode', icon: Code },
  { mode: 'work', label: 'Open in work mode', icon: Page },
] as const;

/** "All 41 conversations", or without a number until there is one to say. */
const allLabel = (total: number) => (total > 1 ? `All ${total} conversations` : 'All conversations');

/**
 * A card's ⋯ menu, a right-click's too: a new conversation in the mode New conversation does not start, the project's
 * conversations on their own page, Reveal in Finder in the app, the pin, the egg, and last, after a rule, what takes the
 * project off the page.
 */
export function projectMenu(
  project: Project,
  o: { acts: ProjectActs; opening: boolean; onOpen: (mode: Mode) => void; onRemove: () => void },
): DropdownMenuOption[] {
  const { acts } = o;
  const { mode, path, total, loaded } = project;
  const isPinned = project.pinnedAt !== undefined;
  return [
    ...PROJECT_MODES.filter((other) => other.mode !== mode).map((other) => ({
      id: other.mode,
      label: other.label,
      icon: other.icon,
      isDisabled: o.opening,
      onClick: () => o.onOpen(other.mode),
    })),
    ...(loaded && total === 0
      ? []
      : [
          {
            id: 'all',
            label: allLabel(total),
            icon: MultiBubble,
            href: routePath({ page: 'sessions', folder: path }),
          },
        ]),
    ...(acts.reveal
      ? [{ id: 'reveal', label: 'Reveal in Finder', icon: Folder, onClick: () => acts.reveal?.(path) }]
      : []),
    ...(acts.pin
      ? [
          {
            id: 'pin',
            label: isPinned ? 'Unpin' : 'Pin to top',
            icon: isPinned ? PinSlash : Pin,
            onClick: () => acts.pin?.(project, !isPinned),
          },
        ]
      : []),
    ...(acts.customizeEgg
      ? [{ id: 'egg', label: 'Customize egg…', icon: DesignPencil, onClick: () => acts.customizeEgg?.(project) }]
      : []),
    { type: 'divider' },
    ...(acts.forget ? [{ id: 'forget', label: 'Forget', icon: Xmark, onClick: () => acts.forget?.(project) }] : []),
    ...(acts.remove
      ? [{ id: 'remove', label: 'Remove', icon: Trash, variant: 'destructive' as const, onClick: o.onRemove }]
      : []),
  ];
}

/** The branch and how many files changed, on one line: the branch gives way to the card's edge, and never the count. */
function GitLine({ git }: { git: NonNullable<Project['git']> }): ReactNode {
  const branch = git.branch === undefined ? 'detached' : nameInOneLine(git.branch);
  return (
    <span className="project-git">
      <GitBranch aria-hidden="true" />
      <span className="project-branch" title={branch}>
        {branch}
      </span>
      {git.changed > 0 && (
        <span className="project-changed">
          {' '}
          {git.changed} {git.changed === 1 ? 'file' : 'files'} changed
        </span>
      )}
    </span>
  );
}

/**
 * One conversation on a card: a link that opens it, with its mark and when it was last active. A newer one may push it
 * off its card while it has the focus, which `next` takes.
 */
function CardConversation({
  session,
  activity,
  now,
  next,
}: {
  session: SessionRow;
  activity?: ChatActivity;
  now: number;
  next: Next;
}): ReactNode {
  const link = useRef<HTMLAnchorElement>(null);
  useFocusAfter(link, next);
  const title = cardTitle(session);
  return (
    <li className="project-chat" data-unseen={activity === 'unseen' || undefined}>
      <a ref={link} className="row-title" href={`/c/${session.id}`}>
        <span className="project-chat-title" title={title}>
          {title}
        </span>{' '}
        {activity && <ActivityMark activity={activity} />}{' '}
        <span className="project-chat-when">{cardWhen(session.updated, now)}</span>
      </a>
    </li>
  );
}

const nothing = () => {};

/**
 * One project's card. It stands as soon as the list of projects is there, at the size it keeps: the line under the
 * name and the three conversations have their room from the start, so what the engine says fills it and moves nothing.
 */
export function ProjectCard({
  project,
  subject,
  activities,
  now,
  acts,
  last,
  startConfirming = false,
}: {
  project: Project;
  /** What its buttons say it is about: its name, with its path when another has the same (rowSubjects). */
  subject: string;
  activities: Activities;
  /** The time its conversations' days are worded for. */
  now: number;
  acts: ProjectActs;
  /** What takes the focus when the last card goes. */
  last?: Next;
  /** Lets a static render begin with the question open. */
  startConfirming?: boolean;
}): ReactNode {
  const card = useRef<HTMLLIElement>(null);
  useFocusAfterRow(card, last);
  const [opening, runOpen] = usePending();
  const open = (mode: Mode) => void runOpen(() => acts.open(project, mode));
  // The page says why a removal was refused, over the cards, and the question stays for another try.
  const removal = useConfirmedDelete(async () => acts.remove?.(project), nothing, nothing, startConfirming);
  // The question was asked from the menu, so Keep it gives the focus back to the menu's button.
  useLayoutEffect(() => {
    removal.askRef.current = card.current?.querySelector<HTMLButtonElement>('.project-more') ?? null;
  });
  // The last conversation on the card stands where one that was pushed off it stood.
  const lastOnCard: Next = () =>
    [...(card.current?.querySelectorAll<HTMLElement>('a.row-title') ?? [])].at(-1) ?? removal.askRef.current;
  const { name, path, mode, git, conversations, loaded } = project;
  const moreName = `More for ${subject}`;
  const items = () => projectMenu(project, { acts, opening, onOpen: open, onRemove: removal.ask });
  const { row, menu } = useRowMenu(moreName, items);
  return (
    <li ref={card} className="project-card" data-row="project" {...row}>
      <div className="project-head">
        {acts.customizeEgg ? (
          <button
            type="button"
            className="project-egg-button"
            data-aside=""
            title="Customize egg"
            aria-label={rowAction('Customize egg', subject)}
            onClick={() => acts.customizeEgg?.(project)}
          >
            <ProjectEgg of={project.key} look={project.egg} />
          </button>
        ) : (
          <ProjectEgg of={project.key} look={project.egg} />
        )}
        <div className="project-id">
          <h2 className="project-name">
            <span className="project-title" title={name}>
              {name}
            </span>
            {project.pinnedAt !== undefined && (
              <span className="project-pinned" title="Pinned">
                <span className="sr-only">, pinned</span>
                <PinSolid aria-hidden="true" />
              </span>
            )}
          </h2>
          {/* A clone is known by its name: where it lies on the server says nothing. */}
          {project.key === path && (
            <span className="project-path">
              <FolderPath path={path} />
            </span>
          )}
        </div>
        <RowMore className="project-more" label={moreName} items={items()} />
      </div>
      <div className="project-facts">
        <span className="session-mode" data-mode={mode}>
          {modeLabel(mode)}
        </span>
        {git && <GitLine git={git} />}
      </div>
      <div className="project-chats">
        {conversations.length > 0 && (
          // biome-ignore lint/a11y/noRedundantRoles: Safari drops a list's role once list-style is none.
          <ul role="list" aria-label={`Conversations in ${subject}`}>
            {conversations.map((s) => (
              <CardConversation key={s.id} session={s} activity={activities.get(s.id)} now={now} next={lastOnCard} />
            ))}
          </ul>
        )}
        {loaded && conversations.length === 0 && <p className="project-none">No conversations yet.</p>}
      </div>
      <div className="project-foot">
        {removal.confirming ? (
          <Confirm
            question="Remove the clone from the server?"
            action="Remove"
            doing="Removing…"
            subject={subject}
            confirm={removal}
          />
        ) : (
          <Button
            variant="secondary"
            icon={<Icon icon={ChatPlusIn} />}
            label={opening ? 'Opening…' : 'New conversation'}
            aria-label={rowAction(opening ? 'Opening…' : 'New conversation', subject)}
            isDisabled={opening}
            onClick={() => open(mode)}
          />
        )}
      </div>
      {menu}
    </li>
  );
}

/** The cards as they come, in as many columns as fit. They keep still while the menu of one is open (SteadyRows). */
export function ProjectCards({
  projects,
  activities,
  now = Date.now(),
  acts,
  last,
}: {
  projects: readonly Project[];
  activities: Activities;
  now?: number;
  acts: ProjectActs;
  last?: Next;
}): ReactNode {
  return (
    <SteadyRows rows={projects}>
      {(steady) => {
        const subjects = rowSubjects(steady.map(({ name, path }) => ({ name, more: nameInOneLine(path) })));
        return (
          // biome-ignore lint/a11y/noRedundantRoles: Safari drops a list's role once list-style is none.
          <ul className="project-cards" role="list">
            {steady.map((project, i) => (
              <ProjectCard
                key={project.key}
                project={project}
                subject={subjects[i]}
                activities={activities}
                now={now}
                acts={acts}
                last={last}
              />
            ))}
          </ul>
        );
      }}
    </SteadyRows>
  );
}
