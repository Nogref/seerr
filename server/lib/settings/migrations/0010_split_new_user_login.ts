import { MediaServerType } from '@server/constants/server';
import type { AllSettings } from '@server/lib/settings';

/**
 * New-user sign-in used to be a single `main.newPlexLogin` switch that applied
 * to whichever server was the media server, while the other server could
 * never create users. Both servers can now create users, so the switch is
 * split per provider, like sign-in itself was in migration 0009.
 *
 * The media server keeps the old switch's value. The other server starts with
 * new-user sign-in off, as it effectively was before.
 *
 * Migrations are re-run on every boot, so each step is guarded on the new key
 * being absent. A settings file that never finished setup is left alone, so
 * the defaults (both on) apply until setup picks a media server.
 */
const migrateSplitNewUserLogin = (settings: any): AllSettings => {
  const main = settings.main ?? {};

  // Absent means "on": that was the default for the old single switch.
  const newPlexLogin = main.newPlexLogin !== false;

  const plexIsPrimary = main.mediaServerType === MediaServerType.PLEX;
  const jellyfinIsPrimary =
    main.mediaServerType === MediaServerType.JELLYFIN ||
    main.mediaServerType === MediaServerType.EMBY;

  if (plexIsPrimary || jellyfinIsPrimary) {
    if (typeof main.plexNewUserLogin !== 'boolean') {
      main.plexNewUserLogin = newPlexLogin && plexIsPrimary;
    }

    if (typeof main.jellyfinNewUserLogin !== 'boolean') {
      main.jellyfinNewUserLogin = newPlexLogin && jellyfinIsPrimary;
    }
  }

  settings.main = main;

  return settings;
};

export default migrateSplitNewUserLogin;
