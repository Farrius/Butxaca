# Sync with a Google account

People can sign in with Google (☰ → *Sync*) and see the same expenses, categories and main currency on all their devices. Without signing in, the app works on the device only, as before.

**It is off until `src/renderer/data/cloud-config.js` is filled in.** Until then the *Sync* section doesn't show.

## Why Firebase and not Google Drive

| | Drive's hidden app folder | Firebase (chosen) |
|---|---|---|
| Google asks the person for | access to the app's own data **in their Drive** | name and email |
| Stays signed in | no: without a server of ours, access lasts about an hour | yes, until they sign out |
| Where the data is | each person's Drive | our Firebase project |
| Who can read it | only the app | the person, **and whoever manages the Firebase project** |

The last row is the price: if other people use the app, their expenses are in your project. Tell them.

## One-time setup

Names in Google's consoles may differ slightly.

1. **Project.** [console.firebase.google.com](https://console.firebase.google.com) → create a project. Stay on the free *Spark* plan; Analytics isn't needed.
2. **Sign-in.** *Authentication* → *Sign-in method* → **Google** → enable, choose a support email, save. Open it again and copy *Web SDK configuration* → **Web client ID**.
3. **Domain.** *Authentication* → *Settings* → *Authorized domains* → add `farrius.github.io`.
4. **Return addresses.** [console.cloud.google.com/apis/credentials](https://console.cloud.google.com/apis/credentials), same project → open the *Web client* → *Authorized redirect URIs* → add these, exactly:
   - `https://farrius.github.io/Butxaca/`
   - `https://farrius.github.io/Butxaca/staging/`
   - `http://localhost:5173/` (to try it on your computer)
5. **Database.** *Firestore Database* → create, in *production mode*, location `eur3` (Europe). The location can't be changed later.
6. **Rules.** *Firestore Database* → *Rules* → paste [`firestore.rules`](firestore.rules) → *Publish*. **Don't skip this:** the rules are what keeps each person's data private. Publish them again whenever that file changes.
7. **Connect the app.** *Project settings* → *Your apps* → add a **Web** app. Put its `apiKey` and `projectId`, and the client ID from step 2, in `src/renderer/data/cloud-config.js`. They are public values, not passwords.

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

Code: `data/cloud.js` (Google and the database), `data/sync.js` (what to send and bring in). Tests: `npm test`, and `npm run test:cloud` against Firebase's emulators (Java 25+; runs on every PR).
