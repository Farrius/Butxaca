// Which Firebase project keeps the synced data. See SYNC.md for how to create it.
// These values are public by design (every visitor's browser needs them): what
// protects the data is firestore.rules, not hiding them.
// While any of them is empty, the app works on this device only and shows no sign-in.
export const CLOUD_CONFIG = {
  apiKey: '', // Project settings → General → Your apps → apiKey
  projectId: '', // Project settings → General → Project ID
  clientId: '', // Authentication → Sign-in method → Google → Web SDK configuration → Web client ID
};
