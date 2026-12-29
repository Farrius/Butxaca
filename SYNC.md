# Sync with a Google account

People can sign in with Google (☰ → *Sync*) and see the same expenses, categories and main currency on all their devices. Without signing in, the app works on the device only, as before.

**It is off until `src/renderer/data/cloud-config.js` is filled in.** Until then the *Sync* section doesn't show.

## Nobody else can read the data

Everything is encrypted on the device before it is sent. The database only holds scrambled text, so not even whoever manages the Firebase project can read an amount, a note or a category.

- **What the project's manager does see:** each person's email, how many items they have, and when they sync.
- **Where the key is:** on the person's devices and in the hidden folder that Google Drive gives each app. That is why Google asks for permission to manage *the app's own data* in Drive. The app can't see the person's files.
- **If the key disappears from Drive** (the person deleted the app's data there): any device that still has the expenses restores it by signing in again. If there is no such device, the expenses can't be recovered, by anyone.
- **The limit:** the app's code comes from this repository, so whoever can publish it could change it. Protect the GitHub account with two-step verification.

Why not keep everything in Drive, without Firebase? Without a server of ours, access to Drive lasts about an hour, so people would have to reconnect all the time. This way Drive is used only when signing in.

## One-time setup

Names in Google's consoles may differ slightly.

1. **Project.** [console.firebase.google.com](https://console.firebase.google.com) → create a project. Stay on the free *Spark* plan; Analytics isn't needed.
2. **Sign-in.** *Authentication* → *Sign-in method* → **Google** → enable, choose a support email, save. Open it again and copy *Web SDK configuration* → **Web client ID**.
3. **Domain.** *Authentication* → *Settings* → *Authorized domains* → add `farrius.github.io`.
4. **Return addresses.** [console.cloud.google.com/apis/credentials](https://console.cloud.google.com/apis/credentials), same project → open the *Web client* → *Authorized redirect URIs* → add these, exactly:
   - `https://farrius.github.io/Butxaca/`
   - `https://farrius.github.io/Butxaca/staging/`
   - `http://localhost:5173/` (to try it on your computer)
5. **Drive permission**, for the key. In [console.cloud.google.com](https://console.cloud.google.com), same project:
   - *APIs & Services* → *Library* → **Google Drive API** → *Enable*.
   - *Google Auth Platform* → *Data access* → *Add or remove scopes* → tick `.../auth/drive.appdata` → save.
   - *Google Auth Platform* → *Audience* → *Publish app*. While it is in *Testing*, only the people you list can sign in.
6. **Database.** *Firestore Database* → create, in *production mode*, location `eur3` (Europe). The location can't be changed later.
7. **Rules.** *Firestore Database* → *Rules* → paste [`firestore.rules`](firestore.rules) → *Publish*. **Don't skip this:** the rules stop people from reaching each other's items. Publish them again whenever that file changes.
8. **Connect the app.** *Project settings* → *Your apps* → add a **Web** app. Put its `apiKey` and `projectId`, and the client ID from step 2, in `src/renderer/data/cloud-config.js`. They are public values, not passwords.

Then merge, and try it on **staging** first: it keeps its data apart (`users-staging`).

### Check on a real iPhone before approving production

With the app on the home screen: sign in, cancel a sign-in, close and reopen the app, and open it again the next day.

## How it works

- The device's own storage is still what the app reads and writes, so it is instant and works offline. Changes wait and are sent later.
- It syncs on opening, on coming back to the app, about half a second after a change, and every minute while it is on screen.
- Expenses added on different devices are all kept. If the same thing changed on two devices, the latest change wins.
- The first time a device signs in, its expenses are added to the account's. For categories and currency, the account's win.
- Importing the same Monefy file on two devices before signing in gives duplicates. Import it on one only.
- Signing out leaves the expenses on the device.
- The desktop (Electron) app doesn't sync yet: use the website on the computer.

Code: `data/vault.js` (encryption), `data/cloud.js` (Google and the database), `data/sync.js` (what to send and bring in). Tests: `npm test`, and `npm run test:cloud` against Firebase's emulators (Java 25+; runs on every PR).
