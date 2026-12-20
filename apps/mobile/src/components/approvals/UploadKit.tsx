import * as Clipboard from 'expo-clipboard';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { KIT_PLATFORM_LABELS, kitEntryText, type UploadKit, type UploadKitEntry } from '@homelab/shared';
import { Button, Card, Chip, Icon, Text } from '@/components/primitives';
import { useFile } from '@/hooks/api/files';
import { shareArtifact } from '@/lib/files/share';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * The upload kit on the phone (docs/upload-kit.md): posting by hand is copy,
 * share the file into the platform's app, paste. So every field copies with
 * one tap, and each file opens the share sheet — which hands it straight to
 * Instagram, YouTube or TikTok, or saves it to the gallery.
 */
export function UploadKitCard({ kit }: { kit: UploadKit }) {
  const theme = useTheme();
  const [active, setActive] = useState(0);
  const entry = kit[Math.min(active, kit.length - 1)];
  if (!entry) return null;
  return (
    <Card>
      <View style={{ gap: theme.spacing.md }}>
        <Text variant="caption" color="dim">
          Upload kit — tap to copy, then paste in the app
        </Text>
        <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
          {kit.map((item, index) => (
            <Chip key={`${item.platform}-${index}`} label={KIT_PLATFORM_LABELS[item.platform]} selected={index === active} onPress={() => setActive(index)} />
          ))}
        </View>
        <Entry entry={entry} />
      </View>
    </Card>
  );
}

function Entry({ entry }: { entry: UploadKitEntry }) {
  const theme = useTheme();
  const hashtags = entry.hashtags?.map((tag) => (tag.startsWith('#') ? tag : `#${tag}`)).join(' ');
  return (
    <View style={{ gap: theme.spacing.md }}>
      {entry.files?.map((id, index) => <ShareFile key={id} id={id} first={index === 0} />)}
      {entry.title ? <Field label="Title" text={entry.title} /> : null}
      {entry.caption ? <Field label="Caption" text={entry.caption} /> : null}
      {entry.description && entry.description !== entry.caption ? <Field label="Description" text={entry.description} /> : null}
      {hashtags ? <Field label="Hashtags" text={hashtags} /> : null}
      {entry.tags?.length ? <Field label="Tags" text={entry.tags.join(', ')} /> : null}
      {entry.link ? <Field label="Link" text={entry.link} /> : null}
      {entry.settings && Object.keys(entry.settings).length > 0 ? (
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="caption" color="faint">
            Settings to choose
          </Text>
          {Object.entries(entry.settings).map(([key, value]) => (
            <Text key={key} variant="caption">
              <Text variant="caption" color="faint">
                {key}:{' '}
              </Text>
              {value}
            </Text>
          ))}
        </View>
      ) : null}
      <Copy text={kitEntryText(entry)} label="Copy everything" />
    </View>
  );
}

function Field({ label, text }: { label: string; text: string }) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Copy ${label}`}
      onPress={() => {
        void Clipboard.setStringAsync(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      style={[styles.field, { borderColor: copied ? theme.colors.signal : theme.colors.line, borderRadius: theme.radius.md, padding: theme.spacing.md, gap: theme.spacing.xs }]}
    >
      <View style={styles.row}>
        <Text variant="caption" color="faint">
          {label} · {text.length}
        </Text>
        <View style={[styles.row, { gap: 4 }]}>
          <Icon name={copied ? 'checkmark' : 'copy-outline'} size={14} color={copied ? theme.colors.signal : theme.colors.textDim} />
          <Text variant="caption" color={copied ? 'signal' : 'dim'}>
            {copied ? 'Copied' : 'Copy'}
          </Text>
        </View>
      </View>
      <Text selectable numberOfLines={6}>
        {text}
      </Text>
    </Pressable>
  );
}

function Copy({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      label={copied ? 'Copied' : label}
      variant="secondary"
      size="sm"
      onPress={() => {
        void Clipboard.setStringAsync(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    />
  );
}

function ShareFile({ id, first }: { id: string; first: boolean }) {
  const file = useFile(id);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const name = file.data?.filename ?? 'file';
  return (
    <View>
      <Button
        label={busy ? 'Preparing…' : first ? `Share ${name} to the app` : `Share ${name}`}
        size="sm"
        disabled={busy || !file.data}
        onPress={() => {
          if (!file.data) return;
          setBusy(true);
          setProblem(null);
          shareArtifact(id, file.data.filename, file.data.mimeType)
            .catch((error: unknown) => setProblem(getErrorMessage(error)))
            .finally(() => setBusy(false));
        }}
      />
      {problem ? (
        <Text variant="caption" color="failed">
          {problem}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  field: { borderWidth: 1 },
});
