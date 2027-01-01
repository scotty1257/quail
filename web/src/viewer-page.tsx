import { EmptyState } from '@astryxdesign/core/EmptyState';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './astryx.css';
import './palettes.css';
import './app.css';
import { Connection, type ConnectionState } from './connection';
import { type MockupSource, sessionMockupSource } from './mockup/link';
import { PictureTaker } from './mockup/pictures';
import { startTheme } from './theme';
import { heldSnapshots, sessionViewerSource, type ViewerSource } from './viewer/link';
import { windowView } from './viewer/window';
import { MockupCompare } from './views/MockupCompare';
import { MockupsPane, useMockups } from './views/Mockups';
import { Root } from './views/Root';
import { Viewer } from './views/Viewer';

/**
 * The terminal's viewer window (web/viewer.html), served by the terminal's loopback server (src/web/termviewer.ts).
 * The server allows one page at a time, so this one page carries both of the terminal's panes over its one
 * connection, which speaks only the viewer and mockup frames: the 3D viewer while a part is open, the Mockups pane
 * while there are mockups, one above the other when both. The session id is the server's TERMINAL_VIEWER_SESSION:
 * one conversation, so the id names nothing.
 *
 * It is drawn in Fjord, whatever theme Settings has: the server takes a new port each time, and so a new origin, whose
 * storage never holds the choice kept by the app or quail web. That is accepted.
 */
const SESSION = 'terminal';

/**
 * The one-time token the terminal put in the URL's fragment, taken out of the address at once so a reload, the
 * history or a copied address never carries it. It is traded once, by POST, for the cookie that every later request
 * and the socket need.
 */
const token = location.hash.slice(1);
history.replaceState(null, '', location.pathname);

let traded = false;

/**
 * Whether this page may hold the viewer: the first time, the token's trade; after that (a dropped socket, a reload),
 * whether the cookie still holds. No means the terminal gave the viewer to a newer window, or quit: a server that
 * doesn't answer on loopback has gone with the terminal, so that is a no too, and the page stops retrying.
 */
async function holdsViewer(): Promise<boolean> {
  try {
    if (!traded && token) {
      traded = true;
      const res = await fetch('/viewer/session', { method: 'POST', body: token, credentials: 'same-origin' });
      return res.ok;
    }
    const res = await fetch('/viewer/alive', { credentials: 'same-origin' });
    return res.ok;
  } catch {
    return false;
  }
}

const connection = new Connection({ url: `ws://${location.host}/viewer/ws`, probeSignedIn: holdsViewer });
const source = heldSnapshots(sessionViewerSource(connection, SESSION));
const mockups = sessionMockupSource(connection, SESSION);

// Pictures are answered from the start, before React has drawn anything: the first request can arrive right after the
// hello, with the summary that makes the pane appear. The frames go in the body, out of sight (PictureTaker).
new PictureTaker(mockups, document.body).start();

/**
 * The panes there is something for: the 3D viewer above the mockups when both, with Compare over the whole window;
 * with neither, a line saying why not and what to do.
 */
function ViewerPage({ source, mockups }: { source: ViewerSource; mockups: MockupSource }): ReactNode {
  const [state, setState] = useState<ConnectionState>('connecting');
  const [hasPart, setHasPart] = useState(false);
  const [comparing, setComparing] = useState<string>();
  const stopComparing = useCallback(() => setComparing(undefined), []);
  const hasSets = !!useMockups(mockups)?.sets.length;
  useEffect(() => connection.onState(setState), []);
  useEffect(() => source.onScene((scene) => setHasPart(scene !== undefined)), [source]);
  const view = windowView(state, { part: hasPart, sets: hasSets });
  if (view.kind === 'notice') return <Notice title={view.title} text={view.text} />;
  return (
    <div className="viewer-window">
      {view.viewer && <Viewer source={source} />}
      {view.mockups && <MockupsPane source={mockups} onCompare={setComparing} />}
      {comparing && view.mockups && <MockupCompare source={mockups} set={comparing} onClose={stopComparing} />}
    </div>
  );
}

function Notice({ title, text }: { title: string; text: string }): ReactNode {
  return (
    <div className="view3d-window">
      <EmptyState title={title} description={text} />
    </div>
  );
}

startTheme();
connection.connect();
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <Root>
      <ViewerPage source={source} mockups={mockups} />
    </Root>,
  );
