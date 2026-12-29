// Encrypts what goes to the database, so nobody who runs it can read it.
//
// Each account has one random key. It lives on the person's devices and in the
// hidden app folder of their own Google Drive, never in our database. There, an
// item is only: a scrambled name, the key's fingerprint and the encrypted text.
const enc = new TextEncoder();
const dec = new TextDecoder();
const PAD = 256; // round sizes up, so the length of a note doesn't show

export function toBase64(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64(text) {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

/** A new account key: 256 random bits, as text. */
export const newKey = () => toBase64(crypto.getRandomValues(new Uint8Array(32)));

export const isKey = (text) => typeof text === 'string' && /^[\w-]{43}$/.test(text);

export class Vault {
  /** Open the vault of an account with its key. */
  static async open(key, uid) {
    if (!isKey(key)) throw new Error('Not a valid key');
    const master = await crypto.subtle.importKey('raw', fromBase64(key), 'HKDF', false, ['deriveBits', 'deriveKey']);
    // A separate key for each job.
    const from = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: enc.encode(`butxaca ${info}`) });
    const v = new Vault();
    v.uid = uid;
    v.content = await crypto.subtle.deriveKey(from('content'), master, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    v.names = await crypto.subtle.deriveKey(from('names'), master, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
    v.id = toBase64(await crypto.subtle.deriveBits(from('fingerprint'), master, 96)); // tells keys apart, reveals nothing
    return v;
  }

  /** Name of an item in the database: always the same for the same item, meaningless without the key. */
  async name(itemKey) {
    return toBase64(await crypto.subtle.sign('HMAC', this.names, enc.encode(itemKey)));
  }

  // Ties a text to its place: moved to another item or account, it no longer opens.
  #place(name) {
    return enc.encode(`${this.uid}/${name}`);
  }

  async seal(item) {
    const name = await this.name(item.key);
    const plain = enc.encode(JSON.stringify(item));
    const padded = new Uint8Array(Math.ceil(plain.length / PAD) * PAD).fill(32); // JSON ignores trailing spaces
    padded.set(plain);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.#place(name) }, this.content, padded));
    const out = new Uint8Array(iv.length + sealed.length);
    out.set(iv);
    out.set(sealed, iv.length);
    return { name, text: toBase64(out) };
  }

  /** The item, or null if it was damaged or tampered with. */
  async unseal(name, text) {
    try {
      const bytes = fromBase64(text);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: this.#place(name) }, this.content, bytes.slice(12));
      return JSON.parse(dec.decode(plain));
    } catch {
      return null;
    }
  }
}
