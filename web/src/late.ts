import type { Method } from '../../src/engine/protocol/intents';

/*
 * What becomes of a request the page made while there was no engine to ask. The connection holds it for the next
 * socket (Connection.ask), which can come a second later or when the laptop is opened the next morning. By then the
 * owner may have done something else on another device, which a change that comes late must not undo.
 */

/** A change that goes within HOLDS_MS of the press or not at all, as it could then undo or hit something newer. */
export interface Press {
  /** What Quail did not do, after "so Quail did not". */
  notDone: string;
  /** What the owner does to have it after all, before "if you still want to". */
  again: string;
}

/** Whether a request may go late (LATE). */
export type Lateness =
  /** It changes nothing, so it goes whenever there is an engine again. The only kind that waits for a sign-in too. */
  | 'reads'
  /** It changes something, and does no harm however late it goes. */
  | 'safe'
  /** It says itself what it is for (a turn, an approval, the words it replaces), and does nothing else late. */
  | 'own'
  | Press;

/**
 * How long after the press a change may still go out, in ms of the clock: a timer stands still while the machine
 * sleeps. Within it a newer change made on another device can still be undone, as when both are online.
 */
export const HOLDS_MS = 60_000;

/**
 * Whether what was `asked` (Date.now) at that time has waited too long. A clock that was set back since says nothing of
 * how long it was, so a difference that large either way counts.
 */
export const isLate = (asked: number): boolean => Math.abs(Date.now() - asked) > HOLDS_MS;

const press = (notDone: string, again: string): Press => ({ notDone, again });

/** Every method the page can ask for, and whether it may go late. A new one goes in here (the compiler asks for it). */
export const LATE = {
  // Conversations. A new one starts, or a saved one opens as it is.
  'session.open': 'safe',
  'session.snapshot': 'reads',
  'session.share': 'reads',
  'session.close': press('close the conversation', 'Close it again'),
  'session.diff': 'reads',
  'session.context': 'reads',
  // It names a message by its number, and takes along all that came after it: those sent from the phone too.
  'session.revise': press('change the conversation', 'Do it again'),
  // The page shows it above the box as not sent yet, until it goes (Connection.unsure).
  'turn.submit': 'own',
  // It names its turn, and stops no other but the one that carries that work on, in its first 5 seconds. One that names
  // none is for a command: see pressOf.
  'turn.interrupt': 'own',
  // Auto on, an hour late, would let commands run that nobody is there to ask about.
  'session.setAuto': press('change auto mode', 'Change it again'),
  'queue.recall': press('take the message out of the queue', 'Do it again'),
  'queue.send': press('send the queued message', 'Press Send again'),
  // It names its approval or question, which is answered once. So does an answer to a command's question.
  'decision.answer': 'own',
  'prompt.answer': 'own',
  'command.list': 'reads',
  // /clear, /model, /plan and the like, typed or pressed. What was typed goes back in the box.
  'command.invoke': press('run the command', 'Do it again'),
  // It names the copy the engine asked for.
  'copy.done': 'own',
  'session.attach': 'reads',
  'request.outcome': 'reads',
  'session.live': 'reads',
  'image.read': 'reads',

  // Saved conversations.
  'sessions.list': 'reads',
  'sessions.inspect': 'reads',
  'sessions.rename': press('rename the conversation', 'Rename it again'),
  'sessions.pin': press('pin or unpin the conversation', 'Do it again'),
  // Late, it could take the mark off a newer reply that this page has not shown.
  'sessions.seen': press('note that you have seen the reply', 'Open the conversation again'),
  // The conversation may have been continued on another device by then.
  'sessions.delete': press('go on with the delete', 'Press Delete again'),

  // Memory, todos and settings.
  'memory.list': 'reads',
  // A new fact replaces the one it contradicts, which may be the newer of the two.
  'memory.add': press('add the fact', 'Add it again'),
  // It says which words it replaces (`was`), and is refused when the fact says something else by then. See pressOf.
  'memory.edit': 'own',
  'memory.forget': press('forget the fact', 'Press Forget again'),
  'memory.restore': press('bring the fact back', 'Do it again'),
  // The last change by then may be another one.
  'memory.undo': press('undo the last change', 'Press Undo last change again'),
  'memory.history': 'reads',
  'memory.people': 'reads',
  // It writes the profile anew from the facts there are when it runs.
  'memory.profile': 'safe',
  'episodes.list': 'reads',
  'todos.set': press('change the todo', 'Press its box again'),
  'config.fields': 'reads',
  'config.set': press('change the setting', 'Change it again'),
  'thinking.get': 'reads',
  'thinking.set': press('change the thinking level', 'Pick it again'),
  'tune.get': 'reads',
  'tune.set': press('change the value', 'Change it again'),
  // It stops what the model is saying by then.
  'tune.reload': press('reload the model', 'Press Reload model again'),
  // The scheduled questions. A run asks its model there and then.
  'schedules.list': 'reads',
  'schedules.add': press('add the question', 'Press Add again'),
  'schedules.run': press('start the question', 'Press Run now again'),
  'schedules.remove': press('remove the question', 'Press Remove again'),
  // The Money page. An upload changes no record, and the engine keeps it for minutes only.
  'money.overview': 'reads',
  'money.transactions': 'reads',
  'money.edit': press('change the transactions', 'Change them again'),
  'money.unpair': press('split the transfer', 'Do it again'),
  'money.pair': press('pair the two again', 'Do it again'),
  'money.account.save': press('save the account', 'Press Save again'),
  'money.account.remove': press('remove the account', 'Press Remove again'),
  'money.balance': press('save the balance', 'Press Save again'),
  'money.budget': press('save the budget', 'Press Save again'),
  'money.holding.save': press('save the holding', 'Press Save again'),
  'money.holding.remove': press('remove the holding', 'Press Remove again'),
  'money.rules': 'reads',
  'money.rule.remove': press('remove the rule', 'Press Remove again'),
  'money.upload': 'reads',
  'money.preview': 'reads',
  'money.import': press('import the statement', 'Press Import again'),
  'money.imports': 'reads',
  'money.undo': press('undo the import', 'Press Undo again'),
  'money.suggest': press('suggest categories', 'Do it again'),
  'money.layout': press('save the layout', 'Change it again'),
  'doctor.run': 'reads',
  'stats.get': 'reads',
  'models.list': 'reads',
  // What the owner needed the memory for may be over by then.
  'models.unload': press('unload the model', 'Press Unload again'),
  'files.complete': 'reads',

  // Projects. A clone makes a new folder, and is refused when there is one of that name.
  'projects.list': 'reads',
  'projects.clone': 'safe',
  'projects.remove': press('remove the project', 'Press Remove again'),
  'projects.glance': 'reads',
  'projects.pin': press('pin or unpin the project', 'Do it again'),
  'projects.egg': press('save the egg', 'Press Save again'),

  // Extensions.
  'extensions.list': 'reads',
  'extensions.get': 'reads',
  'extensions.skill.save': press('save the skill', 'Press Save again'),
  'extensions.skill.delete': press('delete the skill', 'Press Delete again'),
  'extensions.mcp.save': press('save the server', 'Press Save again'),
  'extensions.mcp.remove': press('remove the server', 'Press Remove again'),
  'extensions.enable': press('change the switch', 'Press it again'),
  // It ends the calls that run on them.
  'extensions.restart': press('restart the servers', 'Press Restart servers again'),

  // The 3D viewer and the mockups: every page that shows the conversation shares one view, selection and pick. The
  // two pictures answer a request of the engine's by its id, and are refused once it waits no more.
  'viewer.mesh': 'reads',
  'viewer.snapshot': 'own',
  'viewer.camera': press('turn the 3D part', 'Turn it again'),
  'viewer.clip': press('cut the 3D part', 'Do it again'),
  'viewer.select': press('select that on the 3D part', 'Select it again'),
  'viewer.flag': press('change the flag', 'Do it again'),
  'mockup.html': 'reads',
  'mockup.picture': 'own',
  'mockup.open': press('open the mockup', 'Open it again'),
  'mockup.pick': press('take your pick', 'Press Use this again'),
  'mockup.point': press('take the element you pointed at', 'Point at it again'),
  'mockup.keep': press('save the mockup', 'Press Save again'),

  // The assistant that works by itself. What answers a card or a question names it, and the engine refuses it when that
  // one was answered, ran out or reads otherwise by then.
  'assistant.get': 'reads',
  'assistant.receipts': 'reads',
  'assistant.answer': 'own',
  'assistant.reply': 'own',
  'assistant.takeBack': 'own',
  'assistant.settle': 'own',
  // The owner wanted it out now, and may have stopped it on another device since.
  'assistant.sendNow': press('send it now', 'Press Send now again'),
  'assistant.again': press('ask again', 'Do it again'),
  // These three only ever have quail do less by itself.
  'assistant.wrong': 'safe',
  'assistant.notNow': 'safe',
  'assistant.end': 'safe',
  // Each could undo the other, pressed on another device since.
  'assistant.pause': press('pause the assistant', 'Press Pause again'),
  'assistant.resume': press('start the assistant again', 'Press Resume again'),
  // Late, it would count the take-backs from then on, and so pass over those made on another device meanwhile.
  'assistant.goOn': press('note that it should go on', 'Press Go on again'),
  // What widens what quail may do goes while the owner is there, or not at all.
  'assistant.allow': press('allow it', 'Allow it again'),
  'assistant.renew': press('keep it', 'Press Keep again'),
  'assistant.setUp': press('set this up', 'Answer again'),
  'assistant.mailSetup': press('set up mail', 'Press Connect again'),
  'assistant.phone': press('set up your phone', 'Press it again'),
  // A question from macOS with nobody there to answer it.
  'assistant.permission': press('ask macOS', 'Press Allow again'),
  'assistant.refresh': 'reads',
  // What quail said by itself. Each names its line, its wish or its word, and the engine refuses one that is over.
  'assistant.nudge.react': 'safe',
  'assistant.nudge.draft': press('draft an answer', 'Press Draft again'),
  'assistant.want.add': 'own',
  'assistant.want.end': 'safe',
  'assistant.tone.set': 'own',
  'assistant.tone.end': 'safe',
  'assistant.digest': 'safe',

  // Pictures drawn on the Mac. A drawing takes it a minute or more, which nobody may want by then.
  'pictures.list': 'reads',
  'pictures.read': 'reads',
  'pictures.draw': press('draw the picture', 'Press Draw again'),
  'pictures.again': press('draw the picture again', 'Press Draw again'),
  // It names its drawing.
  'pictures.stop': 'own',
  'pictures.remove': press('delete the picture', 'Press Delete again'),

  // Speech to words and back: nothing of it is kept.
  'voice.transcribe.start': 'reads',
  'voice.transcribe.append': 'reads',
  'voice.transcribe.finish': 'reads',
  'voice.transcribe.cancel': 'reads',
  'voice.synthesize': 'reads',
} as const satisfies Record<Method, Lateness>;

/** A Stop that names no turn is for a command (/compact), and would stop whichever command runs by then. */
const STOP_COMMAND = press('stop the command', 'Press Stop again');
/** An edit without `was` replaces whatever the fact says by then. */
const EDIT_ANY = press('change the fact', 'Change it again');

/** The press a request is, when it may go within HOLDS_MS only. */
export function pressOf(method: Method, params: unknown): Press | undefined {
  const how: Lateness = LATE[method];
  if (typeof how === 'object') return how;
  const { turnId, was } = (params ?? {}) as { turnId?: unknown; was?: unknown };
  if (method === 'turn.interrupt' && typeof turnId !== 'string') return STOP_COMMAND;
  return method === 'memory.edit' && typeof was !== 'string' ? EDIT_ANY : undefined;
}

/**
 * What starts work, and what the page calls it when it is not sent. It would run under what the owner changed before it
 * (auto mode off, plan mode, an edit), so when such a change came too late, this does not go either.
 */
const STARTS_WORK: Partial<Record<Method, string>> = {
  'turn.submit': 'Your message was not sent',
  'command.invoke': 'Your command was not run',
  'queue.send': 'The queued message was not sent',
  'session.revise': 'The conversation was not changed',
};

/** The changes to a conversation that no work in it depends on: its name, or how something in it is shown. */
const APART_FROM_WORK: ReadonlySet<Method> = new Set([
  'sessions.rename',
  'sessions.pin',
  'sessions.seen',
  'viewer.camera',
  'viewer.clip',
  'mockup.open',
  'mockup.keep',
]);

/** Whether what starts work stays back when this change before it came too late. */
export const holdsWork = (method: Method): boolean => !APART_FROM_WORK.has(method);

/** Why a request that starts work may not go after the press that came too late, or undefined when it may. */
export function heldBackText(method: Method, { notDone }: Press): string | undefined {
  const held = STARTS_WORK[method];
  if (!held) return undefined;
  return `The connection was away for more than a minute, so Quail did not ${notDone}. ${held} either, because it came after that. Do both again if you still want to.`;
}

/** What the page says of a press that HOLDS_MS kept from going out. */
export function tooLateText({ notDone, again }: Press): string {
  return `The connection was away for more than a minute, so Quail did not ${notDone}. ${again} if you still want to.`;
}
