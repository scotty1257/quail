import { EmptyState } from '@astryxdesign/core/EmptyState';
import { type ReactNode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './astryx.css';
import './app.css';
import { Connection, type ConnectionState } from './connection';
import { applyTheme, readTheme } from './theme';
import { heldSnapshots, sessionViewerSource, type ViewerSource } from './viewer/link';
import { Root } from './views/Root';
import { Viewer } from './views/Viewer';

/**
 * The terminal's 3D viewer window (web/viewer.html), served by the terminal's loopback server (src/web/termviewer.ts).
 * It shows the viewer pane alone, over a connection that speaks only the viewer frames. The session id is the
 * server's TERMINAL_VIEWER_SESSION: one conversation, so the id names nothing.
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

/** The pane when there is a part to show; otherwise a line saying why not and what to do. */
function ViewerPage({ source }: { source: ViewerSource }): ReactNode {
  const [state, setState] = useState<ConnectionState>('connecting');
  const [hasPart, setHasPart] = useState(false);
  useEffect(() => connection.onState(setState), []);
  useEffect(() => source.onScene((scene) => setHasPart(scene !== undefined)), [source]);
  if (state === 'signedOut')
    return (
      <Notice title="This viewer window has closed" text="Type /view3d in the terminal to open the 3D viewer again." />
    );
  if (!hasPart)
    return state === 'ready' ? (
      <Notice title="No part is open" text="Type /view3d <path> in the terminal to open one." />
    ) : (
      <Notice title="Connecting to quail" text="If this stays, type /view3d in the terminal." />
    );
  return (
    <div className="viewer-window">
      <Viewer source={source} />
    </div>
  );
}

function Notice({ title, text }: { title: string; text: string }): ReactNode {
  return (
    <div className="viewer-window">
      <EmptyState title={title} description={text} />
    </div>
  );
}

try {
  applyTheme(readTheme(localStorage));
} catch {
  applyTheme('dark');
}
connection.connect();
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <Root>
      <ViewerPage source={source} />
    </Root>,
  );
