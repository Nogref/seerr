import Alert from '@app/components/Common/Alert';
import Modal from '@app/components/Common/Modal';
import type { User } from '@app/hooks/useUser';
import defineMessages from '@app/utils/defineMessages';
import axios from 'axios';
import { useState } from 'react';
import { useIntl } from 'react-intl';
import useSWR from 'swr';

const messages = defineMessages('components.UserList.MergeUsersModal', {
  title: 'Merge Users',
  mergeInto: 'Merge {displayName} into',
  chooseUser: 'Choose the user to keep…',
  description:
    "{displayName} will be deleted. Their requests, issues, comments, watchlist and blocklist entries move to the user you keep, and their Plex and Jellyfin accounts are linked to that user. The kept user's email, password, permissions and settings stay as they are.",
  identityNote:
    'If the media server account comes from {displayName}, the kept user also takes its avatar, and on a Plex media server its email, as signing in with it would.',
  merge: 'Merge',
  merging: 'Merging…',
  mergeFailed: 'Unable to merge the users.',
});

interface MergeUsersModalProps {
  /** The user to merge in and delete. */
  user: User;
  onCancel: () => void;
  onComplete: () => void;
}

interface UserListResponse {
  results: User[];
}

/** Merges a duplicate user into another user, which is kept. */
const MergeUsersModal = ({
  user,
  onCancel,
  onComplete,
}: MergeUsersModalProps) => {
  const intl = useIntl();
  const [keepId, setKeepId] = useState<number | null>(null);
  const [isMerging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data } = useSWR<UserListResponse>(
    '/api/v1/user?take=1000&skip=0&sort=displayname',
    { revalidateOnFocus: false }
  );
  const others = (data?.results ?? []).filter((u) => u.id !== user.id);

  const merge = async () => {
    if (keepId === null) return;

    setMerging(true);
    setError(null);
    try {
      await axios.post(`/api/v1/user/${keepId}/merge`, {
        mergeUserId: user.id,
      });
      onComplete();
    } catch (e) {
      setError(
        e?.response?.data?.message ?? intl.formatMessage(messages.mergeFailed)
      );
    } finally {
      setMerging(false);
    }
  };

  return (
    <Modal
      title={intl.formatMessage(messages.title)}
      subTitle={user.displayName}
      onCancel={onCancel}
      onOk={merge}
      okText={
        isMerging
          ? intl.formatMessage(messages.merging)
          : intl.formatMessage(messages.merge)
      }
      okDisabled={keepId === null || isMerging}
      okButtonType="danger"
      loading={!data}
    >
      {error && <Alert title={error} type="error" />}
      <p className="mb-4 text-sm text-gray-300">
        {intl.formatMessage(messages.description, {
          displayName: user.displayName,
        })}
      </p>
      <p className="mb-4 text-sm text-gray-400">
        {intl.formatMessage(messages.identityNote, {
          displayName: user.displayName,
        })}
      </p>
      <label htmlFor="keepUser" className="text-label mb-2 block">
        {intl.formatMessage(messages.mergeInto, {
          displayName: user.displayName,
        })}
      </label>
      <select
        id="keepUser"
        className="w-full"
        value={keepId ?? ''}
        onChange={(e) =>
          setKeepId(e.target.value ? Number(e.target.value) : null)
        }
      >
        <option value="">{intl.formatMessage(messages.chooseUser)}</option>
        {others.map((u) => (
          <option key={u.id} value={u.id}>
            {u.displayName}
            {u.email && u.email !== u.displayName ? ` (${u.email})` : ''}
          </option>
        ))}
      </select>
    </Modal>
  );
};

export default MergeUsersModal;
