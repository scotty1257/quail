import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useEffect, useState } from 'react';
import { Quail } from '../pixel/Art';
import { ErrorLine } from './page';

/** The device a `quail remote login` link is for, and the letters its terminal printed. */
export interface PendingDevice {
  device: string;
  check: string;
}

/** Reads a JSON reply, or throws the server's own sentence. */
async function reply<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `The server answered ${res.status}.`);
  return body;
}

/** Which device the link in the address is for. */
export async function pendingDevice(code: string, fetchFn: typeof fetch = fetch): Promise<PendingDevice> {
  return reply<PendingDevice>(await fetchFn(`/api/device/pending?code=${encodeURIComponent(code)}`));
}

/** Approves the link: the server hands the waiting terminal its token. */
export async function approveDevice(code: string, fetchFn: typeof fetch = fetch): Promise<void> {
  await reply(
    await fetchFn('/api/device/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    }),
  );
}

/** The question the owner answers: this device, with these letters, may sync memory. */
export function ApproveView({ link, onApprove }: { link: PendingDevice; onApprove: () => void }): ReactNode {
  // A div, not main: this page renders inside the Shell, whose AppShell already is the page's main landmark.
  return (
    <div className="sign-in sign-in-inline">
      <Card className="sign-in-card" padding={6}>
        <Quail className="quail-lg" />
        <Heading level={1}>Link a device</Heading>
        <Text>
          <strong>{link.device}</strong> wants to sync memory with this Quail. Approve it only if its terminal shows{' '}
          <strong>{link.check}</strong>.
        </Text>
        <Button variant="primary" label={`Approve ${link.device}`} onClick={onApprove} />
        <Text type="supporting">To remove it later, use Signed-in devices in Settings.</Text>
      </Card>
    </div>
  );
}

/**
 * The page a `quail remote login` link opens. The code is in the fragment, which never reaches a server log; the
 * page sends it with the signed-in cookie, so only the owner can approve.
 */
export function ApprovePage(): ReactNode {
  const code = location.hash.slice(1);
  const [link, setLink] = useState<PendingDevice>();
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (code) pendingDevice(code).then(setLink, (e: Error) => setError(e.message));
  }, [code]);
  if (!code) return <Text type="supporting">This page needs the link quail remote login prints.</Text>;
  if (done) return <Text>Approved. The terminal on {link?.device} carries on by itself.</Text>;
  return (
    <>
      {link && (
        <ApproveView
          link={link}
          onApprove={() =>
            approveDevice(code).then(
              () => setDone(true),
              (e: Error) => setError(e.message),
            )
          }
        />
      )}
      <ErrorLine text={error} />
    </>
  );
}
