import { type ReactNode, useState } from 'react';
import { enrolPasskey, signInWithPasskey } from '../webauthn';
import { ErrorLine } from './page';

/** Sign in with a passkey this device holds. */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }): ReactNode {
  const [error, setError] = useState<string>();
  const [working, setWorking] = useState(false);
  return (
    <main className="home sign-in">
      <h1>quail</h1>
      <button
        type="button"
        className="primary"
        disabled={working}
        onClick={() => {
          setWorking(true);
          signInWithPasskey()
            .then(onSignedIn)
            .catch((e: Error) => setError(e.name === 'NotAllowedError' ? 'Sign-in was cancelled.' : e.message))
            .finally(() => setWorking(false));
        }}
      >
        Sign in with your passkey
      </button>
      <ErrorLine text={error} />
      <p className="muted">New device? Run quail web enroll on the server and open the link it prints here.</p>
    </main>
  );
}

/**
 * Registers this device with the one-time link `quail web enroll` printed. The token is in the address's fragment,
 * which never reaches the server's logs; without one the page says how to get a link.
 */
export function Enroll({ onSignedIn }: { onSignedIn: () => void }): ReactNode {
  const token = location.hash.slice(1);
  const [device, setDevice] = useState('');
  const [error, setError] = useState<string>();
  if (!token) {
    return (
      <main className="home sign-in">
        <h1>quail</h1>
        <p>This page needs a link from the server. Run quail web enroll there and open the link it prints.</p>
      </main>
    );
  }
  return (
    <main className="home sign-in">
      <h1>quail</h1>
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          enrolPasskey(token, device.trim() || 'browser')
            .then(() => {
              history.replaceState(null, '', '/');
              onSignedIn();
            })
            .catch((err: Error) => setError(err.message));
        }}
      >
        <input
          value={device}
          onChange={(e) => setDevice(e.target.value)}
          placeholder="Name this device, like iPhone"
          aria-label="Device name"
        />
        <button type="submit" className="primary">
          Create a passkey
        </button>
      </form>
      <ErrorLine text={error} />
    </main>
  );
}
