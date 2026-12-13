import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useState } from 'react';
import { enrolPasskey, signInWithPasskey } from '../webauthn';
import { BirdAndEgg } from './Bird';
import { ErrorLine, usePending } from './page';

/**
 * The window's one landmark for a page that stands alone (sign in, enrol): a centred card with the bird, its spinning
 * egg and the name. The card margin centres it on both axes and, unlike align-items, lets a short window scroll to
 * the top.
 */
function SignInFrame({ children }: { children: ReactNode }): ReactNode {
  return (
    <main className="sign-in">
      <Card className="sign-in-card" padding={6}>
        <BirdAndEgg />
        <Heading level={1}>Quail</Heading>
        {children}
      </Card>
    </main>
  );
}

/** Sign in with a passkey this device holds. */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }): ReactNode {
  const [error, setError] = useState<string>();
  const [working, setWorking] = useState(false);
  return (
    <SignInFrame>
      <Button
        variant="primary"
        label="Sign in with your passkey"
        isDisabled={working}
        onClick={() => {
          setWorking(true);
          signInWithPasskey()
            .then(onSignedIn)
            .catch((e: Error) => setError(e.name === 'NotAllowedError' ? 'Sign-in was cancelled.' : e.message))
            .finally(() => setWorking(false));
        }}
      />
      <ErrorLine text={error} />
      <Text type="supporting">New device? Run quail web enroll on the server and open the link it prints here.</Text>
    </SignInFrame>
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
      <SignInFrame>
        <Text>This page needs a link from the server. Run quail web enroll there and open the link it prints.</Text>
      </SignInFrame>
    );
  }
  return (
    <SignInFrame>
      <form
        className="sign-in-form"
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
        <TextInput label="Device name" value={device} onChange={setDevice} placeholder="iPhone" />
        <Button
          type="submit"
          variant="primary"
          label={creating ? 'Creating…' : 'Create a passkey'}
          isDisabled={creating}
        />
      </form>
      <ErrorLine text={error} />
    </SignInFrame>
  );
}
