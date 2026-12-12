import { type ReactNode, useState } from 'react';
import { enrolPasskey, signInWithPasskey } from '../webauthn';
import { BrandMark } from './Brand';
import { ErrorLine, InlineField, usePending } from './page';

/** Sign in with a passkey this device holds. */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }): ReactNode {
  const [error, setError] = useState<string>();
  const [working, setWorking] = useState(false);
  return (
    <main className="home sign-in">
      <BrandMark />
      <h1 className="sr-only">quail</h1>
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
export function Enroll({
  onSignedIn,
  token = location.hash.slice(1),
}: {
  onSignedIn: () => void;
  token?: string;
}): ReactNode {
  const [device, setDevice] = useState('');
  const [error, setError] = useState<string>();
  const [creating, run] = usePending();
  if (!token) {
    return (
      <main className="home sign-in">
        <BrandMark />
        <h1 className="sr-only">quail</h1>
        <p>This page needs a link from the server. Run quail web enroll there and open the link it prints.</p>
      </main>
    );
  }
  return (
    <main className="home sign-in">
      <BrandMark />
      <h1 className="sr-only">quail</h1>
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          run(async () => {
            await enrolPasskey(token, device.trim() || 'browser');
            return true;
          })
            .then((done) => {
              if (!done) return;
              history.replaceState(null, '', '/');
              onSignedIn();
            })
            .catch((err: Error) => setError(err.message));
        }}
      >
        <InlineField label="Device name">
          <input value={device} onChange={(e) => setDevice(e.target.value)} placeholder="iPhone" />
        </InlineField>
        <button type="submit" className="primary" disabled={creating}>
          {creating ? 'Creating…' : 'Create a passkey'}
        </button>
      </form>
      <ErrorLine text={error} />
    </main>
  );
}
