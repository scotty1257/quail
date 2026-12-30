import { type Config, readConfig } from '../config';
import { askNotice } from '../initiative/notices';
import { noticeText } from '../interaction/assistant';
import { modelsHeldElsewhere } from '../models/inuse';
import { configPath } from '../paths';
import { showNotification } from '../schedule/notify';
import { getDb } from '../store/db';
import { refuseNotice } from '../store/nudges';
import { takeLock } from '../store/oslock';
import { displayAlone } from '../util/text';
import {
  deleteOldCopies,
  deleteOldFinds,
  deleteOldNotices,
  deleteOldNumbers,
  deleteOldRuns,
  deleteOldSpending,
  emptyOldInbox,
  trimOldNudges,
} from './daily';
import { keeperLockPath } from './lockpath';
import { RUNNERS } from './runners';
import { followSettings, type Switch, worksElsewhere } from './settings';
import { isTime, Shift } from './shift';
import { SOURCES } from './sources';
import { Troubles } from './troubles';
import type { AssistantNotice, Keeper, KeeperParts, KeeperState, Lock, Source, SourceName } from './types';

/**
 * The part of quail that works while nobody asks: it watches the sources, does what is due and starts the features'
 * work (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 12). There is one for each database, in whichever quail
 * has the lock: the app, or `quail keep`. This file is its clock; what it does is in shift.ts.
 */

/** How often it looks whether anything changed: a pause in another quail stops this one within that time. */
const LOOK_MS = 1_000;
/** The longest time between two passes. */
const PASS_MS = 15_000;
/** How often a quail that isn't the keeper tries to become it. */
const LOCK_MS = 30_000;
/** Two looks this far apart: the Mac slept, or its clock was set. */
const SLEPT_MS = 45_000;
/** What another quail used this long ago or longer is no longer noted, so that is the least that is known. */
const NOTED_MS = 15 * 60_000;

/** What is done once a day when nobody chats, one line for each. One that throws is logged, and the others go on. */
export const DAILY: ((now: number) => void)[] = [
  emptyOldInbox,
  deleteOldRuns,
  deleteOldCopies,
  deleteOldSpending,
  deleteOldFinds,
  deleteOldNumbers,
  trimOldNudges,
  deleteOldNotices,
];

/** How often this process has written in the database, and what tells that another one did. */
interface Writes {
  own: number;
  others: number;
}

function writesNow(): Writes {
  const db = getDb();
  return {
    own: Number(db.prepare('SELECT total_changes() AS n').get()?.n),
    others: Number(db.prepare('PRAGMA data_version').get()?.data_version),
  };
}

class OneKeeper implements Keeper {
  private at: KeeperState = 'off';
  private isStarted = false;
  private readonly readSwitch: () => Switch;
  private readonly troubles: Troubles;
  /** What it does while it has the lock. */
  private shift?: Shift;
  private passing?: Promise<void>;
  /** Another pass was asked for while one goes on. */
  private isWanted = false;
  /** It lets go of the lock now. */
  private leaving?: Promise<void>;
  private noLook?: () => void;
  private noPass?: () => void;
  private writes?: Writes;
  private lastLook = 0;
  /** At the last look config.toml said nothing. */
  private wasEmpty = false;
  private lastPass = 0;
  private lastTry = 0;

  constructor(
    private readonly config: Config,
    private readonly parts: KeeperParts,
  ) {
    this.troubles = new Troubles(parts.log);
    this.readSwitch = followSettings(config, this.troubles, () => this.passSoon());
  }

  get state(): KeeperState {
    return this.at;
  }

  start(): void {
    if (this.isStarted) return;
    this.isStarted = true;
    this.begin();
  }

  poke(why: 'row' | 'setting' | 'resume' | 'woke'): void {
    if (!this.isStarted) return;
    if (this.at === 'off') {
      this.begin();
      return;
    }
    if (why === 'woke') this.shift?.look();
    this.passSoon();
  }

  lookAt(source: SourceName): void {
    this.shift?.lookAt(source);
  }

  async stop(): Promise<void> {
    this.isStarted = false;
    await this.end();
  }

  /**
   * Begins to look, when the assistant is on. While it is off there is no lock and no timer, so what an editor or another
   * quail writes in config.toml then is seen at the next poke: when a setting is saved here, or the Mac wakes.
   */
  private begin(): void {
    // Still at the end of the last time: it asks again after that.
    if (this.leaving || this.readSwitch() !== 'on') return;
    this.lastLook = this.parts.now();
    this.wasEmpty = false;
    this.writes = undefined;
    this.tryToTakeOver();
    this.lookLater();
  }

  /** Becomes the keeper when nobody else is it. When nobody can tell, somebody may be. */
  private tryToTakeOver(): void {
    this.lastTry = this.parts.now();
    let lock: Lock | undefined;
    try {
      lock = this.parts.lock();
      this.troubles.over(NO_LOCK);
    } catch (e) {
      this.troubles.note(NO_LOCK, e);
    }
    if (!lock) {
      this.say('elsewhere');
      return;
    }
    this.shift = new Shift(this.config, this.parts, lock, {
      isOn: this.readSwitch,
      hasSlept: () => isTime(this.parts.now(), this.lastLook, SLEPT_MS),
      again: () => this.passSoon(),
      say: (state) => this.say(state),
      daily: DAILY,
    });
    this.say('starting');
    this.passSoon();
  }

  private lookLater(): void {
    this.noLook = this.parts.after(LOOK_MS, () => {
      this.noLook = undefined;
      try {
        this.look();
        this.troubles.over(NO_LOOK);
      } catch (e) {
        // Nobody can tell whether quail may go on, so what runs by itself ends.
        this.shift?.quiet();
        this.troubles.note(NO_LOOK, e);
      }
      if (this.isStarted && this.at !== 'off') this.lookLater();
    });
  }

  /** What happens every second: cheap, and never held up by a pass that goes on. */
  private look(): void {
    const now = this.parts.now();
    const hasSlept = isTime(now, this.lastLook, SLEPT_MS);
    this.lastLook = now;
    const said = this.readSwitch();
    const isStillEmpty = said === 'empty' && this.wasEmpty;
    this.wasEmpty = said === 'empty';
    if (said === 'off' || isStillEmpty) {
      this.switchOff();
      return;
    }
    this.seeWrites();
    if (!this.shift && isTime(now, this.lastTry, LOCK_MS)) this.tryToTakeOver();
    const { shift } = this;
    if (!shift) return;
    if (hasSlept) shift.look();
    const mayGoOn = shift.mayGoOn();
    if (!mayGoOn) shift.quiet();
    shift.giveWay();
    const hasTurned = this.at === (mayGoOn ? 'paused' : 'working');
    if (hasTurned || isTime(now, this.lastPass, PASS_MS)) this.passSoon();
  }

  /** Tells the page when anything was written, and looks at once at what another quail wrote. */
  private seeWrites(): void {
    const [before, now] = [this.writes, writesNow()];
    this.writes = now;
    if (!before) return;
    if (before.others !== now.others) this.passSoon();
    if (before.others !== now.others || before.own !== now.own) this.parts.changed();
  }

  private passSoon(): void {
    if (!this.shift || this.leaving || this.noPass) return;
    if (this.passing) {
      this.isWanted = true;
      return;
    }
    this.noPass = this.parts.after(0, () => {
      this.noPass = undefined;
      this.pass();
    });
  }

  /** One pass, and the next one after it when that was asked for meanwhile. Two never overlap. */
  private pass(): void {
    if (!this.shift) return;
    this.lastPass = this.parts.now();
    const passing = this.shift.pass().then(() => {
      // One that went on after its shift had ended has nothing to do with the next.
      if (this.passing !== passing) return;
      this.passing = undefined;
      const { isWanted } = this;
      this.isWanted = false;
      if (isWanted) this.passSoon();
    });
    this.passing = passing;
  }

  private switchOff(): void {
    void this.shift?.switchedOff();
    void this.end().then(() => {
      // It may have been switched on again while an act went on to its end.
      if (this.isStarted && this.at === 'off') this.begin();
    });
  }

  /** Ends all that goes on here. A second call waits for the same end. */
  private end(): Promise<void> {
    this.noLook?.();
    this.noPass?.();
    this.noLook = this.noPass = undefined;
    this.isWanted = false;
    this.say('off');
    if (this.shift) this.leaving = this.shift.end(this.passing).then(() => void (this.leaving = undefined));
    this.shift = this.passing = undefined;
    return this.leaving ?? Promise.resolve();
  }

  private say(state: KeeperState): void {
    if (this.at === state) return;
    this.at = state;
    this.parts.changed();
  }
}

const NO_LOCK = "Quail can't tell whether another quail does the assistant's work";
const NO_LOOK = "Quail can't look at its database";

export const createKeeper = (config: Config, parts: KeeperParts): Keeper => new OneKeeper(config, parts);

/** How long no other quail has used a model on this Mac, as far as they note it. */
function idleElsewhereMs(): number {
  return modelsHeldElsewhere().length ? 0 : NOTED_MS;
}

/**
 * What a keeper touches on a real Mac. It asks nothing of macOS by itself. The app puts in what only it knows: how long
 * its own conversations have been quiet, and where the owner is.
 */
export const macParts = (): KeeperParts => ({
  now: Date.now,
  after(ms, fn) {
    // It keeps the process alive, which is all that `quail keep` lives by.
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  lock: () => takeLock(keeperLockPath(), 0),
  sources: [],
  runners: [],
  idleMs: idleElsewhereMs,
  presence: () => undefined,
  room: () => (worksElsewhere(readConfig(configPath())) ? 2 : 1),
  changed: () => {},
  notify: (n) => askNotice(n),
  show: showWithoutButtons,
  // A line can hold a server's words, or a page's.
  log: (line) => void process.stderr.write(`${displayAlone(line)}\n`),
});

/**
 * How `quail keep` shows a notification the gate let through: the system's own, without buttons, and with sound unless
 * the gate said not. One macOS didn't take was no interruption.
 */
function showWithoutButtons(n: AssistantNotice, _way: 'sound' | 'silent', row: number): void {
  let details = false;
  try {
    details = readConfig(configPath()).assistant.noticeDetails;
  } catch {
    // Without the settings it names nothing, as by default.
  }
  const { title, body } = noticeText(n, details);
  if (!showNotification(title, body)) refuseNotice(row);
}

/** `parts` with every source and every feature quail has. Which of them do anything is for their switches to say. */
export function withFeatures(config: Config, parts: KeeperParts): KeeperParts {
  const sources = Object.values(SOURCES).map((make): Source => make(config, parts));
  return { ...parts, sources, runners: RUNNERS.map((make) => make(config, parts)) };
}
