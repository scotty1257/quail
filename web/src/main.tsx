import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './app.css';
import { Connection, type ConnectionState } from './connection';
import { Conversations } from './store';
import { Conversation } from './views/Conversation';

/** The one connection the page keeps, to the server that served it. */
function makeConnection(): Connection {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return new Connection({
    url: `${scheme}://${location.host}/ws`,
    probeSignedIn: async () => (await fetch('/auth/me', { credentials: 'same-origin' })).ok,
  });
}

const connection = makeConnection();
const conversations = new Conversations(connection);

const STATE_TEXT: Record<ConnectionState, string> = {
  connecting: 'Connecting…',
  ready: '',
  offline: 'Offline. Reconnecting…',
  signedOut: 'Signed out. Sign in with your passkey.',
};

/** The conversation id in the address (/c/<id>), if any. */
const sessionInPath = () => /^\/c\/([\w-]+)$/.exec(location.pathname)?.[1];

function App() {
  const [state, setState] = useState<ConnectionState>('connecting');
  const [sessionId, setSessionId] = useState(sessionInPath());
  const [error, setError] = useState<string>();
  useEffect(() => connection.onState(setState), []);
  useEffect(() => {
    const onPop = () => setSessionId(sessionInPath());
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    if (sessionId && !conversations.get(sessionId)) {
      conversations.attach(sessionId).catch((e: Error) => setError(e.message));
    }
  }, [sessionId]);

  const go = useCallback((id: string) => {
    history.pushState(null, '', `/c/${id}`);
    setSessionId(id);
  }, []);

  async function startChat() {
    try {
      const live = await connection.request('session.live', {});
      const [cwd] = live.roots as string[];
      go(await conversations.open({ cwd, mode: 'chat' }));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="app">
      {STATE_TEXT[state] && <p className="connection">{STATE_TEXT[state]}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {sessionId ? (
        <Conversation connection={connection} conversations={conversations} sessionId={sessionId} />
      ) : (
        <main className="home">
          <h1>quail</h1>
          <button type="button" className="primary" onClick={() => void startChat()} disabled={state !== 'ready'}>
            Start a chat
          </button>
        </main>
      )}
    </div>
  );
}

connection.connect();
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
