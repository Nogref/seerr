import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import JellyfinAPI from '@server/api/jellyfin';
import PlexTvAPI from '@server/api/plextv';
import { IssueType } from '@server/constants/issue';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { MediaServerType } from '@server/constants/server';
import { UserType } from '@server/constants/user';
import { getRepository } from '@server/datasource';
import { Blocklist } from '@server/entity/Blocklist';
import Issue from '@server/entity/Issue';
import IssueComment from '@server/entity/IssueComment';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import OverrideRule from '@server/entity/OverrideRule';
import { User } from '@server/entity/User';
import { UserPushSubscription } from '@server/entity/UserPushSubscription';
import { Watchlist } from '@server/entity/Watchlist';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import { syncUserTypes } from '@server/lib/userTypes';
import { checkUser, isAuthenticated } from '@server/middleware/auth';
import authRoutes from '@server/routes/auth';
import settingsRoutes from '@server/routes/settings';
import { IssueCommentSubscriber } from '@server/subscriber/IssueCommentSubscriber';
import { IssueSubscriber } from '@server/subscriber/IssueSubscriber';
import { setupTestDb } from '@server/test/db';
import cookieParser from 'cookie-parser';
import type { Express } from 'express';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import session from 'express-session';
import path from 'node:path';
import request from 'supertest';
import userRoutes from '.';

// User management with Plex and Jellyfin both able to sign in: imports while
// a server is only a sign-in provider, and keeping user types right when the
// media server changes. Kept apart from index.test.ts so that file can follow
// upstream unchanged.

let app: Express;

function createApp() {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use(
    session({
      secret: 'test-secret',
      resave: false,
      saveUninitialized: false,
    })
  );
  app.use(checkUser);
  // Production rejects requests the API spec does not describe, so check the
  // new endpoints against it here too.
  app.use(
    OpenApiValidator.middleware({
      apiSpec: path.join(__dirname, '../../../seerr-api.yml'),
      validateRequests: true,
    })
  );
  const api = express.Router();
  api.use('/auth', authRoutes);
  api.use('/user', isAuthenticated(), userRoutes);
  api.use('/settings', isAuthenticated(Permission.ADMIN), settingsRoutes);
  app.use('/api/v1', api);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction
    ) => {
      res
        .status(err.status ?? 500)
        .json({ status: err.status ?? 500, message: err.message });
    }
  );
  return app;
}

before(async () => {
  app = createApp();
  // Nothing here should write the real settings file.
  mock.method(getSettings(), 'save', async () => undefined);
});

setupTestDb();

/** Jellyfin is the media server; Plex is configured for sign-in only. */
function jellyfinPrimaryWithPlex() {
  const settings = getSettings();
  settings.main.mediaServerType = MediaServerType.JELLYFIN;
  settings.main.localLogin = true;
  settings.main.jellyfinLogin = true;
  settings.main.plexLogin = true;
  settings.jellyfin.ip = 'localhost';
  settings.jellyfin.port = 8096;
  settings.jellyfin.useSsl = false;
  settings.jellyfin.urlBase = '';
  settings.plex.ip = 'plex.local';
  settings.plex.machineId = 'machine-1';
}

/** Plex is the media server; Jellyfin is configured for sign-in only. */
function plexPrimaryWithJellyfin() {
  jellyfinPrimaryWithPlex();
  getSettings().main.mediaServerType = MediaServerType.PLEX;
}

beforeEach(() => {
  plexPrimaryWithJellyfin();
});

async function loginAsAdmin() {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/v1/auth/local')
    .send({ email: 'admin@seerr.dev', password: 'test1234' });
  assert.strictEqual(res.status, 200);
  return agent;
}

function plexFriend(
  id: number,
  username: string,
  email: string,
  sharedWithServer = false
) {
  return {
    $: {
      id: String(id),
      title: username,
      username,
      email,
      thumb: `https://plex.tv/users/${username}/avatar`,
    },
    Server: sharedWithServer
      ? [
          {
            $: {
              id: '1',
              serverId: '1',
              machineIdentifier: 'machine-1',
              name: 'Plex',
              lastSeenAt: '',
              numLibraries: '1',
              owned: '0',
            },
          },
        ]
      : [],
  };
}

function mockPlexFriends(friends: ReturnType<typeof plexFriend>[]) {
  return [
    mock.method(PlexTvAPI.prototype, 'getUsers', async () => ({
      MediaContainer: { User: friends },
    })),
    mock.method(PlexTvAPI.prototype, 'checkUserAccess', async () => true),
  ];
}

describe('POST /user/import-from-plex while Jellyfin is the media server', () => {
  it('only refreshes the Plex name of a linked user, keeping their identity', async () => {
    jellyfinPrimaryWithPlex();
    const userRepository = getRepository(User);
    const linked = await userRepository.save(
      new User({
        email: 'jfuser@seerr.dev',
        avatar: '/avatarproxy/jf-1',
        jellyfinUserId: 'jf-import-linked-0001',
        jellyfinUsername: 'jfuser',
        plexId: 5001,
        plexUsername: 'old-plex-name',
        userType: UserType.JELLYFIN,
      })
    );
    const mocks = mockPlexFriends([
      plexFriend(5001, 'new-plex-name', 'someone-else@seerr.dev'),
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin.post('/api/v1/user/import-from-plex').send({});

      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.refreshedUsers, 1);

      const saved = await userRepository.findOneOrFail({
        where: { id: linked.id },
      });
      assert.strictEqual(saved.plexUsername, 'new-plex-name');
      assert.strictEqual(saved.email, 'jfuser@seerr.dev');
      assert.strictEqual(saved.avatar, '/avatarproxy/jf-1');
      assert.strictEqual(saved.userType, UserType.JELLYFIN);
    } finally {
      mocks.forEach((m) => m.mock.restore());
    }
  });

  it('skips a Plex user whose email another user already has', async () => {
    jellyfinPrimaryWithPlex();
    const userRepository = getRepository(User);
    const local = await userRepository.save(
      new User({
        email: 'taken@seerr.dev',
        avatar: '',
        userType: UserType.LOCAL,
      })
    );
    const mocks = mockPlexFriends([
      plexFriend(5002, 'clash', 'Taken@seerr.dev'),
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin.post('/api/v1/user/import-from-plex').send({});

      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.createdUsers.length, 0);

      const saved = await userRepository.findOneOrFail({
        where: { id: local.id },
      });
      assert.strictEqual(saved.plexId, null);
      assert.strictEqual(saved.userType, UserType.LOCAL);
    } finally {
      mocks.forEach((m) => m.mock.restore());
    }
  });

  it('creates a new user for a Plex friend with access', async () => {
    jellyfinPrimaryWithPlex();
    const mocks = mockPlexFriends([
      plexFriend(5003, 'newfriend', 'newfriend@seerr.dev'),
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin
        .post('/api/v1/user/import-from-plex')
        .send({ plexIds: ['5003'] });

      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.createdUsers.length, 1);

      const created = await getRepository(User).findOneOrFail({
        where: { plexId: 5003 },
      });
      assert.strictEqual(created.userType, UserType.PLEX);
      assert.strictEqual(created.email, 'newfriend@seerr.dev');
    } finally {
      mocks.forEach((m) => m.mock.restore());
    }
  });
});

describe('user types when the media server changes', () => {
  async function saveDualUser() {
    return getRepository(User).save(
      new User({
        email: 'dual@seerr.dev',
        avatar: '',
        plexId: 6001,
        plexUsername: 'dualplex',
        jellyfinUserId: 'jf-dual-type-0001',
        jellyfinUsername: 'dualjf',
        userType: UserType.PLEX,
      })
    );
  }

  it('gives a user linked to both servers the new media server type', async () => {
    const dual = await saveDualUser();
    const localOnly = await getRepository(User).save(
      new User({
        email: 'local@seerr.dev',
        avatar: '',
        userType: UserType.LOCAL,
      })
    );

    jellyfinPrimaryWithPlex();
    await syncUserTypes();

    const saved = await getRepository(User).findOneOrFail({
      where: { id: dual.id },
    });
    assert.strictEqual(saved.userType, UserType.JELLYFIN);

    const untouched = await getRepository(User).findOneOrFail({
      where: { id: localOnly.id },
    });
    assert.strictEqual(untouched.userType, UserType.LOCAL);
  });

  it('runs when the media server type is changed in the settings', async () => {
    const dual = await saveDualUser();

    const admin = await loginAsAdmin();
    const res = await admin
      .post('/api/v1/settings/main')
      .send({ mediaServerType: MediaServerType.JELLYFIN });

    assert.strictEqual(res.status, 200);

    const saved = await getRepository(User).findOneOrFail({
      where: { id: dual.id },
    });
    assert.strictEqual(saved.userType, UserType.JELLYFIN);
  });
});

function mockJellyfinUsers(users: { Id: string; Name: string }[]) {
  return mock.method(JellyfinAPI.prototype, 'getUsers', async () => ({
    users,
  }));
}

async function saveJellyfinOnlyUser(email = 'jfonly@seerr.dev') {
  return getRepository(User).save(
    new User({
      email,
      avatar: '/avatarproxy/jf-only',
      jellyfinUserId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1',
      jellyfinUsername: 'jfonly',
      userType: UserType.JELLYFIN,
    })
  );
}

async function saveLocalUser(email: string, username?: string) {
  return getRepository(User).save(
    new User({ email, username, avatar: '', userType: UserType.LOCAL })
  );
}

describe('admin linking of a Plex account', () => {
  beforeEach(() => {
    getSettings().jellyfin.apiKey = 'api-key';
  });

  it('links a shared Plex account without touching the identity when Jellyfin is the media server', async () => {
    jellyfinPrimaryWithPlex();
    const target = await saveJellyfinOnlyUser();
    const mocks = mockPlexFriends([
      plexFriend(7001, 'plexpal', 'plexpal@seerr.dev', true),
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin
        .post(`/api/v1/user/${target.id}/settings/linked-accounts/plex/admin`)
        .send({ plexId: 7001 });

      assert.strictEqual(res.status, 204);

      const saved = await getRepository(User).findOneOrFail({
        where: { id: target.id },
      });
      assert.strictEqual(saved.plexId, 7001);
      assert.strictEqual(saved.plexUsername, 'plexpal');
      assert.strictEqual(saved.email, 'jfonly@seerr.dev');
      assert.strictEqual(saved.avatar, '/avatarproxy/jf-only');
      assert.strictEqual(saved.userType, UserType.JELLYFIN);
    } finally {
      mocks.forEach((m) => m.mock.restore());
    }
  });

  it('takes the Plex email and avatar when Plex is the media server', async () => {
    const target = await saveJellyfinOnlyUser();
    const mocks = mockPlexFriends([
      plexFriend(7002, 'plexpal', 'PlexPal@seerr.dev', true),
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin
        .post(`/api/v1/user/${target.id}/settings/linked-accounts/plex/admin`)
        .send({ plexId: 7002 });

      assert.strictEqual(res.status, 204);

      const saved = await getRepository(User).findOneOrFail({
        where: { id: target.id },
      });
      assert.strictEqual(saved.email, 'plexpal@seerr.dev');
      assert.strictEqual(saved.avatar, 'https://plex.tv/users/plexpal/avatar');
      assert.strictEqual(saved.userType, UserType.PLEX);
    } finally {
      mocks.forEach((m) => m.mock.restore());
    }
  });

  it('refuses when another user has the Plex email on a Plex media server', async () => {
    const target = await saveJellyfinOnlyUser();
    await saveLocalUser('taken@seerr.dev');
    const mocks = mockPlexFriends([
      plexFriend(7003, 'clash', 'taken@seerr.dev', true),
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin
        .post(`/api/v1/user/${target.id}/settings/linked-accounts/plex/admin`)
        .send({ plexId: 7003 });

      assert.strictEqual(res.status, 422);

      const saved = await getRepository(User).findOneOrFail({
        where: { id: target.id },
      });
      assert.strictEqual(saved.plexId, null);
    } finally {
      mocks.forEach((m) => m.mock.restore());
    }
  });

  it('refuses a Plex account the server is not shared with', async () => {
    const target = await saveJellyfinOnlyUser();
    const mocks = mockPlexFriends([
      plexFriend(7004, 'stranger', 'stranger@seerr.dev', false),
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin
        .post(`/api/v1/user/${target.id}/settings/linked-accounts/plex/admin`)
        .send({ plexId: 7004 });

      assert.strictEqual(res.status, 404);
    } finally {
      mocks.forEach((m) => m.mock.restore());
    }
  });

  it('is not open to user managers who are not admins', async () => {
    const target = await saveJellyfinOnlyUser();
    const manager = await getRepository(User).findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    manager.permissions = Permission.MANAGE_USERS;
    await getRepository(User).save(manager);

    const agent = request.agent(app);
    await agent
      .post('/api/v1/auth/local')
      .send({ email: 'demo@seerr.dev', password: 'test1234' });
    const res = await agent
      .post(`/api/v1/user/${target.id}/settings/linked-accounts/plex/admin`)
      .send({ plexId: 7005 });

    assert.strictEqual(res.status, 403);
  });

  it('lists shared, unlinked Plex accounts with likely matches first', async () => {
    const target = await saveLocalUser('maria@seerr.dev', 'maria');
    const mocks = mockPlexFriends([
      plexFriend(7010, 'aaron', 'aaron@seerr.dev', true),
      plexFriend(7011, 'maria_plex', 'maria@seerr.dev', true),
      plexFriend(7012, 'notshared', 'notshared@seerr.dev', false),
      plexFriend(1, 'admin', 'admin@seerr.dev', true),
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin.get(
        `/api/v1/user/${target.id}/settings/linked-accounts/plex/candidates`
      );

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(
        res.body.map((c: { id: number; suggested: boolean }) => [
          c.id,
          c.suggested,
        ]),
        [
          [7011, true],
          [7010, false],
        ]
      );
    } finally {
      mocks.forEach((m) => m.mock.restore());
    }
  });
});

describe('admin linking of a Jellyfin account', () => {
  beforeEach(() => {
    getSettings().jellyfin.apiKey = 'api-key';
  });

  it('links a Jellyfin server user while Plex is the media server', async () => {
    const target = await saveLocalUser('sam@seerr.dev', 'sam');
    const usersMock = mockJellyfinUsers([
      { Id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1', Name: 'sam' },
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin
        .post(
          `/api/v1/user/${target.id}/settings/linked-accounts/jellyfin/admin`
        )
        .send({ jellyfinUserId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1' });

      assert.strictEqual(res.status, 204);

      const saved = await getRepository(User).findOneOrFail({
        where: { id: target.id },
      });
      assert.strictEqual(
        saved.jellyfinUserId,
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1'
      );
      assert.strictEqual(saved.jellyfinUsername, 'sam');
      assert.strictEqual(saved.avatar, '');
      assert.strictEqual(saved.userType, UserType.JELLYFIN);
    } finally {
      usersMock.mock.restore();
    }
  });

  it('refuses a Jellyfin account already linked to someone else', async () => {
    await saveJellyfinOnlyUser();
    const target = await saveLocalUser('sam@seerr.dev', 'sam');
    const usersMock = mockJellyfinUsers([
      { Id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', Name: 'jfonly' },
    ]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin
        .post(
          `/api/v1/user/${target.id}/settings/linked-accounts/jellyfin/admin`
        )
        .send({ jellyfinUserId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1' });

      assert.strictEqual(res.status, 422);
    } finally {
      usersMock.mock.restore();
    }
  });

  it('refuses a user who is not on the Jellyfin server', async () => {
    const target = await saveLocalUser('sam@seerr.dev', 'sam');
    const usersMock = mockJellyfinUsers([]);

    try {
      const admin = await loginAsAdmin();
      const res = await admin
        .post(
          `/api/v1/user/${target.id}/settings/linked-accounts/jellyfin/admin`
        )
        .send({ jellyfinUserId: 'cccccccccccccccccccccccccccccc01' });

      assert.strictEqual(res.status, 404);
    } finally {
      usersMock.mock.restore();
    }
  });

  it('lets the linked account sign in as that user', async () => {
    const target = await saveLocalUser('sam@seerr.dev', 'sam');
    const usersMock = mockJellyfinUsers([
      { Id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1', Name: 'sam' },
    ]);
    const loginMock = mock.method(JellyfinAPI.prototype, 'login', async () => ({
      User: {
        Id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1',
        Name: 'sam',
        ServerId: 'server-1',
        Policy: { IsAdministrator: false },
      },
      AccessToken: 'token',
    }));

    try {
      const admin = await loginAsAdmin();
      await admin
        .post(
          `/api/v1/user/${target.id}/settings/linked-accounts/jellyfin/admin`
        )
        .send({ jellyfinUserId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1' });

      const res = await request(app)
        .post('/api/v1/auth/jellyfin')
        .send({ username: 'sam', password: 'secret' });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.id, target.id);
    } finally {
      usersMock.mock.restore();
      loginMock.mock.restore();
    }
  });
});

describe('POST /settings/main with per-server new-user sign-in', () => {
  it('applies the single new-user switch to the media server only', async () => {
    const settings = getSettings();
    settings.main.plexNewUserLogin = true;
    settings.main.jellyfinNewUserLogin = true;

    const admin = await loginAsAdmin();
    const res = await admin
      .post('/api/v1/settings/main')
      .send({ newPlexLogin: false });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(settings.main.plexNewUserLogin, false);
    assert.strictEqual(settings.main.jellyfinNewUserLogin, true);
    assert.strictEqual(res.body.newPlexLogin, false);
  });

  it('saves the sign-in-only server switch on its own', async () => {
    const settings = getSettings();
    settings.main.plexNewUserLogin = true;
    settings.main.jellyfinNewUserLogin = false;

    const admin = await loginAsAdmin();
    const res = await admin
      .post('/api/v1/settings/main')
      .send({ newPlexLogin: true, jellyfinNewUserLogin: true });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(settings.main.plexNewUserLogin, true);
    assert.strictEqual(settings.main.jellyfinNewUserLogin, true);
  });
});

describe('POST /user/:id/merge', () => {
  // Saving fixtures would otherwise send notifications, which look titles up
  // on TMDB.
  const notificationMocks: { mock: { restore: () => void } }[] = [];

  before(() => {
    notificationMocks.push(
      mock.method(MediaRequest, 'sendNotification', async () => undefined),
      mock.method(
        IssueSubscriber.prototype as unknown as Record<string, () => void>,
        'afterInsert',
        () => undefined
      ),
      mock.method(
        IssueCommentSubscriber.prototype as unknown as Record<
          string,
          () => Promise<void>
        >,
        'afterInsert',
        async () => undefined
      )
    );
  });

  after(() => {
    notificationMocks.forEach((m) => m.mock.restore());
  });

  async function saveMedia(tmdbId: number) {
    return getRepository(Media).save(
      new Media({
        mediaType: MediaType.MOVIE,
        tmdbId,
        status: MediaStatus.UNKNOWN,
        status4k: MediaStatus.UNKNOWN,
      })
    );
  }

  async function savePair() {
    const userRepository = getRepository(User);
    const keep = await userRepository.save(
      new User({
        email: 'keep@seerr.dev',
        username: 'keep',
        avatar: 'https://plex.tv/keep.png',
        plexId: 8001,
        plexUsername: 'keep-plex',
        permissions: Permission.REQUEST,
        userType: UserType.PLEX,
      })
    );
    const remove = await userRepository.save(
      new User({
        email: 'keepjf',
        avatar: '/avatarproxy/jf-remove',
        jellyfinUserId: 'ddddddddddddddddddddddddddddddd1',
        jellyfinUsername: 'keepjf',
        jellyfinDeviceId: 'device-1',
        permissions: Permission.ADMIN,
        userType: UserType.JELLYFIN,
      })
    );
    return { keep, remove };
  }

  it('moves everything to the kept user and deletes the other', async () => {
    const { keep, remove } = await savePair();
    const media = await saveMedia(9001);
    const otherMedia = await saveMedia(9002);
    const blockedMedia = await saveMedia(9003);

    const request = await getRepository(MediaRequest).save(
      new MediaRequest({
        type: MediaType.MOVIE,
        status: MediaRequestStatus.PENDING,
        media,
        requestedBy: remove,
        modifiedBy: remove,
        is4k: false,
      })
    );
    const issue = await getRepository(Issue).save(
      new Issue({
        issueType: IssueType.VIDEO,
        media,
        createdBy: remove,
      })
    );
    await getRepository(IssueComment).save(
      new IssueComment({ issue, user: remove, message: 'Broken' })
    );
    await getRepository(Blocklist).save(
      new Blocklist({
        mediaType: MediaType.MOVIE,
        tmdbId: 9003,
        title: 'Blocked',
        user: remove,
        media: blockedMedia,
      })
    );
    // The same title on both watchlists, plus one only the removed user has.
    for (const [owner, item] of [
      [keep, media],
      [remove, media],
      [remove, otherMedia],
    ] as const) {
      await getRepository(Watchlist).save(
        new Watchlist({
          mediaType: MediaType.MOVIE,
          tmdbId: item.tmdbId,
          title: `Movie ${item.tmdbId}`,
          ratingKey: `rk-${item.tmdbId}`,
          requestedBy: owner,
          media: item,
        })
      );
    }
    for (const [owner, endpoint] of [
      [keep, 'https://push/a'],
      [remove, 'https://push/a'],
      [remove, 'https://push/b'],
    ] as const) {
      await getRepository(UserPushSubscription).save(
        new UserPushSubscription({
          user: owner,
          endpoint,
          p256dh: 'key',
          auth: 'auth',
        })
      );
    }
    const rule = await getRepository(OverrideRule).save(
      new OverrideRule({ users: `${remove.id},${keep.id}` })
    );

    const admin = await loginAsAdmin();
    const res = await admin
      .post(`/api/v1/user/${keep.id}/merge`)
      .send({ mergeUserId: remove.id });

    assert.strictEqual(res.status, 200);

    const userRepository = getRepository(User);
    assert.strictEqual(
      await userRepository.findOne({ where: { id: remove.id } }),
      null
    );

    const kept = await userRepository
      .createQueryBuilder('user')
      .addSelect(['user.jellyfinDeviceId'])
      .where('user.id = :id', { id: keep.id })
      .getOneOrFail();
    assert.strictEqual(kept.email, 'keep@seerr.dev');
    assert.strictEqual(kept.plexId, 8001);
    assert.strictEqual(kept.jellyfinUserId, 'ddddddddddddddddddddddddddddddd1');
    assert.strictEqual(kept.jellyfinUsername, 'keepjf');
    assert.strictEqual(kept.jellyfinDeviceId, 'device-1');
    // Plex is the media server and the kept user's own: their identity stays.
    assert.strictEqual(kept.avatar, 'https://plex.tv/keep.png');
    assert.strictEqual(kept.userType, UserType.PLEX);
    // The kept user's permissions are not raised by the merge.
    assert.strictEqual(kept.permissions, Permission.REQUEST);

    const movedRequest = await getRepository(MediaRequest).findOneOrFail({
      where: { id: request.id },
      relations: { requestedBy: true, modifiedBy: true },
    });
    assert.strictEqual(movedRequest.requestedBy.id, keep.id);
    assert.strictEqual(movedRequest.modifiedBy?.id, keep.id);

    const movedIssue = await getRepository(Issue).findOneOrFail({
      where: { id: issue.id },
      relations: { createdBy: true, comments: { user: true } },
    });
    assert.strictEqual(movedIssue.createdBy.id, keep.id);
    assert.strictEqual(movedIssue.comments[0].user.id, keep.id);

    const blocklist = await getRepository(Blocklist).findOneOrFail({
      where: { tmdbId: 9003 },
    });
    assert.strictEqual(blocklist.user?.id, keep.id);

    const watchlist = await getRepository(Watchlist).find({
      where: { requestedBy: { id: keep.id } },
    });
    assert.deepStrictEqual(
      watchlist.map((item) => item.tmdbId).sort(),
      [9001, 9002]
    );

    const subscriptions = await getRepository(UserPushSubscription).find({
      where: { user: { id: keep.id } },
    });
    assert.deepStrictEqual(subscriptions.map((sub) => sub.endpoint).sort(), [
      'https://push/a',
      'https://push/b',
    ]);

    const savedRule = await getRepository(OverrideRule).findOneOrFail({
      where: { id: rule.id },
    });
    assert.strictEqual(savedRule.users, String(keep.id));
  });

  it('takes the media server identity from the removed user when it brings it', async () => {
    const userRepository = getRepository(User);
    const keep = await userRepository.save(
      new User({
        email: 'jfname',
        avatar: '/avatarproxy/jf-keep',
        jellyfinUserId: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeee1',
        jellyfinUsername: 'jfname',
        userType: UserType.JELLYFIN,
      })
    );
    const remove = await userRepository.save(
      new User({
        email: 'person@seerr.dev',
        avatar: 'https://plex.tv/person.png',
        plexId: 8002,
        plexUsername: 'person',
        userType: UserType.PLEX,
      })
    );

    const admin = await loginAsAdmin();
    const res = await admin
      .post(`/api/v1/user/${keep.id}/merge`)
      .send({ mergeUserId: remove.id });

    assert.strictEqual(res.status, 200);

    const kept = await userRepository.findOneOrFail({ where: { id: keep.id } });
    assert.strictEqual(kept.plexId, 8002);
    assert.strictEqual(kept.email, 'person@seerr.dev');
    assert.strictEqual(kept.avatar, 'https://plex.tv/person.png');
    assert.strictEqual(kept.userType, UserType.PLEX);
  });

  it('refuses users with different accounts on the same server, changing nothing', async () => {
    const { keep, remove } = await savePair();
    remove.plexId = 8999;
    await getRepository(User).save(remove);

    const admin = await loginAsAdmin();
    const res = await admin
      .post(`/api/v1/user/${keep.id}/merge`)
      .send({ mergeUserId: remove.id });

    assert.strictEqual(res.status, 422);
    assert.ok(await getRepository(User).findOne({ where: { id: remove.id } }));
  });

  it('never removes the owner', async () => {
    const { keep } = await savePair();

    const admin = await loginAsAdmin();
    const res = await admin
      .post(`/api/v1/user/${keep.id}/merge`)
      .send({ mergeUserId: 1 });

    assert.strictEqual(res.status, 400);
    assert.ok(await getRepository(User).findOne({ where: { id: 1 } }));
  });

  it('is not open to user managers who are not admins', async () => {
    const { keep, remove } = await savePair();
    remove.permissions = 0;
    await getRepository(User).save(remove);
    const manager = await getRepository(User).findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    manager.permissions = Permission.MANAGE_USERS;
    await getRepository(User).save(manager);

    const agent = request.agent(app);
    await agent
      .post('/api/v1/auth/local')
      .send({ email: 'demo@seerr.dev', password: 'test1234' });
    const res = await agent
      .post(`/api/v1/user/${keep.id}/merge`)
      .send({ mergeUserId: remove.id });

    assert.strictEqual(res.status, 403);
    assert.ok(await getRepository(User).findOne({ where: { id: remove.id } }));
  });
});
