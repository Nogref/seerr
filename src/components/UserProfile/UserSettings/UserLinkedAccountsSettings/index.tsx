import EmbyLogo from '@app/assets/services/emby-icon-only.svg';
import JellyfinLogo from '@app/assets/services/jellyfin-icon.svg';
import PlexLogo from '@app/assets/services/plex.svg';
import Alert from '@app/components/Common/Alert';
import ConfirmButton from '@app/components/Common/ConfirmButton';
import Dropdown from '@app/components/Common/Dropdown';
import PageTitle from '@app/components/Common/PageTitle';
import LinkJellyfinQuickConnectModal from '@app/components/UserProfile/UserSettings/UserLinkedAccountsSettings/LinkJellyfinQuickConnectModal';
import useSettings from '@app/hooks/useSettings';
import { Permission, useUser } from '@app/hooks/useUser';
import globalMessages from '@app/i18n/globalMessages';
import defineMessages from '@app/utils/defineMessages';
import {
  getJellyfinServerName,
  hasJellyfinAccount,
  hasPlexAccount,
} from '@app/utils/mediaServer';
import PlexOAuth from '@app/utils/plex';
import { TrashIcon } from '@heroicons/react/24/solid';
import { MediaServerType, ServerType } from '@server/constants/server';
import axios from 'axios';
import { useRouter } from 'next/router';
import { useMemo, useState } from 'react';
import { useIntl } from 'react-intl';
import useSWR from 'swr';
import AdminLinkAccountModal from './AdminLinkAccountModal';
import LinkJellyfinModal from './LinkJellyfinModal';

const messages = defineMessages(
  'components.UserProfile.UserSettings.UserLinkedAccountsSettings',
  {
    linkedAccounts: 'Linked Accounts',
    linkedAccountsHint:
      'These external accounts are linked to your {applicationName} account.',
    noLinkedAccounts:
      'You do not have any external accounts linked to your account.',
    noPermissionDescription:
      "You do not have permission to modify this user's linked accounts.",
    plexErrorUnauthorized: 'Unable to connect to Plex using your credentials',
    plexErrorExists: 'This account is already linked to a Plex user',
    errorUnknown: 'An unknown error occurred',
    deleteFailed: 'Unable to delete linked account.',
  }
);

const plexOAuth = new PlexOAuth();

type LinkedAccount = {
  type: ServerType;
  username: string;
};

const UserLinkedAccountsSettings = () => {
  const intl = useIntl();
  const settings = useSettings();
  const router = useRouter();
  const { user: currentUser, hasPermission: currentUserHasPermission } =
    useUser();
  const {
    user,
    hasPermission,
    revalidate: revalidateUser,
  } = useUser({ id: Number(router.query.userId) });
  const { data: passwordInfo } = useSWR<{ hasPassword: boolean }>(
    user ? `/api/v1/user/${user?.id}/settings/password` : null
  );
  const [showJellyfinModal, setShowJellyfinModal] = useState(false);
  const [showJellyfinQuickConnectModal, setShowJellyfinQuickConnectModal] =
    useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adminLinkProvider, setAdminLinkProvider] = useState<
    'plex' | 'jellyfin' | null
  >(null);

  const applicationName = settings.currentSettings.applicationTitle;

  const accounts: LinkedAccount[] = useMemo(() => {
    const accounts: LinkedAccount[] = [];
    if (!user) return accounts;
    if (hasPlexAccount(user) && user.plexUsername)
      accounts.push({
        type: ServerType.PLEX,
        username: user.plexUsername,
      });
    if (user.jellyfinUsername)
      accounts.push({
        // Emby only when Emby is the media server; a Jellyfin connection next
        // to Plex is always Jellyfin.
        type: getJellyfinServerName(settings.currentSettings.mediaServerType),
        username: user.jellyfinUsername,
      });
    return accounts;
  }, [user, settings.currentSettings.mediaServerType]);

  const linkPlexAccount = async () => {
    setError(null);
    try {
      const authToken = await plexOAuth.login(
        settings.currentSettings.plexClientIdentifier
      );
      await axios.post(
        `/api/v1/user/${user?.id}/settings/linked-accounts/plex`,
        {
          authToken,
        }
      );
      await revalidateUser();
    } catch (e) {
      switch (e?.response?.status) {
        case 401:
          setError(intl.formatMessage(messages.plexErrorUnauthorized));
          break;
        case 422:
          setError(intl.formatMessage(messages.plexErrorExists));
          break;
        default:
          setError(intl.formatMessage(messages.errorUnknown));
      }
    }
  };

  const linkable = [
    {
      name: ServerType.PLEX,
      action: () => {
        plexOAuth.preparePopup();
        setTimeout(() => linkPlexAccount(), 1500);
      },
      hide:
        !settings.currentSettings.plexLinkEnabled ||
        accounts.some((a) => a.type === ServerType.PLEX),
    },
    {
      name: ServerType.JELLYFIN,
      action: () => setShowJellyfinModal(true),
      hide:
        settings.currentSettings.mediaServerType === MediaServerType.EMBY ||
        !settings.currentSettings.jellyfinLinkEnabled ||
        accounts.some((a) => a.type === ServerType.JELLYFIN),
    },
    {
      name: ServerType.EMBY,
      action: () => setShowJellyfinModal(true),
      hide:
        settings.currentSettings.mediaServerType !== MediaServerType.EMBY ||
        accounts.some((a) => a.type === ServerType.EMBY),
    },
  ].filter((l) => !l.hide);

  const jellyfinServerName = getJellyfinServerName(
    settings.currentSettings.mediaServerType
  );

  // An admin viewing someone else's profile links from the accounts the
  // servers already trust, so no password or sign-in is needed.
  const isAdminView =
    !!user &&
    currentUser?.id !== user.id &&
    currentUserHasPermission(Permission.ADMIN);
  const adminLinkable = [
    {
      provider: 'plex' as const,
      name: ServerType.PLEX,
      hide:
        !settings.currentSettings.plexLinkEnabled ||
        accounts.some((a) => a.type === ServerType.PLEX),
    },
    {
      provider: 'jellyfin' as const,
      name: jellyfinServerName,
      hide:
        !settings.currentSettings.jellyfinLinkEnabled ||
        accounts.some((a) => a.type === jellyfinServerName),
    },
  ].filter((l) => !l.hide);

  const deleteRequest = async (account: string) => {
    try {
      await axios.delete(
        `/api/v1/user/${user?.id}/settings/linked-accounts/${account}`
      );
    } catch {
      setError(intl.formatMessage(messages.deleteFailed));
    }

    await revalidateUser();
  };

  if (
    currentUser?.id !== user?.id &&
    hasPermission(Permission.ADMIN) &&
    currentUser?.id !== 1
  ) {
    return (
      <>
        <div className="mb-6">
          <h3 className="heading">
            {intl.formatMessage(messages.linkedAccounts)}
          </h3>
        </div>
        <Alert
          title={intl.formatMessage(messages.noPermissionDescription)}
          type="error"
        />
      </>
    );
  }

  // Unlinking must leave the user with a way back in: either a local password,
  // or the account on the OTHER provider, whose sign-in must itself still be
  // enabled. This mirrors hasRemainingLoginMethod() on the server — offering an
  // unlink the server then rejects is worse than not offering it, so the check
  // is per provider rather than "some other account exists".
  const canUnlink = (type: ServerType) => {
    if (user?.id === 1) {
      return false;
    }

    if (passwordInfo?.hasPassword) {
      return true;
    }

    return type === ServerType.PLEX
      ? settings.currentSettings.jellyfinLogin && hasJellyfinAccount(user)
      : settings.currentSettings.plexLogin && hasPlexAccount(user);
  };

  return (
    <>
      <PageTitle
        title={[
          intl.formatMessage(messages.linkedAccounts),
          intl.formatMessage(globalMessages.usersettings),
          user?.displayName,
        ]}
      />
      <div className="mb-6 flex items-end justify-between">
        <div>
          <h3 className="heading">
            {intl.formatMessage(messages.linkedAccounts)}
          </h3>
          <h6 className="description">
            {intl.formatMessage(messages.linkedAccountsHint, {
              applicationName,
            })}
          </h6>
        </div>
        {currentUser?.id === user?.id && !!linkable.length && (
          <div>
            <Dropdown text="Link Account" buttonType="ghost">
              {linkable.map(({ name, action }) => (
                <Dropdown.Item key={name} onClick={action}>
                  {name}
                </Dropdown.Item>
              ))}
            </Dropdown>
          </div>
        )}
        {isAdminView && !!adminLinkable.length && (
          <div>
            <Dropdown text="Link Account" buttonType="ghost">
              {adminLinkable.map(({ provider, name }) => (
                <Dropdown.Item
                  key={provider}
                  onClick={() => setAdminLinkProvider(provider)}
                >
                  {name}
                </Dropdown.Item>
              ))}
            </Dropdown>
          </div>
        )}
      </div>
      {error && <Alert title={error} type="error" />}
      {accounts.length ? (
        <ul className="space-y-4">
          {accounts.map((acct) => (
            // Keyed by account, not position: after an unlink the next row
            // would otherwise inherit the armed ConfirmButton.
            <li
              key={acct.type}
              className="flex items-center gap-4 overflow-hidden rounded-lg bg-gray-800/50 px-4 py-5 shadow ring-1 ring-gray-700 sm:p-6"
            >
              <div className="w-12">
                {acct.type === ServerType.PLEX ? (
                  <div className="flex aspect-square h-full items-center justify-center rounded-full bg-neutral-800">
                    <PlexLogo className="w-9" />
                  </div>
                ) : acct.type === ServerType.EMBY ? (
                  <EmbyLogo />
                ) : (
                  <JellyfinLogo />
                )}
              </div>
              <div>
                <div className="truncate text-sm font-bold text-gray-300">
                  {acct.type}
                </div>
                <div className="text-xl font-semibold text-white">
                  {acct.username}
                </div>
              </div>
              <div className="flex-grow" />
              {canUnlink(acct.type) && (
                <ConfirmButton
                  onClick={() => {
                    deleteRequest(
                      acct.type === ServerType.PLEX ? 'plex' : 'jellyfin'
                    );
                  }}
                  confirmText={intl.formatMessage(globalMessages.areyousure)}
                >
                  <TrashIcon />
                  <span>{intl.formatMessage(globalMessages.delete)}</span>
                </ConfirmButton>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <div className="mt-4 text-center md:py-12">
          <h3 className="text-lg font-semibold text-gray-400">
            {intl.formatMessage(messages.noLinkedAccounts)}
          </h3>
        </div>
      )}

      {user && (
        <AdminLinkAccountModal
          show={adminLinkProvider !== null}
          provider={adminLinkProvider ?? 'plex'}
          serverName={
            adminLinkProvider === 'jellyfin'
              ? jellyfinServerName
              : ServerType.PLEX
          }
          userId={user.id}
          displayName={user.displayName}
          onClose={() => setAdminLinkProvider(null)}
          onSave={() => {
            setAdminLinkProvider(null);
            revalidateUser();
          }}
        />
      )}

      <LinkJellyfinModal
        show={showJellyfinModal}
        onClose={() => setShowJellyfinModal(false)}
        onSave={() => {
          setShowJellyfinModal(false);
          revalidateUser();
        }}
        onSwitchToQuickConnect={() => {
          setShowJellyfinModal(false);
          setShowJellyfinQuickConnectModal(true);
        }}
      />

      <LinkJellyfinQuickConnectModal
        show={showJellyfinQuickConnectModal}
        onClose={() => setShowJellyfinQuickConnectModal(false)}
        onSave={() => {
          setShowJellyfinQuickConnectModal(false);
          revalidateUser();
        }}
        onSwitchToPassword={() => {
          setShowJellyfinQuickConnectModal(false);
          setShowJellyfinModal(true);
        }}
      />
    </>
  );
};

export default UserLinkedAccountsSettings;
