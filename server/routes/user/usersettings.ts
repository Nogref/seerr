import JellyfinAPI from '@server/api/jellyfin';
import PlexTvAPI from '@server/api/plextv';
import { ApiErrorCode } from '@server/constants/error';
import { UserType } from '@server/constants/user';
import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import { UserSettings } from '@server/entity/UserSettings';
import type {
  UserSettingsGeneralResponse,
  UserSettingsNotificationsResponse,
} from '@server/interfaces/api/userSettingsInterfaces';
import type {
  JellyfinLinkCandidate,
  PlexLinkCandidate,
} from '@server/lib/linkCandidates';
import {
  LinkCandidatesUnavailableError,
  getJellyfinLinkCandidates,
  getPlexLinkCandidates,
  isLikelyMatch,
} from '@server/lib/linkCandidates';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { isAuthenticated } from '@server/middleware/auth';
import { quickConnectSecret } from '@server/routes/auth';
import { ApiError } from '@server/types/error';
import { getHostname } from '@server/utils/getHostname';
import { normalizeJellyfinGuid } from '@server/utils/jellyfin';
import {
  isOwnProfile,
  isOwnProfileOrAdmin,
} from '@server/utils/profileMiddleware';
import { Router } from 'express';
import { sortBy } from 'lodash';
import net from 'net';
import { IsNull, Not } from 'typeorm';
import { canMakePermissionsChange, canModifyUser } from '.';

const userSettingsRoutes = Router({ mergeParams: true });

/**
 * Whether the user would still be able to sign in after unlinking `provider`.
 * A local password counts, and so does an account on the other provider.
 */
const hasRemainingLoginMethod = (
  user: User,
  provider: 'plex' | 'jellyfin'
): boolean => {
  if (user.email && user.password) {
    return true;
  }

  const settings = getSettings();

  return provider === 'plex'
    ? !!user.jellyfinUserId && settings.jellyfinLoginEnabled
    : !!user.plexId && settings.plexLoginEnabled;
};

userSettingsRoutes.get<{ id: string }, UserSettingsGeneralResponse>(
  '/main',
  isOwnProfileOrAdmin(),
  async (req, res, next) => {
    const {
      main: { defaultQuotas },
    } = getSettings();
    const userRepository = getRepository(User);

    try {
      const user = await userRepository.findOne({
        where: { id: Number(req.params.id) },
      });

      if (!user) {
        return next({ status: 404, message: 'User not found.' });
      }

      return res.status(200).json({
        username: user.username,
        email: user.email,
        locale: user.settings?.locale,
        discoverRegion: user.settings?.discoverRegion,
        streamingRegion: user.settings?.streamingRegion,
        originalLanguage: user.settings?.originalLanguage,
        movieQuotaLimit: user.movieQuotaLimit,
        movieQuotaDays: user.movieQuotaDays,
        tvQuotaLimit: user.tvQuotaLimit,
        tvQuotaDays: user.tvQuotaDays,
        globalMovieQuotaDays: defaultQuotas.movie.quotaDays,
        globalMovieQuotaLimit: defaultQuotas.movie.quotaLimit,
        globalTvQuotaDays: defaultQuotas.tv.quotaDays,
        globalTvQuotaLimit: defaultQuotas.tv.quotaLimit,
        watchlistSyncMovies: user.settings?.watchlistSyncMovies,
        watchlistSyncTv: user.settings?.watchlistSyncTv,
      });
    } catch (e) {
      next({ status: 500, message: e.message });
    }
  }
);

userSettingsRoutes.post<
  { id: string },
  UserSettingsGeneralResponse,
  UserSettingsGeneralResponse
>('/main', isOwnProfileOrAdmin(), async (req, res, next) => {
  const userRepository = getRepository(User);

  try {
    const user = await userRepository.findOne({
      where: { id: Number(req.params.id) },
    });

    if (!user) {
      return next({ status: 404, message: 'User not found.' });
    }

    // "Owner" user settings cannot be modified by other users
    if (user.id === 1 && req.user?.id !== 1) {
      return next({
        status: 403,
        message: "You do not have permission to modify this user's settings.",
      });
    }

    if (!canModifyUser(user, req.user)) {
      return next({
        status: 403,
        message: "You do not have permission to modify this user's settings.",
      });
    }

    const oldEmail = user.email;
    user.username = req.body.username;
    // Plex owns the email only where Plex sign-in rewrites it, which is on a
    // Plex media server. A user whose type is PLEX because Plex is merely their
    // only account on a Jellyfin/Emby install must still be able to change it.
    if (user.userType !== UserType.PLEX || !getSettings().plexIsPrimary) {
      user.email = req.body.email || user.jellyfinUsername || user.email;
    }

    const existingUser = await userRepository.findOne({
      where: { email: user.email, id: Not(user.id) },
    });

    if (oldEmail !== user.email && existingUser) {
      throw new ApiError(400, ApiErrorCode.InvalidEmail);
    }

    // Update quota values only if the user has the correct permissions
    if (
      !user.hasPermission(Permission.MANAGE_USERS) &&
      req.user?.id !== user.id
    ) {
      user.movieQuotaDays = req.body.movieQuotaDays;
      user.movieQuotaLimit = req.body.movieQuotaLimit;
      user.tvQuotaDays = req.body.tvQuotaDays;
      user.tvQuotaLimit = req.body.tvQuotaLimit;
    }

    if (!user.settings) {
      user.settings = new UserSettings({
        user: req.user,
        locale: req.body.locale,
        discoverRegion: req.body.discoverRegion,
        streamingRegion: req.body.streamingRegion,
        originalLanguage: req.body.originalLanguage,
        watchlistSyncMovies: req.body.watchlistSyncMovies,
        watchlistSyncTv: req.body.watchlistSyncTv,
      });
    } else {
      user.settings.locale = req.body.locale;
      user.settings.discoverRegion = req.body.discoverRegion;
      user.settings.streamingRegion = req.body.streamingRegion;
      user.settings.originalLanguage = req.body.originalLanguage;
      user.settings.watchlistSyncMovies = req.body.watchlistSyncMovies;
      user.settings.watchlistSyncTv = req.body.watchlistSyncTv;
    }

    const savedUser = await userRepository.save(user);

    return res.status(200).json({
      username: savedUser.username,
      locale: savedUser.settings?.locale,
      discoverRegion: savedUser.settings?.discoverRegion,
      streamingRegion: savedUser.settings?.streamingRegion,
      originalLanguage: savedUser.settings?.originalLanguage,
      watchlistSyncMovies: savedUser.settings?.watchlistSyncMovies,
      watchlistSyncTv: savedUser.settings?.watchlistSyncTv,
      email: savedUser.email,
    });
  } catch (e) {
    if (e.errorCode) {
      return next({
        status: e.statusCode,
        message: e.errorCode,
      });
    }
    return next({ status: 500, message: e.message });
  }
});

userSettingsRoutes.get<{ id: string }, { hasPassword: boolean }>(
  '/password',
  isOwnProfileOrAdmin(),
  async (req, res, next) => {
    const userRepository = getRepository(User);

    try {
      const user = await userRepository.findOne({
        where: { id: Number(req.params.id) },
        select: ['id', 'password'],
      });

      if (!user) {
        return next({ status: 404, message: 'User not found.' });
      }

      return res.status(200).json({ hasPassword: !!user.password });
    } catch (e) {
      next({ status: 500, message: e.message });
    }
  }
);

userSettingsRoutes.post<
  { id: string },
  null,
  { currentPassword?: string; newPassword: string }
>('/password', isOwnProfileOrAdmin(), async (req, res, next) => {
  const userRepository = getRepository(User);

  try {
    const user = await userRepository.findOne({
      where: { id: Number(req.params.id) },
    });

    const userWithPassword = await userRepository.findOne({
      select: ['id', 'password'],
      where: { id: Number(req.params.id) },
    });

    if (!user || !userWithPassword) {
      return next({ status: 404, message: 'User not found.' });
    }

    if (req.body.newPassword.length < 8) {
      return next({
        status: 400,
        message: 'Password must be at least 8 characters.',
      });
    }

    if (
      (user.id === 1 && req.user?.id !== 1) ||
      (user.hasPermission(Permission.ADMIN) &&
        user.id !== req.user?.id &&
        req.user?.id !== 1)
    ) {
      return next({
        status: 403,
        message: "You do not have permission to modify this user's password.",
      });
    }

    // If the user has the permission to manage users and they are not
    // editing themselves, we will just set the new password
    if (
      req.user?.hasPermission(Permission.MANAGE_USERS) &&
      req.user?.id !== user.id
    ) {
      await user.setPassword(req.body.newPassword);
      await userRepository.save(user);
      logger.debug('Password overriden by user.', {
        label: 'User Settings',
        userEmail: user.email,
        changingUser: req.user.email,
      });
      return res.status(204).send();
    }

    // If the user has a password, we need to check the currentPassword is correct
    if (
      userWithPassword.password &&
      (!req.body.currentPassword ||
        !(await userWithPassword.passwordMatch(req.body.currentPassword)))
    ) {
      logger.debug(
        'Attempt to change password for user failed. Invalid current password provided.',
        { label: 'User Settings', userEmail: user.email }
      );
      return next({ status: 403, message: 'Current password is invalid.' });
    }

    await user.setPassword(req.body.newPassword);
    await userRepository.save(user);

    return res.status(204).send();
  } catch (e) {
    next({ status: 500, message: e.message });
  }
});

userSettingsRoutes.post<{ authToken: string }>(
  '/linked-accounts/plex',
  isOwnProfile(),
  async (req, res) => {
    const settings = getSettings();
    const userRepository = getRepository(User);

    if (!req.user) {
      return res.status(404).json({ code: ApiErrorCode.Unauthorized });
    }
    if (!settings.plexLinkEnabled) {
      return res.status(500).json({ message: 'Plex login is disabled' });
    }

    // First we need to use this auth token to get the user's email from plex.tv
    const plextv = new PlexTvAPI(req.body.authToken);
    const account = await plextv.getUser();

    // Do not allow linking of an already linked account
    if (await userRepository.exist({ where: { plexId: account.id } })) {
      return res.status(422).json({
        message: 'This Plex account is already linked to a Seerr user',
      });
    }

    const user = req.user;

    // On a Plex media server, Plex sign-in rewrites the user's email from
    // plex.tv, so the two must already agree. As a secondary provider Plex
    // never touches the email, which belongs to the primary identity. Stored
    // emails are lowercased, so compare them that way.
    if (settings.plexIsPrimary && user.email !== account.email.toLowerCase()) {
      return res.status(422).json({
        message:
          'This Plex account is registered under a different email address.',
      });
    }

    // valid plex user found, link to current user
    user.plexId = account.id;
    user.plexUsername = account.username;
    user.plexToken = account.authToken;
    user.userType = user.resolveUserType();
    await userRepository.save(user);

    return res.status(204).send();
  }
);

userSettingsRoutes.delete<{ id: string }>(
  '/linked-accounts/plex',
  isOwnProfileOrAdmin(),
  async (req, res) => {
    const userRepository = getRepository(User);

    // No provider check: unlinking only clears Seerr's copy of the account and
    // never contacts Plex. A Plex account can be linked before any Plex server
    // is configured, so requiring one here would make that link permanent.
    try {
      const user = await userRepository
        .createQueryBuilder('user')
        .addSelect('user.password')
        .where({
          id: Number(req.params.id),
        })
        .getOne();

      if (!user) {
        return res.status(404).json({ message: 'User not found.' });
      }

      if (user.id === 1) {
        return res.status(400).json({
          message:
            'Cannot unlink media server accounts for the primary administrator.',
        });
      }

      if (!canModifyUser(user, req.user)) {
        return res.status(403).json({
          message: "You do not have permission to modify this user's settings.",
        });
      }

      if (!hasRemainingLoginMethod(user, 'plex')) {
        return res.status(400).json({
          message:
            'User has no other way to sign in: set a local password or link another enabled sign-in provider first.',
        });
      }

      user.plexId = null;
      user.plexUsername = null;
      user.plexToken = null;
      user.userType = user.resolveUserType();
      await userRepository.save(user);

      return res.status(204).send();
    } catch (e) {
      return res.status(500).json({ message: e.message });
    }
  }
);

userSettingsRoutes.post<{ username: string; password: string }>(
  '/linked-accounts/jellyfin',
  isOwnProfile(),
  async (req, res) => {
    const settings = getSettings();
    const userRepository = getRepository(User);

    if (!req.user) {
      return res.status(401).json({ code: ApiErrorCode.Unauthorized });
    }
    if (!settings.jellyfinLinkEnabled) {
      return res
        .status(500)
        .json({ message: 'Jellyfin/Emby login is disabled' });
    }

    // Do not allow linking of an already linked account
    if (
      await userRepository.exist({
        where: { jellyfinUsername: req.body.username },
      })
    ) {
      return res.status(422).json({
        message: 'The specified account is already linked to a Seerr user',
      });
    }

    const hostname = getHostname();
    const deviceId = Buffer.from(
      req.user?.id === 1 ? 'BOT_seerr' : `BOT_seerr_${req.user.username ?? ''}`
    ).toString('base64');

    const jellyfinserver = new JellyfinAPI(hostname, undefined, deviceId);

    const ip = req.ip;
    let clientIp: string | undefined;
    if (ip) {
      if (net.isIPv4(ip)) {
        clientIp = ip;
      } else if (net.isIPv6(ip)) {
        clientIp = ip.startsWith('::ffff:') ? ip.substring(7) : ip;
      }
    }

    try {
      const account = await jellyfinserver.login(
        req.body.username,
        req.body.password,
        clientIp
      );

      // Do not allow linking of an already linked account
      if (
        await userRepository.exist({
          where: { jellyfinUserId: account.User.Id },
        })
      ) {
        return res.status(422).json({
          message: 'The specified account is already linked to a Seerr user',
        });
      }

      const user = req.user;

      // valid jellyfin user found, link to current user
      user.jellyfinUserId = account.User.Id;
      user.jellyfinUsername = account.User.Name;
      user.jellyfinAuthToken = account.AccessToken;
      user.jellyfinDeviceId = deviceId;
      user.userType = user.resolveUserType();
      await userRepository.save(user);

      return res.status(204).send();
    } catch (e) {
      logger.error('Failed to link account to user.', {
        label: 'API',
        ip: req.ip,
        error: e,
      });
      if (
        e instanceof ApiError &&
        e.errorCode === ApiErrorCode.InvalidCredentials
      ) {
        return res.status(401).json({ code: e.errorCode });
      }

      return res.status(500).send();
    }
  }
);

userSettingsRoutes.delete<{ id: string }>(
  '/linked-accounts/jellyfin',
  isOwnProfileOrAdmin(),
  async (req, res) => {
    const userRepository = getRepository(User);

    // No provider check, as for Plex: unlinking never contacts the server.
    try {
      const user = await userRepository
        .createQueryBuilder('user')
        .addSelect('user.password')
        .where({
          id: Number(req.params.id),
        })
        .getOne();

      if (!user) {
        return res.status(404).json({ message: 'User not found.' });
      }

      if (user.id === 1) {
        return res.status(400).json({
          message:
            'Cannot unlink media server accounts for the primary administrator.',
        });
      }

      if (!canModifyUser(user, req.user)) {
        return res.status(403).json({
          message: "You do not have permission to modify this user's settings.",
        });
      }

      if (!hasRemainingLoginMethod(user, 'jellyfin')) {
        return res.status(400).json({
          message:
            'User has no other way to sign in: set a local password or link another enabled sign-in provider first.',
        });
      }

      user.jellyfinUserId = null;
      user.jellyfinUsername = null;
      user.jellyfinAuthToken = null;
      user.jellyfinDeviceId = null;
      user.userType = user.resolveUserType();
      await userRepository.save(user);

      return res.status(204).send();
    } catch (e) {
      return res.status(500).json({ message: e.message });
    }
  }
);

userSettingsRoutes.post<{ secret: string }>(
  '/linked-accounts/jellyfin/quickconnect',
  isOwnProfile(),
  async (req, res) => {
    const settings = getSettings();
    const userRepository = getRepository(User);

    if (!req.user) {
      return res.status(401).json({ code: ApiErrorCode.Unauthorized });
    }

    const result = quickConnectSecret.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ message: 'Invalid secret format' });
    }

    const { secret } = result.data;

    if (!settings.jellyfinLinkEnabled) {
      return res
        .status(500)
        .json({ message: 'Jellyfin/Emby login is disabled' });
    }

    if (!settings.jellyfinQuickConnectAvailable) {
      return res
        .status(403)
        .json({ message: 'Quick Connect is only supported by Jellyfin.' });
    }

    const hostname = getHostname();
    const jellyfinServer = new JellyfinAPI(hostname);

    try {
      const account = await jellyfinServer.authenticateQuickConnect(secret);

      if (
        await userRepository.exist({
          where: { jellyfinUserId: account.User.Id },
        })
      ) {
        return res.status(422).json({
          message: 'The specified account is already linked to a Seerr user',
        });
      }

      const user = req.user;
      const deviceId = Buffer.from(
        user.id === 1 ? 'BOT_seerr' : `BOT_seerr_${user.username ?? ''}`
      ).toString('base64');

      user.jellyfinUserId = account.User.Id;
      user.jellyfinUsername = account.User.Name;
      user.jellyfinAuthToken = account.AccessToken;
      user.jellyfinDeviceId = deviceId;
      user.userType = user.resolveUserType();
      await userRepository.save(user);

      return res.status(204).send();
    } catch (e) {
      logger.error('Failed to link account with Quick Connect.', {
        label: 'API',
        ip: req.ip,
        error: e,
      });

      const status = e instanceof ApiError ? e.statusCode : 500;
      return res.status(status).send();
    }
  }
);

/**
 * Linking by an admin. A user linking their own account proves they own it by
 * signing in to it; an admin instead picks from the accounts the servers
 * already trust: the Plex share list, or the Jellyfin server's users. Only
 * admins may do this, since a linked account can sign in as the user.
 */

/** Loads the target user, or answers why the requester may not link for them. */
const loadLinkTarget = async (
  req: { params: { id: string }; user?: User },
  res: { status: (code: number) => { json: (body: unknown) => unknown } }
): Promise<User | null> => {
  const user = await getRepository(User).findOne({
    where: { id: Number(req.params.id) },
  });

  if (!user) {
    res.status(404).json({ message: 'User not found.' });
    return null;
  }

  if (!canModifyUser(user, req.user)) {
    res.status(403).json({
      message: "You do not have permission to modify this user's settings.",
    });
    return null;
  }

  return user;
};

const sendCandidateError = (
  e: unknown,
  res: { status: (code: number) => { json: (body: unknown) => unknown } }
) => {
  if (e instanceof LinkCandidatesUnavailableError) {
    return res.status(400).json({ message: e.message });
  }

  logger.error('Failed to list accounts to link', {
    label: 'API',
    errorMessage: e instanceof Error ? e.message : String(e),
  });
  return res.status(502).json({ message: 'Unable to reach the server.' });
};

userSettingsRoutes.get<{ id: string }>(
  '/linked-accounts/plex/candidates',
  isAuthenticated(Permission.ADMIN),
  async (req, res) => {
    const user = await loadLinkTarget(req, res);
    if (!user) return;

    try {
      const candidates = await getPlexLinkCandidates();
      const linkedIds = new Set(
        (
          await getRepository(User).find({
            select: { id: true, plexId: true },
            where: { plexId: Not(IsNull()) },
          })
        ).map((linked) => linked.plexId)
      );

      return res.status(200).json(
        sortBy(
          candidates
            .filter((candidate) => !linkedIds.has(candidate.id))
            .map((candidate) => ({
              ...candidate,
              suggested: isLikelyMatch(user, candidate),
            })),
          [(c) => !c.suggested, (c) => c.username.toLowerCase()]
        )
      );
    } catch (e) {
      return sendCandidateError(e, res);
    }
  }
);

userSettingsRoutes.get<{ id: string }>(
  '/linked-accounts/jellyfin/candidates',
  isAuthenticated(Permission.ADMIN),
  async (req, res) => {
    const user = await loadLinkTarget(req, res);
    if (!user) return;

    try {
      const candidates = await getJellyfinLinkCandidates();
      const linkedIds = new Set(
        (
          await getRepository(User).find({
            select: { id: true, jellyfinUserId: true },
            where: { jellyfinUserId: Not(IsNull()) },
          })
        ).map((linked) => normalizeJellyfinGuid(linked.jellyfinUserId))
      );

      return res.status(200).json(
        sortBy(
          candidates
            .filter((candidate) => !linkedIds.has(candidate.id))
            .map((candidate) => ({
              ...candidate,
              suggested: isLikelyMatch(user, candidate),
            })),
          [(c) => !c.suggested, (c) => c.username.toLowerCase()]
        )
      );
    } catch (e) {
      return sendCandidateError(e, res);
    }
  }
);

userSettingsRoutes.post<{ id: string }, unknown, { plexId?: number }>(
  '/linked-accounts/plex/admin',
  isAuthenticated(Permission.ADMIN),
  async (req, res) => {
    const settings = getSettings();
    const userRepository = getRepository(User);

    if (!settings.plexLinkEnabled) {
      return res.status(400).json({ message: 'Plex sign-in is disabled.' });
    }

    const plexId = Number(req.body.plexId);
    if (!Number.isInteger(plexId) || plexId <= 0) {
      return res
        .status(400)
        .json({ message: 'A Plex account ID is required.' });
    }

    const user = await loadLinkTarget(req, res);
    if (!user) return;

    if (user.plexId) {
      return res
        .status(422)
        .json({ message: 'This user already has a Plex account linked.' });
    }

    if (await userRepository.exists({ where: { plexId } })) {
      return res.status(422).json({
        message: 'This Plex account is already linked to a Seerr user.',
      });
    }

    let candidate: PlexLinkCandidate | undefined;
    try {
      candidate = (await getPlexLinkCandidates()).find((c) => c.id === plexId);
    } catch (e) {
      return sendCandidateError(e, res);
    }

    if (!candidate) {
      return res.status(404).json({
        message: 'This Plex account does not have access to your Plex server.',
      });
    }

    if (settings.plexIsPrimary) {
      // On a Plex media server, Plex sign-in rewrites the user's email and
      // avatar from plex.tv, so take them now. The email must be free, or the
      // next sign-in would fail.
      const email = candidate.email.toLowerCase();

      if (
        email &&
        email !== user.email &&
        (await userRepository.exists({ where: { email } }))
      ) {
        return res.status(422).json({
          message:
            "Another user already has this Plex account's email. Merge the two users instead.",
        });
      }

      if (email) {
        user.email = email;
      }
      user.avatar = candidate.thumb;
    }

    user.plexId = candidate.id;
    user.plexUsername = candidate.username;
    user.userType = user.resolveUserType();
    await userRepository.save(user);

    logger.info('Admin linked a Plex account to a user', {
      label: 'API',
      adminId: req.user?.id,
      userId: user.id,
      plexId: candidate.id,
    });

    return res.status(204).send();
  }
);

userSettingsRoutes.post<{ id: string }, unknown, { jellyfinUserId?: string }>(
  '/linked-accounts/jellyfin/admin',
  isAuthenticated(Permission.ADMIN),
  async (req, res) => {
    const settings = getSettings();
    const userRepository = getRepository(User);

    if (!settings.jellyfinLinkEnabled) {
      return res.status(400).json({ message: 'Jellyfin sign-in is disabled.' });
    }

    const jellyfinUserId = normalizeJellyfinGuid(req.body.jellyfinUserId);
    if (!jellyfinUserId) {
      return res
        .status(400)
        .json({ message: 'A Jellyfin user ID is required.' });
    }

    const user = await loadLinkTarget(req, res);
    if (!user) return;

    if (user.jellyfinUserId) {
      return res
        .status(422)
        .json({ message: 'This user already has a Jellyfin account linked.' });
    }

    if (await userRepository.exists({ where: { jellyfinUserId } })) {
      return res.status(422).json({
        message: 'This Jellyfin account is already linked to a Seerr user.',
      });
    }

    let candidate: JellyfinLinkCandidate | undefined;
    try {
      candidate = (await getJellyfinLinkCandidates()).find(
        (c) => c.id === jellyfinUserId
      );
    } catch (e) {
      return sendCandidateError(e, res);
    }

    if (!candidate) {
      return res
        .status(404)
        .json({ message: 'This user does not exist on your Jellyfin server.' });
    }

    user.jellyfinUserId = candidate.id;
    user.jellyfinUsername = candidate.username;

    // The avatar follows the media server identity.
    if (settings.jellyfinIsPrimary) {
      user.avatar = `/avatarproxy/${candidate.id}`;
    }

    user.userType = user.resolveUserType();
    await userRepository.save(user);

    logger.info('Admin linked a Jellyfin account to a user', {
      label: 'API',
      adminId: req.user?.id,
      userId: user.id,
      jellyfinUserId: candidate.id,
    });

    return res.status(204).send();
  }
);

userSettingsRoutes.get<{ id: string }, UserSettingsNotificationsResponse>(
  '/notifications',
  isOwnProfileOrAdmin(),
  async (req, res, next) => {
    const userRepository = getRepository(User);
    const settings = getSettings()?.notifications.agents;

    try {
      const user = await userRepository.findOne({
        where: { id: Number(req.params.id) },
      });

      if (!user) {
        return next({ status: 404, message: 'User not found.' });
      }

      return res.status(200).json({
        emailEnabled: settings.email.enabled,
        pgpKey: user.settings?.pgpKey,
        discordEnabled:
          settings?.discord.enabled && settings.discord.options.enableMentions,
        discordEnabledTypes:
          settings?.discord.enabled && settings.discord.options.enableMentions
            ? settings.discord.types
            : 0,
        discordIds: user.settings?.discordIds ?? [],
        pushbulletAccessToken: user.settings?.pushbulletAccessToken,
        pushoverApplicationToken: user.settings?.pushoverApplicationToken,
        pushoverUserKey: user.settings?.pushoverUserKey,
        pushoverSound: user.settings?.pushoverSound,
        telegramEnabled: settings.telegram.enabled,
        telegramBotUsername: settings.telegram.options.botUsername,
        telegramChatId: user.settings?.telegramChatId,
        telegramMessageThreadId: user.settings?.telegramMessageThreadId,
        telegramSendSilently: user.settings?.telegramSendSilently,
        webPushEnabled: settings.webpush.enabled,
        notificationTypes: user.settings?.notificationTypes ?? {},
      });
    } catch (e) {
      next({ status: 500, message: e.message });
    }
  }
);

userSettingsRoutes.post<{ id: string }, UserSettingsNotificationsResponse>(
  '/notifications',
  isOwnProfileOrAdmin(),
  async (req, res, next) => {
    const userRepository = getRepository(User);

    try {
      const user = await userRepository.findOne({
        where: { id: Number(req.params.id) },
      });

      if (!user) {
        return next({ status: 404, message: 'User not found.' });
      }

      // "Owner" user settings cannot be modified by other users
      if (user.id === 1 && req.user?.id !== 1) {
        return next({
          status: 403,
          message: "You do not have permission to modify this user's settings.",
        });
      }

      if (!canModifyUser(user, req.user)) {
        return next({
          status: 403,
          message: "You do not have permission to modify this user's settings.",
        });
      }

      const discordIds =
        req.body.discordIds?.filter((id: string) => id !== '') ?? [];

      if (!user.settings) {
        user.settings = new UserSettings({
          user: req.user,
          pgpKey: req.body.pgpKey,
          discordIds,
          pushbulletAccessToken: req.body.pushbulletAccessToken,
          pushoverApplicationToken: req.body.pushoverApplicationToken,
          pushoverUserKey: req.body.pushoverUserKey,
          telegramChatId: req.body.telegramChatId,
          telegramMessageThreadId: req.body.telegramMessageThreadId,
          telegramSendSilently: req.body.telegramSendSilently,
          notificationTypes: req.body.notificationTypes,
        });
      } else {
        user.settings.pgpKey = req.body.pgpKey;
        user.settings.discordIds = discordIds;
        user.settings.pushbulletAccessToken = req.body.pushbulletAccessToken;
        user.settings.pushoverApplicationToken =
          req.body.pushoverApplicationToken;
        user.settings.pushoverUserKey = req.body.pushoverUserKey;
        user.settings.pushoverSound = req.body.pushoverSound;
        user.settings.telegramChatId = req.body.telegramChatId;
        user.settings.telegramMessageThreadId =
          req.body.telegramMessageThreadId;
        user.settings.telegramSendSilently = req.body.telegramSendSilently;
        user.settings.notificationTypes = Object.assign(
          {},
          user.settings.notificationTypes,
          req.body.notificationTypes
        );
      }

      await userRepository.save(user);

      return res.status(200).json({
        pgpKey: user.settings.pgpKey,
        discordIds: user.settings.discordIds ?? [],
        pushbulletAccessToken: user.settings.pushbulletAccessToken,
        pushoverApplicationToken: user.settings.pushoverApplicationToken,
        pushoverUserKey: user.settings.pushoverUserKey,
        pushoverSound: user.settings.pushoverSound,
        telegramChatId: user.settings.telegramChatId,
        telegramMessageThreadId: user.settings.telegramMessageThreadId,
        telegramSendSilently: user.settings.telegramSendSilently,
        notificationTypes: user.settings.notificationTypes,
      });
    } catch (e) {
      next({ status: 500, message: e.message });
    }
  }
);

userSettingsRoutes.get<{ id: string }, { permissions?: number }>(
  '/permissions',
  isAuthenticated(Permission.MANAGE_USERS),
  async (req, res, next) => {
    const userRepository = getRepository(User);

    try {
      const user = await userRepository.findOne({
        where: { id: Number(req.params.id) },
      });

      if (!user) {
        return next({ status: 404, message: 'User not found.' });
      }

      return res.status(200).json({ permissions: user.permissions });
    } catch (e) {
      next({ status: 500, message: e.message });
    }
  }
);

userSettingsRoutes.post<
  { id: string },
  { permissions?: number },
  { permissions: number }
>(
  '/permissions',
  isAuthenticated(Permission.MANAGE_USERS),
  async (req, res, next) => {
    const userRepository = getRepository(User);

    try {
      const user = await userRepository.findOne({
        where: { id: Number(req.params.id) },
      });

      if (!user) {
        return next({ status: 404, message: 'User not found.' });
      }

      // "Owner" user permissions cannot be modified, and users cannot set their own permissions
      if (user.id === 1 || req.user?.id === user.id) {
        return next({
          status: 403,
          message: 'You do not have permission to modify this user',
        });
      }

      if (!canModifyUser(user, req.user)) {
        return next({
          status: 403,
          message: 'You do not have permission to modify this user',
        });
      }

      if (!canMakePermissionsChange(req.body.permissions, req.user)) {
        return next({
          status: 403,
          message: 'You do not have permission to grant this level of access',
        });
      }
      user.permissions = req.body.permissions;

      await userRepository.save(user);

      return res.status(200).json({ permissions: user.permissions });
    } catch (e) {
      next({ status: 500, message: e.message });
    }
  }
);

export default userSettingsRoutes;
