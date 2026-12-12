import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MediaServerType } from '@server/constants/server';
import migrateSplitAuthProviders from './migrations/0009_split_auth_providers';
import migrateSplitNewUserLogin from './migrations/0010_split_new_user_login';

/**
 * Migrations are re-run on every boot, so the guards matter as much as the
 * mapping: an admin's choice must never be silently reverted on restart.
 */
describe('settings migration: split auth providers', () => {
  it('enables only Plex sign-in for a Plex install', () => {
    const migrated = migrateSplitAuthProviders({
      main: { mediaServerType: MediaServerType.PLEX, mediaServerLogin: true },
    });

    assert.strictEqual(migrated.main.plexLogin, true);
    assert.strictEqual(migrated.main.jellyfinLogin, false);
  });

  it('enables only Jellyfin sign-in for a Jellyfin install', () => {
    const migrated = migrateSplitAuthProviders({
      main: {
        mediaServerType: MediaServerType.JELLYFIN,
        mediaServerLogin: true,
      },
    });

    assert.strictEqual(migrated.main.plexLogin, false);
    assert.strictEqual(migrated.main.jellyfinLogin, true);
  });

  it('enables only Jellyfin sign-in for an Emby install', () => {
    const migrated = migrateSplitAuthProviders({
      main: { mediaServerType: MediaServerType.EMBY, mediaServerLogin: true },
    });

    assert.strictEqual(migrated.main.plexLogin, false);
    assert.strictEqual(migrated.main.jellyfinLogin, true);
  });

  it('carries a disabled media server sign-in across to both providers', () => {
    const migrated = migrateSplitAuthProviders({
      main: { mediaServerType: MediaServerType.PLEX, mediaServerLogin: false },
    });

    assert.strictEqual(migrated.main.plexLogin, false);
    assert.strictEqual(migrated.main.jellyfinLogin, false);
  });

  it('treats an absent mediaServerLogin as enabled', () => {
    const migrated = migrateSplitAuthProviders({
      main: { mediaServerType: MediaServerType.PLEX },
    });

    assert.strictEqual(migrated.main.plexLogin, true);
  });

  it('leaves an admin choice alone when re-run', () => {
    // A Plex install where the admin has since turned Plex sign-in off and
    // added Jellyfin as a second provider.
    const settings = {
      main: {
        mediaServerType: MediaServerType.PLEX,
        mediaServerLogin: true,
        plexLogin: false,
        jellyfinLogin: true,
      },
    };

    const migrated = migrateSplitAuthProviders(structuredClone(settings));

    assert.strictEqual(migrated.main.plexLogin, false);
    assert.strictEqual(migrated.main.jellyfinLogin, true);
  });

  it('leaves both providers unset when setup never finished', () => {
    // Deriving from NOT_CONFIGURED would disable both, and setup itself never
    // sets either flag — the install could not sign in to its own first admin.
    const migrated = migrateSplitAuthProviders({
      main: {
        mediaServerType: MediaServerType.NOT_CONFIGURED,
        mediaServerLogin: true,
      },
    });

    assert.strictEqual(migrated.main.plexLogin, undefined);
    assert.strictEqual(migrated.main.jellyfinLogin, undefined);
  });

  it('is idempotent', () => {
    const settings = {
      main: { mediaServerType: MediaServerType.EMBY, mediaServerLogin: true },
    };

    const once = migrateSplitAuthProviders(structuredClone(settings));
    const twice = migrateSplitAuthProviders(structuredClone(once));

    assert.deepStrictEqual(twice, once);
  });
});

describe('settings migration: split new-user sign-in', () => {
  it('keeps new Plex users on a Plex install and leaves Jellyfin off', () => {
    const migrated = migrateSplitNewUserLogin({
      main: { mediaServerType: MediaServerType.PLEX, newPlexLogin: true },
    });

    assert.strictEqual(migrated.main.plexNewUserLogin, true);
    assert.strictEqual(migrated.main.jellyfinNewUserLogin, false);
  });

  it('carries the switch to Jellyfin on a Jellyfin install', () => {
    const migrated = migrateSplitNewUserLogin({
      main: { mediaServerType: MediaServerType.JELLYFIN, newPlexLogin: false },
    });

    assert.strictEqual(migrated.main.plexNewUserLogin, false);
    assert.strictEqual(migrated.main.jellyfinNewUserLogin, false);
  });

  it('treats an absent newPlexLogin as enabled', () => {
    const migrated = migrateSplitNewUserLogin({
      main: { mediaServerType: MediaServerType.EMBY },
    });

    assert.strictEqual(migrated.main.jellyfinNewUserLogin, true);
  });

  it('leaves an admin choice alone when re-run', () => {
    const migrated = migrateSplitNewUserLogin({
      main: {
        mediaServerType: MediaServerType.PLEX,
        newPlexLogin: true,
        plexNewUserLogin: false,
        jellyfinNewUserLogin: true,
      },
    });

    assert.strictEqual(migrated.main.plexNewUserLogin, false);
    assert.strictEqual(migrated.main.jellyfinNewUserLogin, true);
  });

  it('leaves an install that never finished setup on the defaults', () => {
    const migrated = migrateSplitNewUserLogin({
      main: { mediaServerType: MediaServerType.NOT_CONFIGURED },
    });

    assert.strictEqual(migrated.main.plexNewUserLogin, undefined);
    assert.strictEqual(migrated.main.jellyfinNewUserLogin, undefined);
  });
});
