/**
 * The shapes the pages read from data method replies. web/ may import only src/interaction and
 * src/desktop/protocol (test/web-build.test.ts), so these restate the fields the pages use rather than importing
 * src/store, src/memory or src/configfields; the server sends more, which the pages ignore.
 */

/** One memory, as memory.list sends it (src/store/memory.ts MemoryRecord). */
export interface MemoryRecord {
  uid: string;
  text: string;
  kind: string;
  source: string;
  sessionId: string | null;
  sensitive: boolean;
  created: number;
}

/** One change to a memory, as memory.history sends it. */
export interface MemoryEvent {
  uid: string;
  op: string;
  at: number;
  origin: string;
  record: { text: string };
}

/** The synthesised profile, as memory.profile sends it: one paragraph per section. */
export interface Profile {
  sections: Record<string, string>;
}

/** One setting, as config.fields sends it (src/configfields.ts ConfigField, with its value). */
export interface FieldWithValue {
  key: string;
  section: string;
  label: string;
  help: string;
  kind: 'bool' | 'choice' | 'number' | 'text';
  choices?: string[];
  min?: number;
  max?: number;
  applies: 'now' | 'restart';
  value: unknown;
  /** False for a machine-only key, which only config.toml on the machine may change. */
  editable: boolean;
}
