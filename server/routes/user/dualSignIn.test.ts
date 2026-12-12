import assert from 'node:assert/strict';
import { before, beforeEach, describe, it, mock } from 'node:test';

import PlexTvAPI from '@server/api/plextv';
import { MediaServerType } from '@server/constants/server';
import { UserType } from '@server/constants/user';
import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import { syncUserTypes } from '@server/lib/userTypes';
import { checkUser, isAuthenticated } from '@server/middleware/auth';
import authRoutes from '@server/routes/auth';
import settingsRoutes from '@server/routes/settings';
import { setupTestDb } from '@server/test/db';
import type { Express } from 'express';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import userRoutes from '.';

// User management with Plex and Jellyfin both able to sign in: imports while
// a server is only a sign-in provider, and keeping user types right when the
// media server changes. Kept apart from index.test.ts so that file can follow
// upstream unchanged.

let app: Express;

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(
    session({
      secret: 'test-secret',
      resave: false,
      saveUninitialized: false,
    })
  );
  app.use(checkUser);
  app.use('/auth', authRoutes);
  app.use('/user', isAuthenticated(), userRoutes);
  app.use('/settings', isAuthenticated(Permission.ADMIN), settingsRoutes);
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
    .post('/auth/local')
    .send({ email: 'admin@seerr.dev', password: 'test1234' });
  assert.strictEqual(res.status, 200);
  return agent;
}

function plexFriend(id: number, username: string, email: string) {
  return {
    $: {
      id: String(id),
      title: username,
      username,
      email,
      thumb: `https://plex.tv/users/${username}/avatar`,
    },
    Server: [],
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
      const res = await admin.post('/user/import-from-plex').send({});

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
      const res = await admin.post('/user/import-from-plex').send({});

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
        .post('/user/import-from-plex')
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
      .post('/settings/main')
      .send({ mediaServerType: MediaServerType.JELLYFIN });

    assert.strictEqual(res.status, 200);

    const saved = await getRepository(User).findOneOrFail({
      where: { id: dual.id },
    });
    assert.strictEqual(saved.userType, UserType.JELLYFIN);
  });
});
