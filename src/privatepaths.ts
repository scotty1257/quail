/**
 * Where the Mac keeps what is the owner's own: messages, mail, browsing, contacts. The one list of it, relative to
 * `~/Library`, for all that has to leave it alone: what asks before it reads (src/tools/sensitive.ts) and the sandbox
 * that commands run in (src/sandbox.ts). macOS alone doesn't do, since what quail starts has the permissions that quail
 * was given for its own use. It imports nothing, so any module can read it.
 */
export const PRIVATE_LIBRARY: readonly { path: string; holds: string }[] = [
  { path: 'Messages', holds: 'your messages' },
  { path: 'Mail', holds: 'your mail' },
  { path: 'Containers/com.apple.mail', holds: 'your mail' },
  { path: 'Safari', holds: 'your browsing' },
  { path: 'Containers/com.apple.Safari', holds: 'your browsing' },
  { path: 'Cookies', holds: 'your browsing' },
  { path: 'HTTPStorages', holds: 'your browsing' },
  { path: 'Application Support/Google/Chrome', holds: 'your browsing and saved sign-ins' },
  { path: 'Application Support/Firefox', holds: 'your browsing and saved sign-ins' },
  { path: 'Application Support/BraveSoftware', holds: 'your browsing and saved sign-ins' },
  { path: 'Application Support/Microsoft Edge', holds: 'your browsing and saved sign-ins' },
  { path: 'Application Support/Arc', holds: 'your browsing and saved sign-ins' },
  { path: 'Application Support/zen', holds: 'your browsing and saved sign-ins' },
  { path: 'Application Support/AddressBook', holds: 'your contacts' },
  { path: 'Calendars', holds: 'your calendars' },
  { path: 'Group Containers/group.com.apple.calendar', holds: 'your calendars' },
  { path: 'Reminders', holds: 'your reminders' },
  { path: 'Group Containers/group.com.apple.reminders', holds: 'your reminders' },
  { path: 'Group Containers/group.com.apple.notes', holds: 'your notes' },
  { path: 'Application Support/CallHistoryDB', holds: 'your calls' },
  { path: 'Application Support/Knowledge', holds: 'what you did on this Mac' },
  { path: 'Biome', holds: 'what you did on this Mac' },
  { path: 'DoNotDisturb', holds: 'what you did on this Mac' },
  { path: 'Application Support/com.apple.TCC', holds: 'what your apps may do' },
];
