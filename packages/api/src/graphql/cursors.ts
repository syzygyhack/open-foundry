/**
 * Where a page of a list ended, for the client to go on from. It holds the values that the list is ordered by, which the
 * client may not have asked for and the audit then does not know of. So it is encrypted.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { OpenFoundryError } from '@openfoundry/spi';

const CIPHER = 'aes-256-gcm';
const [IV, TAG] = [12, 16];

export class Cursors {
  constructor(private readonly key: Uint8Array) {}

  /** Those of one list. One of another tenant, type, filter or order is refused. */
  of(...list: unknown[]): { seal(place: string): string; open(cursor: string): string } {
    const belongsTo = Buffer.from(JSON.stringify(list, sorted));
    return {
      seal: (place) => {
        const iv = randomBytes(IV);
        const cipher = createCipheriv(CIPHER, this.key, iv);
        cipher.setAAD(belongsTo);
        // With spaces at the end, as the length would tell something about the values.
        const text = Buffer.from(place);
        const body = Buffer.concat([cipher.update(text), cipher.update(' '.repeat(-text.length & 63)), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
      },
      open: (cursor) => {
        try {
          const all = Buffer.from(cursor, 'base64url');
          const decipher = createDecipheriv(CIPHER, this.key, all.subarray(0, IV), { authTagLength: TAG });
          decipher.setAAD(belongsTo);
          decipher.setAuthTag(all.subarray(IV, IV + TAG));
          return Buffer.concat([decipher.update(all.subarray(IV + TAG)), decipher.final()]).toString('utf8').trimEnd();
        } catch {
          throw new OpenFoundryError({ code: 'VALIDATION_ERROR', category: 'validation', message: 'This cursor is not one of this list with this filter and order' });
        }
      },
    };
  }
}

/** The same filter can be written with its parts in another order. */
function sorted(_key: string, value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
}
