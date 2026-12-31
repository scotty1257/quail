import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

/** The address quail web answers at in the tests, which every passkey here is made for. */
export const ORIGIN = 'https://quail.example';
export const RP_ID = 'quail.example';

export const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();

/** A passkey on a fake authenticator: a P-256 key, a credential id and a signature counter. */
export class Authenticator {
  readonly id = randomBytes(16);
  private readonly key: KeyObject;
  private readonly publicJwk: { x: string; y: string };
  counter = 0;

  /** `rpId`: the host the passkey is made for. */
  constructor(readonly rpId = RP_ID) {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = pair.privateKey;
    this.publicJwk = pair.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  }

  /** The public key in the form a registration hands to the server. */
  publicKey(): Uint8Array {
    return isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(this.publicJwk.x, 'base64url')],
        [-3, Buffer.from(this.publicJwk.y, 'base64url')],
      ]),
    );
  }

  /** `verified`: the person showed that it is them, by their finger, their face or a code. */
  private authData(withCredential: boolean, verified = true): Buffer {
    const flags = 0x01 | (verified ? 0x04 : 0) | (withCredential ? 0x40 : 0);
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const head = Buffer.concat([sha256(this.rpId), Buffer.from([flags]), count]);
    if (!withCredential) return head;
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.id.length);
    return Buffer.concat([head, Buffer.alloc(16), len, this.id, Buffer.from(this.publicKey())]);
  }

  register(challenge: string, origin = ORIGIN) {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }));
    const attestation = isoCBOR.encode(
      new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', this.authData(true)],
      ]) as never,
    );
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientData),
        attestationObject: b64url(attestation),
        transports: ['internal'],
      },
      clientExtensionResults: {},
    };
  }

  /** An assertion for `challenge`; the counter goes up first, as a real authenticator's does. */
  assert(challenge: string, origin = ORIGIN, { verified = true } = {}) {
    this.counter += 1;
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }));
    const authData = this.authData(false, verified);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.key);
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
      },
      clientExtensionResults: {},
    };
  }

  /** The same as navigator.credentials.get() gives it to a page. */
  credential(challenge: string) {
    const { id, type, response } = this.assert(challenge);
    const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'base64url')).buffer;
    return {
      ...{ id, type, rawId: bytes(id), getClientExtensionResults: () => ({}) },
      response: Object.fromEntries(Object.entries(response).map(([name, text]) => [name, bytes(text)])),
    };
  }
}
