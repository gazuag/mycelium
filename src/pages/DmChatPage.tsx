import { useEffect, useRef, useState } from 'react';
import { displayNameOrFallback } from '../utils/fingerprintNames';
import { AVATAR_SIZES, IdentityAvatar } from '../components/IdentityAvatar';
import { CompactUsername } from '../components/CompactUsername';
import type { Contact } from '../types';
import type { DmEvents } from '../object-layer/dm-events';
import type { DmObjectIdentity } from '../object-layer/dm-object';
import type { DmConversationOutbox, DmConversationService } from '../hooks/useDmConversation';
import { useDmConversation } from '../hooks/useDmConversation';
import type { SenderEncryptionKeyResolver } from '../object-layer/dm-inbox';
import type { ObjectStore } from '../object-layer/types';
import { MarkdownComposer } from '../components/MarkdownComposer';
import { MarkdownContent } from '../components/MarkdownContent';
import { checkExternalImageSizes, encodeMarkdownMessage } from '../markdown/external-content';
import type { IdentityProfilePicture } from '../utils/profile-picture';

const MAX_MESSAGE_LENGTH = 4000;

export interface DmChatPageProps {
  contact: Contact;
  counterparty: string;
  getIdentity: () => DmObjectIdentity | null;
  store: ObjectStore;
  outbox: DmConversationOutbox;
  resolveSenderEncryptionKey: SenderEncryptionKeyResolver;
  dmService: DmConversationService | null;
  events: DmEvents;
  isContactKnown?: (publicKey: string) => boolean;
  connectionText: string;
  myPeerId: string;
  myProfilePicture?: IdentityProfilePicture | null;
  onViewProfile: (peerId: string) => void;
  onBackToMessages?: () => void;
  onDeleteMessage?: (objectId: string) => void;
}

export function shouldSendOnEnter(key: string, shiftKey: boolean): boolean {
  return key === 'Enter' && !shiftKey;
}

export function isDmDraftSendable(text: string, canSend: boolean): boolean {
  return canSend && text.trim().length > 0 && text.length <= MAX_MESSAGE_LENGTH;
}

export function queuedDeliveryNote(result: { status: string; queued: boolean }): string {
  return result.status === 'sent' && result.queued
    ? 'Queued for retry; delivery is unconfirmed.'
    : '';
}

export function DmChatPage({
  contact,
  counterparty,
  getIdentity,
  store,
  outbox,
  resolveSenderEncryptionKey,
  dmService,
  events,
  isContactKnown,
  connectionText,
  myPeerId,
  myProfilePicture,
  onViewProfile,
  onBackToMessages,
  onDeleteMessage
}: DmChatPageProps) {
  const { messages, loading, send, sending, canSend, noKey } = useDmConversation({
    counterparty,
    getIdentity,
    store,
    outbox,
    resolveSenderEncryptionKey,
    dmService,
    events,
    isContactKnown,
    encryptionPublicKey: contact.encryptionPublicKey
  });
  const [draft, setDraft] = useState('');
  const [offlineNote, setOfflineNote] = useState('');
  const [checkingImages, setCheckingImages] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const displayName = displayNameOrFallback(contact.displayName, contact.fingerprint);

  useEffect(() => {
    const element = listRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages]);

  useEffect(() => {
    setDraft('');
    setOfflineNote('');
  }, [counterparty]);

  const submit = async () => {
    if (!isDmDraftSendable(draft, canSend) || sending || checkingImages) return;
    setCheckingImages(true);
    try {
      const imageSizes = await checkExternalImageSizes(draft);
      const result = await send(encodeMarkdownMessage(draft, imageSizes));
      setDraft('');
      setOfflineNote(queuedDeliveryNote(result));
    } finally {
      setCheckingImages(false);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (shouldSendOnEnter(event.key, event.shiftKey)) {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <section className="chat-page dm-chat-page">
      <div className="chat-header">
        {onBackToMessages ? (
          <button
            className="btn secondary dm-chat-back"
            type="button"
            onClick={onBackToMessages}
            aria-label="Back to Messages"
          >
            ← Messages
          </button>
        ) : null}
        <span className="chat-header-title">
          <button
            className="chat-header-avatar"
            type="button"
            onClick={() => onViewProfile(contact.fingerprint || contact.publicKey)}
            aria-label={`View ${displayName}'s profile`}
          >
            <IdentityAvatar
              seed={contact.fingerprint || contact.publicKey}
              size={AVATAR_SIZES.message}
              alt=""
              online={contact.online === true}
              profilePicture={contact.profilePicture ?? contact.identityObject?.payload.profile_picture}
            />
          </button>
          <span className="chat-header-prefix">Chat with</span>
          <CompactUsername
            peerId={contact.fingerprint || contact.publicKey}
            displayName={displayName}
            onProfileClick={onViewProfile}
            className="chat-compact-username"
          />
        </span>
        <span className="chat-header-status">{connectionText}</span>
      </div>

      <div className="chat-message-list" ref={listRef} aria-live="polite">
        {loading && <p className="chat-empty">Loading messages…</p>}
        {!loading && messages.length === 0 && <p className="chat-empty">No messages yet.</p>}
        {messages.map((message) => (
          <div
            className={`chat-message-row ${message.deleted ? 'deleted' : message.direction === 'out' ? 'mine' : 'theirs'}`}
            key={message.objectId}
          >
            {message.deleted ? null : (
              <button
                className="chat-message-avatar"
                type="button"
                onClick={() => onViewProfile(message.direction === 'out' ? myPeerId : contact.fingerprint)}
                aria-label={message.direction === 'out' ? 'View your profile' : `View ${displayName}'s profile`}
              >
                <IdentityAvatar
                  seed={message.direction === 'out' ? myPeerId : contact.fingerprint}
                  size={AVATAR_SIZES.message}
                  alt=""
                  online={message.direction === 'in' && contact.online === true}
                  profilePicture={message.direction === 'out'
                    ? myProfilePicture
                    : contact.profilePicture ?? contact.identityObject?.payload.profile_picture}
                />
              </button>
            )}
            <div className={`chat-bubble ${message.deleted ? 'deleted' : message.direction === 'out' ? 'mine' : 'theirs'}`}>
              {message.deleted
                ? <p className="dm-message-deleted">[Deleted message]</p>
                : message.status === 'ok' && message.text !== null
                ? <div className="dm-message-content">
                    <MarkdownContent source={message.text} imageSizes={message.imageSizes} />
                  </div>
                : <p className={`dm-message-placeholder ${message.status}`}>
                    {message.status === 'unverified'
                      ? "Can't verify the sender yet. Connect with them once to exchange encryption keys."
                      : message.status === 'key_changed'
                        ? "This contact's encryption key changed. Verify with them before trusting new messages."
                        : message.status === 'unavailable'
                          ? 'This message cannot be opened right now. It may become available when your encryption key is restored.'
                        : 'This message could not be opened.'}
                  </p>}
              <span className="chat-timestamp">
                {new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                {message.direction === 'out' && message.delivery && (
                  <> · {message.delivery === 'pending' ? 'Waiting to send' : message.delivery === 'delivered' ? 'Delivered' : 'Attempted'}</>
                )}
              </span>
              {!message.deleted && message.direction === 'out' && onDeleteMessage ? (
                <button
                  className="chat-delete-message"
                  type="button"
                  onClick={() => onDeleteMessage(message.objectId)}
                  aria-label="Delete your message"
                >
                  Delete
                </button>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      <div className="chat-input-row dm-compose">
        <div className="dm-compose-main">
          <MarkdownComposer
            value={draft}
            onChange={(value) => {
              setDraft(value);
              setOfflineNote('');
            }}
            onKeyDown={handleKeyDown}
            placeholder={noKey ? (connectionText === 'Connected' ? 'Waiting for encryption key…' : 'Waiting for peer connection…') : 'Message…'}
            autoComplete="off"
            disabled={!canSend}
            ariaLabel="Message"
            action={
              <button
                className="btn"
                onClick={() => void submit()}
                type="button"
                disabled={!isDmDraftSendable(draft, canSend) || sending || checkingImages}
              >
                {checkingImages ? 'Checking images…' : sending ? 'Sending…' : 'Send'}
              </button>
            }
          />
          <span className={draft.length > MAX_MESSAGE_LENGTH ? 'dm-character-count over-limit' : 'dm-character-count'}>
            {draft.length}/{MAX_MESSAGE_LENGTH}
          </span>
        </div>
      </div>
      {noKey && (
        <p className="dm-compose-note">
          {connectionText === 'Connected'
            ? 'Connected. Waiting for this peer’s verified encryption key. Messaging will unlock automatically when it arrives.'
            : 'Waiting for a peer connection to verify this contact’s encryption key. Mycelium will try automatically; messaging unlocks when the peer is reachable.'}
        </p>
      )}
      {offlineNote && <p className="dm-compose-note">{offlineNote}</p>}
    </section>
  );
}
