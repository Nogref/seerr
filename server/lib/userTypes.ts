import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';

/**
 * Brings every stored `userType` in line with the user's linked accounts and
 * the current media server.
 *
 * A user linked to both Plex and Jellyfin takes the media server's type (see
 * `User.resolveUserType`), so when the media server changes, for example from
 * Plex to Jellyfin, their stored type goes stale. This runs at startup and
 * whenever the media server type is changed through the settings API.
 *
 * Users without any media server account are left alone: their type is
 * whatever they were created with, and there is nothing to derive it from.
 *
 * Returns the number of users that were updated.
 */
export const syncUserTypes = async (): Promise<number> => {
  if (!getSettings().plexIsPrimary && !getSettings().jellyfinIsPrimary) {
    return 0;
  }

  const userRepository = getRepository(User);
  const users = await userRepository.find({
    select: { id: true, userType: true, plexId: true, jellyfinUserId: true },
  });

  let updated = 0;

  for (const user of users) {
    if (!user.plexId && !user.jellyfinUserId) {
      continue;
    }

    const userType = user.resolveUserType();

    if (userType !== user.userType) {
      await userRepository.update(user.id, { userType });
      updated += 1;
    }
  }

  if (updated > 0) {
    logger.info(`Updated the account type of ${updated} user(s)`, {
      label: 'Users',
    });
  }

  return updated;
};
