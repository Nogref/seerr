import JellyfinAPI from '@server/api/jellyfin';
import PlexTvAPI from '@server/api/plextv';
import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import { getSettings } from '@server/lib/settings';
import { getHostname } from '@server/utils/getHostname';
import { normalizeJellyfinGuid } from '@server/utils/jellyfin';

/**
 * Accounts an admin can link to a Seerr user, read from the servers
 * themselves so that no password is needed: the admin's Plex share list and
 * the Jellyfin server's user list.
 */

export interface PlexLinkCandidate {
  id: number;
  username: string;
  email: string;
  thumb: string;
}

export interface JellyfinLinkCandidate {
  id: string;
  username: string;
}

export class LinkCandidatesUnavailableError extends Error {}

/**
 * Plex accounts the configured Plex server is shared with, from the share
 * list of the admin's Plex account. Being on that list is what lets a Plex
 * user sign in on a Plex media server, so it is the same bar here.
 */
export const getPlexLinkCandidates = async (): Promise<PlexLinkCandidate[]> => {
  const settings = getSettings();
  const admin = await getRepository(User).findOne({
    select: { id: true, plexToken: true },
    where: { id: 1 },
  });

  if (!admin?.plexToken || !settings.plex.machineId) {
    throw new LinkCandidatesUnavailableError(
      'Plex is not set up: link the admin Plex account and configure the Plex server first.'
    );
  }

  const plexTv = new PlexTvAPI(admin.plexToken);
  const response = await plexTv.getUsers();

  return (response.MediaContainer.User ?? [])
    .filter((friend) =>
      friend.Server?.some(
        (server) => server.$.machineIdentifier === settings.plex.machineId
      )
    )
    .map((friend) => ({
      id: parseInt(friend.$.id),
      username: friend.$.username || friend.$.title,
      email: friend.$.email ?? '',
      thumb: friend.$.thumb,
    }))
    .filter((friend) => !isNaN(friend.id));
};

/** Every user on the configured Jellyfin/Emby server. */
export const getJellyfinLinkCandidates = async (): Promise<
  JellyfinLinkCandidate[]
> => {
  const settings = getSettings();

  if (!settings.jellyfinConfigured || !settings.jellyfin.apiKey) {
    throw new LinkCandidatesUnavailableError(
      'The Jellyfin server is not configured.'
    );
  }

  const admin = await getRepository(User).findOne({
    select: { id: true, jellyfinDeviceId: true, jellyfinUserId: true },
    where: { id: 1 },
  });

  const jellyfinClient = new JellyfinAPI(
    getHostname(),
    settings.jellyfin.apiKey,
    admin?.jellyfinDeviceId ?? ''
  );
  jellyfinClient.setUserId(admin?.jellyfinUserId ?? '');

  const response = await jellyfinClient.getUsers();

  return response.users
    .map((user) => ({
      id: normalizeJellyfinGuid(user.Id) ?? '',
      username: user.Name,
    }))
    .filter((user) => !!user.id);
};

const normalizeName = (value?: string | null): string =>
  (value ?? '').trim().toLowerCase();

/**
 * Whether a candidate account looks like it belongs to `user`, going by email
 * and user names. Only used to sort likely matches to the top for the admin to
 * confirm: names and emails prove nothing on their own.
 */
export const isLikelyMatch = (
  user: User,
  candidate: { username: string; email?: string }
): boolean => {
  const names = new Set(
    [
      user.email,
      user.email?.split('@')[0],
      user.username,
      user.plexUsername,
      user.jellyfinUsername,
    ]
      .map(normalizeName)
      .filter(Boolean)
  );

  return (
    names.has(normalizeName(candidate.username)) ||
    (!!candidate.email && names.has(normalizeName(candidate.email)))
  );
};
