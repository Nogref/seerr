import dataSource from '@server/datasource';
import { Blocklist } from '@server/entity/Blocklist';
import Issue from '@server/entity/Issue';
import IssueComment from '@server/entity/IssueComment';
import { MediaRequest } from '@server/entity/MediaRequest';
import OverrideRule from '@server/entity/OverrideRule';
import { User } from '@server/entity/User';
import { UserPushSubscription } from '@server/entity/UserPushSubscription';
import { Watchlist } from '@server/entity/Watchlist';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import type { EntityManager, EntityTarget, ObjectLiteral } from 'typeorm';
import { In } from 'typeorm';

/**
 * Merges one user into another, for a person who ended up with two accounts,
 * for example by signing in with Plex and with Jellyfin before the accounts
 * were linked.
 *
 * Everything the removed user owns moves to the kept user: requests (as
 * requester and as modifier), issues, issue comments, watchlist and blocklist
 * entries, push subscriptions and override rules. Their Plex and Jellyfin
 * accounts are linked to the kept user, and then the removed user is deleted.
 *
 * The kept user's email, password, permissions, quotas and settings stay as
 * they are, with one exception: if the media server account comes from the
 * removed user, the kept user takes its avatar, and on a Plex media server its
 * email too, as signing in with it would.
 *
 * Runs in one transaction, so a failure leaves both users as they were.
 */

export class MergeUsersError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

/** Columns that are not loaded by default but must move with the accounts. */
const HIDDEN_ACCOUNT_COLUMNS = [
  'user.plexToken',
  'user.jellyfinDeviceId',
  'user.jellyfinAuthToken',
];

const loadUser = (manager: EntityManager, id: number) =>
  manager
    .getRepository(User)
    .createQueryBuilder('user')
    .addSelect(HIDDEN_ACCOUNT_COLUMNS)
    .where('user.id = :id', { id })
    .getOne();

/** Points every `relation` of `entity` that refers to `fromId` at `toId`. */
const reassign = async <T extends ObjectLiteral>(
  manager: EntityManager,
  entity: EntityTarget<T>,
  relation: string,
  fromId: number,
  toId: number
): Promise<number> => {
  const metadata = manager.getRepository(entity).metadata;
  const joinColumn =
    metadata.findRelationWithPropertyPath(relation)?.joinColumns[0];

  if (!joinColumn) {
    throw new Error(`${metadata.name}.${relation} is not a relation`);
  }

  const result = await manager
    .createQueryBuilder()
    .update(entity)
    .set({ [relation]: { id: toId } } as never)
    .where(
      `${manager.connection.driver.escape(joinColumn.databaseName)} = :fromId`,
      {
        fromId,
      }
    )
    .execute();

  return result.affected ?? 0;
};

export interface MergeUsersResult {
  user: User;
  moved: Record<string, number>;
}

export const mergeUsers = async (
  keepId: number,
  removeId: number
): Promise<MergeUsersResult> => {
  if (keepId === removeId) {
    throw new MergeUsersError(400, 'A user cannot be merged into itself.');
  }

  if (removeId === 1) {
    throw new MergeUsersError(
      400,
      'The owner account cannot be removed. Merge the other user into it instead.'
    );
  }

  const settings = getSettings();

  return dataSource.transaction(async (manager) => {
    const keep = await loadUser(manager, keepId);
    const remove = await loadUser(manager, removeId);

    if (!keep || !remove) {
      throw new MergeUsersError(404, 'User not found.');
    }

    if (keep.plexId && remove.plexId && keep.plexId !== remove.plexId) {
      throw new MergeUsersError(
        422,
        'Both users have a different Plex account linked. Unlink one of them first.'
      );
    }

    if (
      keep.jellyfinUserId &&
      remove.jellyfinUserId &&
      keep.jellyfinUserId !== remove.jellyfinUserId
    ) {
      throw new MergeUsersError(
        422,
        'Both users have a different Jellyfin account linked. Unlink one of them first.'
      );
    }

    const moved: Record<string, number> = {};

    moved.requests = await reassign(
      manager,
      MediaRequest,
      'requestedBy',
      remove.id,
      keep.id
    );
    moved.modifiedRequests = await reassign(
      manager,
      MediaRequest,
      'modifiedBy',
      remove.id,
      keep.id
    );
    moved.issues = await reassign(
      manager,
      Issue,
      'createdBy',
      remove.id,
      keep.id
    );
    moved.modifiedIssues = await reassign(
      manager,
      Issue,
      'modifiedBy',
      remove.id,
      keep.id
    );
    moved.issueComments = await reassign(
      manager,
      IssueComment,
      'user',
      remove.id,
      keep.id
    );
    moved.blocklist = await reassign(
      manager,
      Blocklist,
      'user',
      remove.id,
      keep.id
    );

    // A title can only be on a user's watchlist once: drop the removed user's
    // copies of titles the kept user already has.
    const watchlistRepository = manager.getRepository(Watchlist);
    const keptTitles = new Set(
      (
        await watchlistRepository.find({
          select: { id: true, tmdbId: true, mediaType: true },
          where: { requestedBy: { id: keep.id } },
        })
      ).map((item) => `${item.mediaType}:${item.tmdbId}`)
    );
    const duplicateTitles = (
      await watchlistRepository.find({
        select: { id: true, tmdbId: true, mediaType: true },
        where: { requestedBy: { id: remove.id } },
      })
    ).filter((item) => keptTitles.has(`${item.mediaType}:${item.tmdbId}`));
    if (duplicateTitles.length) {
      await watchlistRepository.delete({
        id: In(duplicateTitles.map((item) => item.id)),
      });
    }
    moved.watchlist = await reassign(
      manager,
      Watchlist,
      'requestedBy',
      remove.id,
      keep.id
    );

    // Likewise a browser can only be subscribed once per user.
    const pushRepository = manager.getRepository(UserPushSubscription);
    const keptEndpoints = new Set(
      (
        await pushRepository.find({
          select: { id: true, endpoint: true },
          where: { user: { id: keep.id } },
        })
      ).map((sub) => sub.endpoint)
    );
    const duplicateSubscriptions = (
      await pushRepository.find({
        select: { id: true, endpoint: true },
        where: { user: { id: remove.id } },
      })
    ).filter((sub) => keptEndpoints.has(sub.endpoint));
    if (duplicateSubscriptions.length) {
      await pushRepository.delete({
        id: In(duplicateSubscriptions.map((sub) => sub.id)),
      });
    }
    moved.pushSubscriptions = await reassign(
      manager,
      UserPushSubscription,
      'user',
      remove.id,
      keep.id
    );

    // Override rules name their users as a comma-separated list of IDs.
    const ruleRepository = manager.getRepository(OverrideRule);
    moved.overrideRules = 0;
    for (const rule of await ruleRepository.find()) {
      const ids = (rule.users ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);

      if (!ids.includes(String(remove.id))) {
        continue;
      }

      rule.users = Array.from(
        new Set(
          ids.map((id) => (id === String(remove.id) ? String(keep.id) : id))
        )
      ).join(',');
      await ruleRepository.save(rule);
      moved.overrideRules += 1;
    }

    // The accounts to carry over, taken before the removed user is deleted.
    const plexFromRemoved = !keep.plexId && !!remove.plexId;
    const jellyfinFromRemoved = !keep.jellyfinUserId && !!remove.jellyfinUserId;
    const takeIdentity =
      (settings.plexIsPrimary && plexFromRemoved) ||
      (settings.jellyfinIsPrimary && jellyfinFromRemoved);

    // Deleted before the kept user is saved, so that its email is free.
    await manager.getRepository(User).delete(remove.id);

    if (plexFromRemoved) {
      keep.plexId = remove.plexId;
      keep.plexUsername = remove.plexUsername;
      keep.plexToken = remove.plexToken;
    }

    if (jellyfinFromRemoved) {
      keep.jellyfinUserId = remove.jellyfinUserId;
      keep.jellyfinUsername = remove.jellyfinUsername;
      keep.jellyfinDeviceId = remove.jellyfinDeviceId;
      keep.jellyfinAuthToken = remove.jellyfinAuthToken;
    }

    if (takeIdentity) {
      keep.avatar = remove.avatar;
      keep.avatarVersion = remove.avatarVersion;

      if (settings.plexIsPrimary && remove.email) {
        keep.email = remove.email;
      }
    }

    keep.userType = keep.resolveUserType();
    const saved = await manager.getRepository(User).save(keep);

    logger.info('Merged users', {
      label: 'Users',
      keptUserId: keep.id,
      removedUserId: remove.id,
      moved,
    });

    return { user: saved, moved };
  });
};
