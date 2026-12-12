import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './app.css';
import { Connection, type ConnectionState } from './connection';
import { Conversations } from './store';

/** The one connection the page keeps, to the server that served it. */
function makeConnection(): Connection {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return new Connection({
    url: `${scheme}://${location.host}/ws`,
    probeSignedIn: async () => (await fetch('/auth/me', { credentials: 'same-origin' })).ok,
  });
}

const connection = makeConnection();
export const conversations = new Conversations(connection);

const STATE_TEXT: Record<ConnectionState, string> = {
  connecting: 'Connecting…',
  ready: 'Connected.',
  offline: 'Offline. Reconnecting…',
  signedOut: 'Signed out. Sign in with your passkey.',
};

function App() {
  const [state, setState] = useState<ConnectionState>('connecting');
  useEffect(() => connection.onState(setState), []);
  return <p className="connection">{STATE_TEXT[state]}</p>;
}

connection.connect();
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
