import Alert from '@app/components/Common/Alert';
import Badge from '@app/components/Common/Badge';
import Modal from '@app/components/Common/Modal';
import defineMessages from '@app/utils/defineMessages';
import { Transition } from '@headlessui/react';
import { CheckCircleIcon } from '@heroicons/react/24/solid';
import axios from 'axios';
import { useMemo, useState } from 'react';
import { useIntl } from 'react-intl';
import useSWR from 'swr';

const messages = defineMessages(
  'components.UserProfile.UserSettings.AdminLinkAccountModal',
  {
    title: 'Link {serverName} Account',
    description:
      'Pick the {serverName} account that belongs to {displayName}. They will be able to sign in with it straight away. Likely matches are listed first, but check before linking: names and emails can be the same by chance.',
    search: 'Search accounts…',
    likelyMatch: 'Likely match',
    noCandidates:
      'There are no {serverName} accounts left to link. Accounts already linked to a user are not listed.',
    link: 'Link',
    linking: 'Linking…',
    loadFailed: 'Unable to load {serverName} accounts.',
    linkFailed: 'Unable to link the account.',
  }
);

interface Candidate {
  id: number | string;
  username: string;
  email?: string;
  suggested: boolean;
}

interface AdminLinkAccountModalProps {
  show: boolean;
  provider: 'plex' | 'jellyfin';
  serverName: string;
  userId: number;
  displayName: string;
  onClose: () => void;
  onSave: () => void;
}

/**
 * Lets an admin link an account from the Plex share list or the Jellyfin
 * server's users to another user, without needing that user's password.
 */
const AdminLinkAccountModal = ({
  show,
  provider,
  serverName,
  userId,
  displayName,
  onClose,
  onSave,
}: AdminLinkAccountModalProps) => {
  const intl = useIntl();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Candidate['id'] | null>(null);
  const [isLinking, setLinking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data, error: loadError } = useSWR<Candidate[]>(
    show
      ? `/api/v1/user/${userId}/settings/linked-accounts/${provider}/candidates`
      : null,
    { revalidateOnFocus: false }
  );

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data ?? []).filter(
      (c) =>
        !term ||
        c.username.toLowerCase().includes(term) ||
        (c.email ?? '').toLowerCase().includes(term)
    );
  }, [data, search]);

  const close = () => {
    setSearch('');
    setSelected(null);
    setError(null);
    onClose();
  };

  const link = async () => {
    if (selected === null) return;

    setLinking(true);
    setError(null);
    try {
      await axios.post(
        `/api/v1/user/${userId}/settings/linked-accounts/${provider}/admin`,
        provider === 'plex'
          ? { plexId: selected }
          : { jellyfinUserId: selected }
      );
      setSearch('');
      setSelected(null);
      onSave();
    } catch (e) {
      setError(
        e?.response?.data?.message ?? intl.formatMessage(messages.linkFailed)
      );
    } finally {
      setLinking(false);
    }
  };

  const loadErrorMessage =
    loadError?.response?.data?.message ??
    (loadError
      ? intl.formatMessage(messages.loadFailed, { serverName })
      : null);

  return (
    <Transition
      as="div"
      appear
      show={show}
      enter="transition ease-in-out duration-300 transform opacity-0"
      enterFrom="opacity-0"
      enterTo="opacity-100"
      leave="transition ease-in-out duration-300 transform opacity-100"
      leaveFrom="opacity-100"
      leaveTo="opacity-0"
    >
      <Modal
        title={intl.formatMessage(messages.title, { serverName })}
        onCancel={close}
        onOk={link}
        okText={
          isLinking
            ? intl.formatMessage(messages.linking)
            : intl.formatMessage(messages.link)
        }
        okDisabled={selected === null || isLinking}
        okButtonType="primary"
        loading={!data && !loadError && show}
      >
        <p className="mb-4 text-sm text-gray-300">
          {intl.formatMessage(messages.description, {
            serverName,
            displayName,
          })}
        </p>
        {(error || loadErrorMessage) && (
          <Alert title={error ?? loadErrorMessage ?? ''} type="error" />
        )}
        {data && data.length > 0 && (
          <>
            <input
              type="text"
              className="mb-3 w-full"
              placeholder={intl.formatMessage(messages.search)}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <ul className="max-h-80 space-y-2 overflow-y-auto">
              {visible.map((candidate) => {
                const isSelected = selected === candidate.id;
                return (
                  <li key={candidate.id}>
                    <button
                      type="button"
                      className={`flex w-full items-center gap-3 rounded-md px-4 py-3 text-left ring-1 transition ${
                        isSelected
                          ? 'bg-indigo-600/30 ring-indigo-500'
                          : 'bg-gray-800 ring-gray-700 hover:bg-gray-700'
                      }`}
                      onClick={() => setSelected(candidate.id)}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-semibold text-white">
                          {candidate.username}
                        </div>
                        {candidate.email &&
                          candidate.email !== candidate.username && (
                            <div className="truncate text-sm text-gray-400">
                              {candidate.email}
                            </div>
                          )}
                      </div>
                      {candidate.suggested && (
                        <Badge badgeType="success">
                          {intl.formatMessage(messages.likelyMatch)}
                        </Badge>
                      )}
                      {isSelected && (
                        <CheckCircleIcon className="h-6 w-6 text-indigo-400" />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {data && data.length === 0 && (
          <p className="text-sm text-gray-400">
            {intl.formatMessage(messages.noCandidates, { serverName })}
          </p>
        )}
      </Modal>
    </Transition>
  );
};

export default AdminLinkAccountModal;
