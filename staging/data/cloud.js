// Talks to Google sign-in and to the database (Firebase Auth + Firestore).
//
// Plain fetch calls to their public REST APIs instead of Firebase's library: the
// app has no build step, and this way it still opens instantly and offline.
//
// Sign-in goes to Google's page and comes back (no pop-ups, which are unreliable
// in apps added to an iPhone's home screen). Google returns a one-time proof of
// who you are; Firebase swaps it for a session that lasts until you sign out.
//
// Everything is encrypted before it leaves the device (see vault.js). The key is
// kept in the hidden folder that Google Drive gives each app: the app can't see
// the person's own files. It is only read when signing in.
import { STORAGE_PREFIX } from './env.js';
import { Vault, isKey, newKey } from './vault.js';

const ENDPOINTS = {
  google: 'https://accounts.google.com/o/oauth2/v2/auth',
  auth: 'https://identitytoolkit.googleapis.com/v1',
  token: 'https://securetoken.googleapis.com/v1',
  db: 'https://firestore.googleapis.com/v1',
  drive: 'https://www.googleapis.com',
};
const SESSION_KEY = `${STORAGE_PREFIX}session.v1`;
const VAULT_KEY = `${STORAGE_PREFIX}key.v1`; // { uid, key, old }; stays after signing out, like the expenses
const LOGIN_KEY = `${STORAGE_PREFIX}login.v1`; // sign-in in progress
const ROOT = STORAGE_PREFIX === 'butxaca.' ? 'users' : 'users-staging';
const KEY_FILE = STORAGE_PREFIX === 'butxaca.' ? 'butxaca-key.json' : 'butxaca-staging-key.json';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const LOGIN_MAX_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 20000;
const MAX_WRITES = 400; // per request

/**
 * code: 'signed-out' (must sign in again), 'offline', 'cancelled', 'denied', 'server',
 * 'no-permission' (the key's folder was not allowed), 'no-key' (the account has data but
 * its key is gone from Drive) or 'key-changed' (another device started a new key)
 */
export class CloudError extends Error {
  constructor(code, message = code) { super(message); this.code = code; }
}

const readJSON = (storage, key) => {
  try { return JSON.parse(storage.getItem(key) || 'null'); } catch { return null; }
};

function decodeJWT(jwt) {
  const b64 = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
}

export class Cloud {
  constructor(config, storage, { endpoints = ENDPOINTS, fetch: f = (...a) => fetch(...a) } = {}) {
    this.config = config;
    this.storage = storage;
    this.endpoints = endpoints;
    this.fetch = f;
  }

  get configured() {
    return !!(this.config.apiKey && this.config.projectId && this.config.clientId);
  }

  /** { uid, email } of the signed-in account, or null. */
  get user() {
    const s = readJSON(this.storage, SESSION_KEY);
    return s && this.savedKey(s.uid) ? { uid: s.uid, email: s.email } : null;
  }

  /** The account's key, if this device has it. */
  savedKey(uid) {
    const k = readJSON(this.storage, VAULT_KEY);
    return k?.uid === uid && isKey(k.key) ? k.key : null;
  }

  saveKey(uid, key) {
    this.storage.setItem(VAULT_KEY, JSON.stringify({ uid, key }));
  }

  async #vault(uid) {
    const key = this.savedKey(uid);
    if (!key) throw new CloudError('signed-out');
    if (this.vault?.key !== key || this.vault.uid !== uid) this.vault = { key, uid, open: Vault.open(key, uid) };
    return this.vault.open;
  }

  // ---------- Sign-in ----------

  /** Address of Google's sign-in page. Open it in this same tab. */
  startSignIn(returnTo) {
    const login = { state: crypto.randomUUID(), nonce: crypto.randomUUID(), returnTo, at: Date.now() };
    this.storage.setItem(LOGIN_KEY, JSON.stringify(login));
    return `${this.endpoints.google}?${new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: returnTo,
      response_type: 'id_token token',
      scope: `openid email profile ${DRIVE_SCOPE}`,
      state: login.state,
      nonce: login.nonce,
      prompt: 'select_account',
    })}`;
  }

  /**
   * Back from Google: `hash` is the part of the address after "#".
   * Returns the Google proof to pass to finishSignIn, or null if this isn't a sign-in.
   */
  readReturn(hash) {
    const p = new URLSearchParams(hash.replace(/^#/, ''));
    if (!p.has('state') || !(p.has('id_token') || p.has('error'))) return null;
    const login = readJSON(this.storage, LOGIN_KEY);
    this.storage.removeItem(LOGIN_KEY);
    // Only accept an answer to a sign-in started here, just now.
    if (!login || login.state !== p.get('state') || Date.now() - login.at > LOGIN_MAX_MS) throw new CloudError('denied', 'Unexpected sign-in');
    if (p.has('error')) throw new CloudError(p.get('error') === 'access_denied' ? 'cancelled' : 'denied', p.get('error'));
    const idToken = p.get('id_token');
    let claims = {};
    try { claims = decodeJWT(idToken); } catch { /* rejected just below */ }
    if (claims.nonce !== login.nonce) throw new CloudError('denied', 'Unexpected sign-in');
    // Google lets people untick the folder.
    if (!p.get('access_token') || !(p.get('scope') || '').split(' ').includes(DRIVE_SCOPE)) throw new CloudError('no-permission');
    return { idToken, accessToken: p.get('access_token'), returnTo: login.returnTo };
  }

  /** Swap Google's proof for a session. Nothing is saved until the caller calls saveSession. */
  async finishSignIn({ idToken, returnTo }) {
    const r = await this.#request(`${this.endpoints.auth}/accounts:signInWithIdp?key=${encodeURIComponent(this.config.apiKey)}`, {
      postBody: new URLSearchParams({ id_token: idToken, providerId: 'google.com' }).toString(),
      requestUri: returnTo,
      returnSecureToken: true,
    });
    if (!r.idToken || !r.refreshToken) throw new CloudError('denied', 'Google sign-in was not accepted');
    return { uid: r.localId, email: r.email || '', idToken: r.idToken, refreshToken: r.refreshToken, expiresAt: Date.now() + Number(r.expiresIn) * 1000 };
  }

  // ---------- The account's key, in the person's own Drive ----------

  /**
   * Get the key from Drive, or put one there: this device's if it has it, otherwise a new one.
   * If the account already has data, a new key can't read it, so that needs `startNew`.
   */
  async fetchKey(session, accessToken, { startNew = false } = {}) {
    let key = await this.#readKeyFile(accessToken);
    if (key) return key;
    const mine = this.savedKey(session.uid);
    if (!mine && !startNew && !(await this.#isEmpty(session))) throw new CloudError('no-key');
    await this.#createKeyFile(accessToken, mine || newKey());
    // Read it back: if two devices did this at once, both must end up with the first one.
    key = await this.#readKeyFile(accessToken);
    if (!key) throw new CloudError('server', 'The key was not saved');
    return key;
  }

  async #readKeyFile(accessToken) {
    const headers = { Authorization: `Bearer ${accessToken}` };
    const { files = [] } = await this.#request(`${this.endpoints.drive}/drive/v3/files?${new URLSearchParams({
      spaces: 'appDataFolder', q: `name = '${KEY_FILE}' and trashed = false`, orderBy: 'createdTime', fields: 'files(id)',
    })}`, null, headers);
    if (!files.length) return null;
    const { key } = await this.#request(`${this.endpoints.drive}/drive/v3/files/${encodeURIComponent(files[0].id)}?alt=media`, null, headers);
    if (!isKey(key)) throw new CloudError('server', 'The key in Drive is damaged');
    return key;
  }

  async #createKeyFile(accessToken, key) {
    const mark = `butxaca-${crypto.randomUUID()}`;
    const part = (o) => `--${mark}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(o)}\r\n`;
    await this.#request(`${this.endpoints.drive}/upload/drive/v3/files?uploadType=multipart&fields=id`,
      `${part({ name: KEY_FILE, parents: ['appDataFolder'] })}${part({ key })}--${mark}--`,
      { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${mark}` });
  }

  async #isEmpty({ uid, idToken }) {
    const rows = await this.#request(`${this.endpoints.db}/${this.#documents}/${ROOT}/${uid}:runQuery`,
      { structuredQuery: { from: [{ collectionId: 'items' }], limit: 1 } }, { Authorization: `Bearer ${idToken}` });
    return !rows.some((r) => r.document);
  }

  saveSession(session) {
    this.storage.setItem(SESSION_KEY, JSON.stringify(session));
  }

  signOut() {
    this.storage.removeItem(SESSION_KEY);
  }

  async #idToken(renew = false) {
    const s = readJSON(this.storage, SESSION_KEY);
    if (!s) throw new CloudError('signed-out');
    if (!renew && s.expiresAt - Date.now() > 60000) return s.idToken;
    let r;
    try {
      r = await this.#request(`${this.endpoints.token}/token?key=${encodeURIComponent(this.config.apiKey)}`, { grant_type: 'refresh_token', refresh_token: s.refreshToken });
    } catch (err) {
      // Google no longer accepts this session (account removed, access withdrawn…).
      if (/TOKEN_EXPIRED|USER_DISABLED|USER_NOT_FOUND|INVALID_REFRESH_TOKEN/.test(err.message)) {
        this.signOut();
        throw new CloudError('signed-out');
      }
      throw err;
    }
    const now = readJSON(this.storage, SESSION_KEY);
    if (now?.uid !== s.uid) throw new CloudError('signed-out'); // signed out meanwhile
    this.saveSession({ ...s, idToken: r.id_token, refreshToken: r.refresh_token || s.refreshToken, expiresAt: Date.now() + Number(r.expires_in) * 1000 });
    return r.id_token;
  }

  // ---------- Database ----------
  // One small document per expense, category or setting: users/{uid}/items/{scrambled name}
  //   c         the encrypted item: { key, data, t, deleted }
  //   k         fingerprint of the key it was encrypted with
  //   syncedAt  when the server received it
  // Inside the item, `t` is when it was last changed on a device (the newest change wins).
  // Deleted items are kept, marked as deleted, so the other devices find out.

  get #documents() {
    return `projects/${this.config.projectId}/databases/(default)/documents`;
  }

  /** Items the server received since `cursor` (all of them without one). */
  async pull(uid, cursor) {
    const vault = await this.#vault(uid);
    const rows = await this.#db(uid, `${this.#documents}/${ROOT}/${uid}:runQuery`, {
      structuredQuery: {
        from: [{ collectionId: 'items' }],
        ...(cursor && {
          where: { fieldFilter: { field: { fieldPath: 'syncedAt' }, op: 'GREATER_THAN', value: { timestampValue: cursor } } },
        }),
      },
    });
    const docs = rows.filter((r) => r.document).map(({ document: { name, fields: f } }) => ({
      name: name.slice(name.lastIndexOf('/') + 1), k: f.k?.stringValue, c: f.c?.stringValue ?? '',
    }));
    // Keys found on the first pull after signing in are old: Drive has just given us the
    // current one. A key never seen before that shows up later means that it changed.
    const others = [...new Set(docs.map((d) => d.k).filter((k) => k !== vault.id))];
    const saved = readJSON(this.storage, VAULT_KEY);
    if (!cursor) this.storage.setItem(VAULT_KEY, JSON.stringify({ ...saved, old: others }));
    else if (others.some((k) => !saved?.old?.includes(k))) throw new CloudError('key-changed');
    const items = (await Promise.all(docs.filter((d) => d.k === vault.id).map((d) => vault.unseal(d.name, d.c)))).filter(Boolean);
    // Next time, look a little further back, in case a write was still on its way.
    const readTime = rows.map((r) => r.readTime).filter(Boolean).pop();
    return { items, cursor: readTime ? new Date(Date.parse(readTime) - 60000).toISOString() : cursor };
  }

  /** Save items ({ key, data, t, deleted }). `onSaved` gets each group once the server has it. */
  async push(uid, items, onSaved) {
    const vault = await this.#vault(uid);
    for (let i = 0; i < items.length; i += MAX_WRITES) {
      const group = items.slice(i, i + MAX_WRITES);
      const sealed = await Promise.all(group.map(({ key, data, t, deleted }) => vault.seal({ key, data, t, deleted })));
      await this.#db(uid, `${this.#documents}:commit`, {
        writes: sealed.map(({ name, text }) => ({
          update: {
            name: `${this.#documents}/${ROOT}/${uid}/items/${name}`,
            fields: { c: { stringValue: text }, k: { stringValue: vault.id } },
          },
          updateTransforms: [{ fieldPath: 'syncedAt', setToServerValue: 'REQUEST_TIME' }],
        })),
      });
      onSaved(group);
    }
  }

  async #db(uid, path, body) {
    const call = async (renew) => {
      const token = await this.#idToken(renew);
      if (this.user?.uid !== uid) throw new CloudError('signed-out');
      return this.#request(`${this.endpoints.db}/${path}`, body, { Authorization: `Bearer ${token}` });
    };
    try {
      return await call(false);
    } catch (err) {
      if (err.status !== 401) throw err;
      return call(true); // the hourly pass expired early (e.g. the phone's clock is off)
    }
  }

  /** GET without a body, POST with one (JSON, unless it's already text). */
  async #request(url, body, headers = {}) {
    let res;
    let json;
    try {
      res = await this.fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers },
        ...(body && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      json = await res.json();
    } catch {
      throw new CloudError(res ? 'server' : 'offline');
    }
    if (res.ok) return json;
    const e = (Array.isArray(json) ? json[0] : json)?.error;
    const err = new CloudError(res.status === 403 ? 'denied' : 'server', e?.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
}
