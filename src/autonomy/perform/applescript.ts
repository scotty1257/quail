import { MOMENT_HANDLERS } from '../../apple';
import { NUMBERS } from '../numbers';

/**
 * The AppleScripts that change something in Reminders, Calendar and Notes, and those that look what became of it. Each
 * one's first line is its name, `-- quail:<name>`, by which test/fakes/osascript.mjs knows what it was given.
 *
 * Every value is an argument (`on run argv`), so no text of anybody's is ever part of a script. The first argument is a
 * word that does nothing: osascript takes one that starts with a dash for an option of its own. A script answers with
 * one word, or with a word and what goes with it (answerWith), and `ANSWERS` in apple.ts has the sentence for each word
 * that says why nothing was done.
 */

/** Notes has no property that says which folder holds the deleted notes, so this goes by the name on an English Mac. */
const DELETED_NOTES = 'Recently Deleted';

const TEXT_HANDLERS = `on textOf(value)
  if value is missing value then return ""
  return value as text
end textOf

-- Several fields, with a last one behind them: osascript's caller drops the white space an answer ends with.
on answerWith(fields)
  set AppleScript's text item delimiters to character id 31
  return (fields & {"."}) as text
end answerWith

-- Which of these names is the one that is wanted. The letters' case counts when one has it exactly, and always for the
-- name of quail's own place: one that is only spelled like it is somebody else's.
on placesOf(allNames, wanted)
  set {exact, loose} to {{}, {}}
  repeat with i from 1 to count of allNames
    set oneName to (item i of allNames) as text
    considering case
      if oneName is wanted then set end of exact to i
    end considering
    if oneName is wanted then set end of loose to i
  end repeat
  if exact is not {} or wanted is "${NUMBERS.own}" then return exact
  return loose
end placesOf`;

const script = (name: string, ...parts: string[]): string =>
  [`-- quail:${name}`, MOMENT_HANDLERS, TEXT_HANDLERS, ...parts].join('\n\n');

/** The list with a name, or the default one for "". A word says why there is none. */
const LIST_HANDLERS = `on listNamed(wanted)
  tell application "Reminders"
    if wanted is "" then return default list
    set places to my placesOf(name of lists, wanted)
    if (count of places) is 0 then return "no place"
    if (count of places) > 1 then return "two places"
    return list (item 1 of places)
  end tell
end listNamed

-- A reminder under another one has that one for its container.
on factsOf(r)
  tell application "Reminders"
    set itsList to container of r
    repeat while class of itsList is reminder
      set itsList to container of itsList
    end repeat
    return {id of r, name of r, my textOf(body of r), my momentOf(due date of r), id of itsList, name of itsList}
  end tell
end factsOf`;

/** argv: go, list ("" for the default one), "make" to make it when it is missing, name, notes, due ("" for none) */
export const ADD_REMINDER = script(
  'reminder.add',
  LIST_HANDLERS,
  `on run argv
  set {wanted, mayMake, theName, theNotes, dueAt} to items 2 thru 6 of argv
  set wasMade to ""
  tell application "Reminders"
    set theList to my listNamed(wanted)
    if theList is "no place" and mayMake is "make" then
      set theList to make new list with properties {name:wanted}
      set wasMade to "made"
    end if
    if class of theList is text then return theList
    set details to {name:theName, body:theNotes}
    if dueAt is not "" then
      set d to my dateFrom(dueAt)
      set details to details & {due date:d, remind me date:d}
    end if
    set r to make new reminder at end of theList with properties details
    return my answerWith({"added", wasMade} & my factsOf(r))
  end tell
end run`,
);

/**
 * Where the reminder with a mark is. It is looked for in every list, as it may have been moved, or another list be the
 * default one by now, and anywhere in the notes, as somebody may have written more below it.
 * argv: go, the mark
 */
export const LOOK_FOR_REMINDER = script(
  'reminder.look',
  `on run argv
  set theMark to item 2 of argv
  tell application "Reminders"
    repeat with i from 1 to count of lists
      set found to (reminders of list i whose body contains theMark)
      if found is not {} then return my answerWith({"added", id of item 1 of found, id of list i, name of list i})
    end repeat
  end tell
  return "none"
end run`,
);

/**
 * Deletes a reminder that is as quail left it. A deleted one may still be found by its id, in no list there is.
 * argv: go, id, name, notes, due, the list's id
 */
export const DELETE_REMINDER = script(
  'reminder.delete',
  LIST_HANDLERS,
  `on run argv
  set {theId, theName, theNotes, dueAt, listId} to items 2 thru 6 of argv
  tell application "Reminders"
    if not (exists reminder id theId) then return "gone"
    set r to reminder id theId
    set {itsId, itsName, itsNotes, itsDue, itsList, itsListName} to my factsOf(r)
    if itsList is not in (id of lists) then return "gone"
    if completed of r then return "changed"
    considering case
      if {itsName, itsNotes, itsDue, itsList} is not {theName, theNotes, dueAt, listId} then return "changed"
    end considering
    delete r
    return "deleted"
  end tell
end run`,
);

/**
 * Ticks a reminder off, takes that back, or says how it stands. Reminders has no word for one that repeats, so it is
 * known by what comes of the tick: there are as many open ones of its name as before. Who only looks afterwards doesn't
 * know how many there were, and is told when there is one. It is ticked off only when it is due as the owner was shown:
 * the next one of a reminder that repeats can have its id and its name.
 * argv: go, "tick", "untick" or "look", id, name, the list's name, due ("" for no time, and for "untick")
 */
export const TICK_REMINDER = script(
  'reminder.tick',
  LIST_HANDLERS,
  `on run argv
  set {doing, theId, theName, listName, dueAt} to items 2 thru 6 of argv
  tell application "Reminders"
    if not (exists reminder id theId) then return "gone"
    set r to reminder id theId
    set {itsId, itsName, itsNotes, itsDue, itsList, itsListName} to my factsOf(r)
    if itsList is not in (id of lists) then return "gone"
    considering case
      if itsListName is not listName then return "gone"
      if itsName is not theName then return my answerWith({"renamed", itsName})
    end considering
    set isTicked to completed of r
    if doing is "untick" then
      if isTicked then set completed of r to false
      return "reopened"
    end if
    set openOnes to count of (reminders of list id itsList whose name is theName and completed is false)
    if isTicked and doing is "look" and openOnes > 0 then return "ticked, and another is open"
    if isTicked then return "ticked already"
    if itsDue is not dueAt then return my answerWith({"due then", itsDue})
    if doing is "look" then return "open"
    set completed of r to true
    set openNow to count of (reminders of list id itsList whose name is theName and completed is false)
    if openNow < openOnes then return "ticked"
    return "ticked, and there is the next one"
  end tell
end run`,
);

/**
 * The calendar with a name, or the first that can be changed for "". A word says why there is none.
 *
 * An event that lasts all day is compared by its first and last day: Calendar ends it at the midnight after the last one
 * or at that day's last second, whatever it was told.
 */
const CALENDAR_HANDLERS = `on calendarNamed(wanted)
  tell application "Calendar"
    if wanted is "" then
      set found to every calendar whose writable is true
      if found is {} then return "no calendar"
      return item 1 of found
    end if
    set places to my placesOf(name of calendars, wanted)
    if (count of places) is 0 then return "no place"
    if (count of places) > 1 then return "two places"
    return calendar (item 1 of places)
  end tell
end calendarNamed

on factsOf(e, inCalendar)
  tell application "Calendar"
    set {itsTitle, itsPlace, itsNotes} to {my textOf(summary of e), my textOf(location of e), my textOf(description of e)}
    return {uid of e, inCalendar, itsTitle, my momentOf(start date of e), my momentOf(end date of e), itsPlace, itsNotes}
  end tell
end factsOf

on dayOf(d)
  copy d to c
  set time of c to 0
  return c
end dayOf

on lastDayOf(startsAt, endsAt)
  set l to dayOf(endsAt - 1)
  if l < dayOf(startsAt) then return dayOf(startsAt)
  return l
end lastDayOf

on isAt(s, f, s2, f2, isAllDay)
  if isAllDay then return (dayOf(s) = dayOf(s2)) and (lastDayOf(s, f) = lastDayOf(s2, f2))
  return (s = s2) and (f = f2)
end isAt`;

/**
 * argv: go, calendar ("" for the first that can be changed), "make" to make it when it is missing, title, place, notes,
 * the mark, start, end, "all day" or "timed"
 */
export const ADD_EVENT = script(
  'event.add',
  CALENDAR_HANDLERS,
  `on run argv
  set {wanted, mayMake, theTitle, thePlace, theNotes, theMark, startsAt, endsAt, howLong} to items 2 thru 10 of argv
  set {s, f, isAllDay} to {dateFrom(startsAt), dateFrom(endsAt), howLong is "all day"}
  set wasMade to ""
  tell application "Calendar"
    set theCalendar to my calendarNamed(wanted)
    if theCalendar is "no place" and mayMake is "make" then
      set theCalendar to make new calendar with properties {name:wanted}
      set wasMade to "made"
    end if
    if class of theCalendar is text then return theCalendar
    if not (writable of theCalendar) then return "read only"
    set e to make new event at end of events of theCalendar with properties {summary:theTitle, location:thePlace, description:theNotes, url:theMark, start date:s, end date:f, allday event:isAllDay}
    return my answerWith({"added", wasMade} & my factsOf(e, name of theCalendar))
  end tell
end run`,
);

/**
 * Where the event with a mark is, in whichever calendar: it may have been moved, or another one be the first by now.
 * argv: go, the mark
 */
export const LOOK_FOR_EVENT = script(
  'event.look',
  `on run argv
  set theMark to item 2 of argv
  tell application "Calendar"
    repeat with i from 1 to count of calendars
      set found to every event of calendar i whose url is theMark
      if found is not {} then return my answerWith({"added", uid of item 1 of found, name of calendar i})
    end repeat
  end tell
  return "none"
end run`,
);

/**
 * Deletes an event that is as quail left it. It is looked for in every calendar: in one that was renamed since, it
 * would seem to be gone already.
 * argv: go, uid, the calendar's name, title, place, notes, start, end, "all day" or "timed"
 */
export const DELETE_EVENT = script(
  'event.delete',
  CALENDAR_HANDLERS,
  `on run argv
  set {theId, calendarName, theTitle, thePlace, theNotes, startsAt, endsAt, howLong} to items 2 thru 9 of argv
  set {s, f, isAllDay} to {dateFrom(startsAt), dateFrom(endsAt), howLong is "all day"}
  tell application "Calendar"
    repeat with i from 1 to count of calendars
      set found to every event of calendar i whose uid is theId
      if found is not {} then
        set e to item 1 of found
        considering case
          if {name of calendar i, my textOf(summary of e), my textOf(location of e), my textOf(description of e)} is not {calendarName, theTitle, thePlace, theNotes} then return "changed"
        end considering
        if (allday event of e) is not isAllDay then return "changed"
        if not my isAt(start date of e, end date of e, s, f, isAllDay) then return "changed"
        if (count of attendees of e) > 0 or my textOf(recurrence of e) is not "" then return "changed"
        delete e
        return "deleted"
      end if
    end repeat
    return "gone"
  end tell
end run`,
);

/**
 * Moves an event that is what quail saw, moves it back, or says how it stands. The end is set first when it moves later,
 * and the start first when it moves earlier: Calendar may refuse a start after the end. Its times are read again
 * afterwards, as it can also leave one as it was without a word.
 *
 * Whatever stops it between the two leaves an event with an old and a new time. "back" goes on from there, or an Undo
 * that was cut off could never be finished. It does so only when the new one is the one it sets first: else the owner
 * did that. "move" never does: no act is begun twice, so there the owner did it too.
 * argv: go, "move", "back" or "look", calendar, uid, old start, old end, new start, new end, "all day" or "timed", title
 * (which only "move" goes by)
 */
export const MOVE_EVENT = script(
  'event.move',
  CALENDAR_HANDLERS,
  `on run argv
  set {doing, calendarName, theId, oldStart, oldEnd, newStart, newEnd, howLong, theTitle} to items 2 thru 10 of argv
  set {oldStart, oldEnd} to {dateFrom(oldStart), dateFrom(oldEnd)}
  set {newStart, newEnd} to {dateFrom(newStart), dateFrom(newEnd)}
  set isAllDay to (howLong is "all day")
  tell application "Calendar"
    set theCalendar to my calendarNamed(calendarName)
    if class of theCalendar is text then return theCalendar
    if not (writable of theCalendar) then return "read only"
    set found to every event of theCalendar whose uid is theId
    if found is {} then return "gone"
    if (count of found) > 1 then return "repeats"
    set e to item 1 of found
    if (count of attendees of e) > 0 then return "guests"
    if my textOf(recurrence of e) is not "" then return "repeats"
    set itsTitle to my textOf(summary of e)
    -- Quail's look-up leaves out the space around a title.
    considering case but ignoring white space
      if doing is "move" and itsTitle is not theTitle then return my answerWith({"renamed", itsTitle})
    end considering
    set {s, f, whole} to {start date of e, end date of e, allday event of e}
    set nowLong to "timed"
    if whole then set nowLong to "all day"
    if whole is not isAllDay then return my answerWith({"changed", my momentOf(s), nowLong})
    if my isAt(s, f, newStart, newEnd, isAllDay) then return "there"
    set isHalfway to my isAt(s, f, newStart, oldEnd, isAllDay)
    if newStart > oldStart then set isHalfway to my isAt(s, f, oldStart, newEnd, isAllDay)
    if not (my isAt(s, f, oldStart, oldEnd, isAllDay) or (doing is "back" and isHalfway)) then return my answerWith({"changed", my momentOf(s), nowLong})
    if doing is "look" then return "as before"
    if newStart > oldStart then
      set end date of e to newEnd
      set start date of e to newStart
    else
      set start date of e to newStart
      set end date of e to newEnd
    end if
    if not my isAt(start date of e, end date of e, newStart, newEnd, isAllDay) then error "The event is not at its new time."
    return "moved"
  end tell
end run`,
);

/** The folder with a name in the default account, or its default folder for "". A word says why there is none. */
const FOLDER_HANDLERS = `on folderNamed(wanted)
  tell application "Notes"
    if wanted is "" then return default folder of default account
    set places to my placesOf(name of folders of default account, wanted)
    if (count of places) is 0 then return "no place"
    if (count of places) > 1 then return "two places"
    return folder (item 1 of places) of default account
  end tell
end folderNamed

on factsOf(n, itsFolder)
  tell application "Notes"
    return {id of n, name of itsFolder, id of itsFolder, plaintext of n}
  end tell
end factsOf`;

/** argv: go, folder ("" for the default one), "make" to make it when it is missing, the note as HTML */
export const ADD_NOTE = script(
  'note.add',
  FOLDER_HANDLERS,
  `on run argv
  set {wanted, mayMake, theNote} to items 2 thru 4 of argv
  set wasMade to ""
  tell application "Notes"
    set theFolder to my folderNamed(wanted)
    if theFolder is "no place" and mayMake is "make" then
      set theFolder to make new folder at default account with properties {name:wanted}
      set wasMade to "made"
    end if
    if class of theFolder is text then return theFolder
    if wanted is not "" and shared of theFolder then return "shared"
    set n to make new note at theFolder with properties {body:theNote}
    return my answerWith({"added", wasMade} & my factsOf(n, theFolder))
  end tell
end run`,
);

/**
 * The notes made since a moment in any folder of any account, an answer each, with character 30 between them.
 * argv: go, the moment
 */
export const LOOK_FOR_NOTE = script(
  'note.look',
  FOLDER_HANDLERS,
  `on run argv
  set d to dateFrom(item 2 of argv)
  set out to {}
  tell application "Notes"
    repeat with n in (notes whose creation date ≥ d)
      set end of out to my answerWith({"added", ""} & my factsOf(contents of n, container of n))
    end repeat
  end tell
  if out is {} then return "none"
  set AppleScript's text item delimiters to character id 30
  return out as text
end run`,
);

/**
 * Deletes a note that is as quail left it. Notes keeps a deleted one for 30 days, and deleting that would be for good.
 * argv: go, id, the folder's id, the text
 */
export const DELETE_NOTE = script(
  'note.delete',
  `on run argv
  set {theId, folderId, theText} to items 2 thru 4 of argv
  tell application "Notes"
    if not (exists note id theId) then return "gone"
    set n to note id theId
    set itsFolder to container of n
    if name of itsFolder is "${DELETED_NOTES}" then return "gone"
    considering case
      if {id of itsFolder, plaintext of n} is not {folderId, theText} then return "changed"
    end considering
    delete n
    return "deleted"
  end tell
end run`,
);
