# Dual sign-in build

This branch is official Seerr (`develop`) plus sign-in with both Plex and
Jellyfin at the same time. It is based on Jellyfrog's `feature-dual-sign-in`
branch, rebased onto current Seerr, with these additions:

- **Either server can be the media server.** The other one is used for sign-in
  only. Only the media server's libraries decide what shows as available.
- **One person, one account.** A user can have a Plex and a Jellyfin account
  linked, and signing in with either lands in the same account.
- **Admins can link accounts.** On a user's _Linked Accounts_ page, pick their
  Plex account from your Plex share list or their Jellyfin account from your
  Jellyfin server. No password needed.
- **Both servers can create accounts.** Each server has its own _Enable New
  … Sign-In_ switch. A Plex account must have your Plex server shared with it;
  a Jellyfin account must be able to sign in to your Jellyfin server. New
  accounts are never matched to existing users by name or email.
- **Merge duplicates.** In _Users_, tick one user and choose _Merge_ to fold
  it into another user.

No database tables are added or changed, only a few settings, so going back to
another image works after restoring your config backup.

## 1. Build the image

This build lives on the `develop` branch of your fork.

1. In the fork, go to **Settings → Actions → General** and allow Actions.
2. Under **Settings → Secrets and variables → Actions**, add `DOCKER_USERNAME`
   and `DOCKER_TOKEN`: a Docker Hub username and a read-only access token.
   Seerr builds on Docker Hardened Images, which need a free Docker account.
3. In **Actions**, run **Build dual sign-in image**. Every push to `develop`
   rebuilds the image too.

The image is published as `ghcr.io/<your-account>/seerr:dual-sign-in`. It is
built for `linux/amd64`; for an ARM server, add `linux/arm64` in
`.github/workflows/build-dual-sign-in.yml`. If the package is private, either
make it public under the package's settings or `docker login ghcr.io` on your
server.

Official Seerr's own workflows (CI, CodeQL, Cypress, docs and others) also run
on pushes to `develop`, and most of them fail on a fork because they need the
project's secrets. They change nothing; to silence them, open each one in the
**Actions** tab and choose **Disable workflow**.

**Do not use GitHub's _Sync fork_ button.** Because `develop` now has these
changes, it offers to discard them to match official Seerr. Updating to newer
Seerr means rebasing these commits onto it instead.

## 2. Switch over from the OIDC fork

1. Stop Seerr and copy your whole config folder somewhere safe.
2. Remove the table the OIDC fork created, so a future official OIDC release
   can install cleanly. With the default SQLite database (replace the path):

   ```sh
   docker run --rm -v /path/to/seerr/config:/config alpine sh -c \
     "apk add --no-cache sqlite >/dev/null && sqlite3 /config/db/db.sqlite3 \
     \"DROP TABLE IF EXISTS linked_accounts; \
     DELETE FROM migrations WHERE name = 'AddLinkedAccounts1742858484395';\""
   ```

   With Postgres, run the same two statements with `psql`, using the migration
   name `AddLinkedAccount1742858617989`.

3. Change the image in your compose file to
   `ghcr.io/<your-account>/seerr:dual-sign-in` and start Seerr.

Your current settings carry over: Plex stays the media server with the same
sign-in and new-user settings, and Jellyfin starts with sign-in and new users
off.

## 3. Turn on Jellyfin sign-in

1. **Settings → Jellyfin:** enter your Jellyfin server and an API key (from
   Jellyfin's _Dashboard → API Keys_), and save.
2. **Settings → Users:** tick _Enable Jellyfin Sign-In_. Tick _Enable New
   Jellyfin Sign-In_ too if people without a Seerr account should get one by
   signing in with Jellyfin.

Jellyfin passes the username and password to its own login, so your Authentik
LDAP still decides who gets in. While Jellyfin is only a sign-in provider, a
Jellyfin password is never copied into a local Seerr login.

## 4. Link, import and merge people

- **Someone with both accounts:** open them in _Users_, go to _Linked
  Accounts_, and use _Link Account_. Likely matches are listed first, but
  check them: names and emails can match by chance.
- **Jellyfin-only people:** _Users → Import Jellyfin Users_, or let them sign in
  if new Jellyfin sign-in is on.
- **Someone who ended up with two accounts:** tick the one to remove, choose
  _Merge_, and pick the user to keep. Their requests, issues, comments,
  watchlist and blocklist move over. Merging is refused if both users have a
  different account on the same server.

## 5. Later: making Jellyfin the media server

There is no button for this yet. With Seerr running:

1. Back up your config folder.
2. Switch the media server with the API (your API key is under _Settings →
   General_):

   ```sh
   curl -X POST http://localhost:5055/api/v1/settings/main \
     -H "X-Api-Key: YOUR_API_KEY" -H "Content-Type: application/json" \
     -d '{"mediaServerType": 2}'
   ```

   `2` is Jellyfin (`3` is Emby). User account types update on their own.

3. **Right away**, open _Settings → Jellyfin_, sync and enable your libraries,
   and run a full scan. The availability check that runs daily at 5 AM marks
   anything Jellyfin has not scanned yet as no longer available, so the scan
   has to finish first.
4. Check _Settings → Users_: Jellyfin is now the main sign-in and Plex the
   second one. Each server keeps its own new-user switch.
