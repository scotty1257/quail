import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useState } from 'react';
import { callbackUrl, requestAppCode } from '../appsignin';
import { Quail } from '../pixel/Art';
import { ErrorLine, usePending } from './page';

/** The question the owner answers: the app on this iPhone may sign in as them. */
export function AppSignInView({
  waiting,
  done,
  onConfirm,
}: {
  waiting: boolean;
  done: boolean;
  onConfirm: () => void;
}): ReactNode {
  // A div, not main: this page renders inside the Shell, whose AppShell already is the page's main landmark.
  return (
    <div className="sign-in sign-in-inline">
      <Card className="sign-in-card" padding={6}>
        <Quail className="quail-lg" />
        <Heading level={1}>Sign in the Quail app</Heading>
        {done ? (
          <Text>Done. Go back to the Quail app if it didn't open by itself.</Text>
        ) : (
          <>
            <Text>
              Sign the Quail app on this iPhone in? It will be able to do everything you can here. Only continue if you
              just pressed Sign in with Safari in the Quail app.
            </Text>
            <Button variant="primary" label="Sign in the app" isDisabled={waiting} onClick={onConfirm} />
          </>
        )}
        <Text type="supporting">To sign it out later, use Signed-in devices in Settings.</Text>
      </Card>
    </div>
  );
}

/**
 * The page the iPhone app's sign-in sheet shows, for an owner already signed in with their passkey. The challenge
 * comes from main.tsx, which read it from the fragment before signing in could replace the address.
 */
export function AppSignInPage({ challenge }: { challenge: string | undefined }): ReactNode {
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string>();
  // usePending ignores a second tap even before the button has redrawn as disabled, so one code is asked for.
  const [waiting, run] = usePending();
  if (!challenge) return <Text type="supporting">This page is opened by the Quail app on your iPhone.</Text>;
  return (
    <>
      <AppSignInView
        waiting={waiting}
        done={done}
        onConfirm={() => {
          setError(undefined);
          run(() => requestAppCode(challenge)).then(
            (code) => {
              if (!code) return;
              setDone(true);
              location.href = callbackUrl(code);
            },
            (e: Error) => setError(e.message),
          );
        }}
      />
      <ErrorLine text={error} />
    </>
  );
}
