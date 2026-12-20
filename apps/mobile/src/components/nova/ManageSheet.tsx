import type { NovaConversationSummary } from '@homelab/shared';
import { useState } from 'react';
import { View } from 'react-native';

import { Button, ConfirmModal, Input, Sheet } from '@/components/primitives';
import { useDeleteConversation, useRenameConversation } from '@/hooks/api/nova';
import { useTheme } from '@/theme';

/** Rename or delete one conversation. */
export function ManageSheet({ conversation, onClose }: { conversation: NovaConversationSummary | null; onClose: () => void }) {
  const theme = useTheme();
  const rename = useRenameConversation();
  const remove = useDeleteConversation();
  const [title, setTitle] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [seen, setSeen] = useState<string | null>(null);
  if (conversation && conversation.id !== seen) {
    setSeen(conversation.id);
    setTitle(conversation.title);
  }

  return (
    <>
      <Sheet visible={!!conversation && !confirming} title="Conversation" onClose={onClose}>
        <Input label="Title" value={title} onChangeText={setTitle} maxLength={72} />
        <Button
          label="Rename"
          disabled={!title.trim() || title === conversation?.title}
          loading={rename.isPending}
          onPress={() => {
            if (!conversation) return;
            void rename.mutateAsync({ id: conversation.id, title: title.trim() }).then(() => setTimeout(onClose, 0), () => undefined);
          }}
        />
        <Button label="Delete conversation" variant="ghost" onPress={() => setTimeout(() => setConfirming(true), 0)} />
        <View style={{ height: theme.spacing.sm }} />
      </Sheet>
      <ConfirmModal
        visible={confirming}
        title="Delete this conversation?"
        message="The transcript goes. What Nova made stays in Files, and what she learned stays in her memory."
        confirmLabel="Delete"
        destructive
        icon="trash-outline"
        loading={remove.isPending}
        onCancel={() => setTimeout(() => setConfirming(false), 0)}
        onConfirm={() => {
          if (!conversation) return;
          void remove.mutateAsync(conversation.id).finally(() =>
            setTimeout(() => {
              setConfirming(false);
              onClose();
            }, 0),
          );
        }}
      />
    </>
  );
}
