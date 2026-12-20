import { voiceSettingsSchema, type LabSettings } from '@homelab/shared';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { AudioRouteModule, voiceSupported } from '@modules/audio-route';
import { Button, Card, Chip, Icon, Text, Toggle } from '@/components/primitives';
import { useSetVoice } from '@/hooks/api/nova';
import { installedFor, retuneVoice } from '@/lib/voice/device';
import { isVoiceOn } from '@/nova/controller';
import {
  ACCURATE_LISTENER_MODEL,
  KEEPS_UP_RTF,
  KOKORO_FAST_MODEL,
  KOKORO_MODEL,
  KOKORO_VOICES,
  LISTENER_MODEL,
  modelsFor,
  PIPER_VOICES,
  SPEECH_ENGINES,
  speechSpecs,
  SUPERTONIC_VOICES,
  type ModelFile,
  type SpeechEngine,
  type VoiceChoice,
} from '@/lib/voice/models';
import { bytes } from '@/lib/format';
import { useNovaStore } from '@/stores/novaStore';
import { PAUSE_CHOICES, RATE_CHOICES, useDeviceVoiceStore } from '@/stores/deviceVoiceStore';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

const SAMPLE = {
  en: 'Good evening. The render finished a minute ago, and the video is waiting for your review.',
  hi: 'नमस्ते, वीडियो तैयार है और आपकी समीक्षा का इंतज़ार कर रहा है।',
};

/**
 * What the speed test speaks: one sentence the length of a typical first
 * reply. A short "Good evening." first made every engine's first words look
 * sooner than they are, because the test timed that and not the answer.
 */
const BENCH = 'The render finished a minute ago, and the video is waiting for your review in Files.';

/** The voices an engine offers for a language: Supertonic's ten speak both. */
function voicesOf(engine: SpeechEngine, language: 'en' | 'hi'): VoiceChoice[] {
  if (engine === 'kokoro') return KOKORO_VOICES[language];
  if (engine === 'supertonic') return SUPERTONIC_VOICES;
  return PIPER_VOICES[language];
}

/**
 * Nova's voice and ears. They run only on this phone (ADR 0040): Piper,
 * Supertonic or Kokoro speak, a streaming recogniser hears — no cloud, no quota, no upload,
 * and no round trip for each sentence. Until the files are downloaded there
 * is no voice, and Talk says so and comes here.
 *
 * Kokoro sounds best and is the slow one, and whether a phone keeps up with it
 * is measured here rather than guessed: the speed test is the verdict.
 *
 * "Speak replies" and "Wait for her name" are lab settings — the server reads
 * them to decide what to send — so they are shared by every phone.
 */
export function OnDeviceVoice({ settings }: { settings: LabSettings | undefined }) {
  const theme = useTheme();
  const state = useDeviceVoiceStore();
  const setVoice = useSetVoice();
  // Through the schema: a server a release behind answers with fields this
  // app no longer has, or without ones it does.
  const lab = useMemo(() => {
    const parsed = voiceSettingsSchema.safeParse(settings?.voice ?? {});
    return parsed.success ? parsed.data : voiceSettingsSchema.parse({});
  }, [settings?.voice]);
  const voiceOn = useNovaStore((s) => s.voiceOn);
  const [installed, setInstalled] = useState<string[]>(() => AudioRouteModule.modelsInstalled());
  const [progress, setProgress] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => setInstalled(AudioRouteModule.modelsInstalled()), []);

  useEffect(() => {
    const subscription = AudioRouteModule.addListener('onModelProgress', ({ id, fraction }) =>
      setProgress((current) => ({ ...current, [id]: fraction })),
    );
    return () => subscription?.remove();
  }, []);

  if (!voiceSupported) {
    return (
      <Card>
        <Text color="faint">On-device voice needs the Android app build.</Text>
      </Card>
    );
  }

  const engine: SpeechEngine = state.speech;
  const voices = state.voices[engine] ?? { en: '', hi: '' };
  const build = state.kokoroBuild ?? 'compact';
  const root = AudioRouteModule.modelsRoot();

  const download = async (files: ModelFile[]) => {
    setError(null);
    for (const file of files.filter((entry) => !installed.includes(entry.id))) {
      setBusy(file.id);
      try {
        await AudioRouteModule.downloadModel(file.id, file.url, file.sha256);
      } catch (cause) {
        setError(getErrorMessage(cause, 'The download failed.'));
        break;
      } finally {
        setBusy(null);
        refresh();
      }
    }
  };

  const remove = (files: ModelFile[]) => {
    for (const file of files) AudioRouteModule.removeModel(file.id);
    refresh();
  };

  const specs = speechSpecs(engine, voices, root, build);
  const ready = installedFor(engine, voices, installed, build);

  const hear = async (language: 'en' | 'hi', id: string) => {
    const chosen = speechSpecs(engine, { ...voices, [language]: id }, root, build);
    if (!chosen || !installedFor(engine, { ...voices, [language]: id }, installed, build)) {
      setError('Download this voice first.');
      return;
    }
    setError(null);
    setBusy(`hear:${id}`);
    try {
      await AudioRouteModule.previewSpeech(chosen[language], SAMPLE[language]);
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const measure = async () => {
    if (!specs) return;
    setError(null);
    setBusy('measure');
    try {
      const result = await AudioRouteModule.benchmarkSpeech(specs.en, BENCH, state.speechRate);
      state.setMeasured(engine, result);
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const measured = state.measured[engine];
  const tooSlow = measured ? measured.rtf > KEEPS_UP_RTF : false;
  const listenerReady = installed.includes(LISTENER_MODEL.id);
  const accurateReady = installed.includes(ACCURATE_LISTENER_MODEL.id);
  const needed = modelsFor(engine, voices, build).filter((file) => !installed.includes(file.id));
  const neededBytes = needed.reduce((sum, file) => sum + file.bytes, 0);

  return (
    <Card>
      <View style={{ gap: theme.spacing.md }}>
        <Toggle
          label="Speak replies"
          detail={lab.speak ? 'Nova answers aloud.' : 'Nova listens and writes, but stays quiet.'}
          value={lab.speak}
          disabled={setVoice.isPending}
          onChange={(speak) => setVoice.mutate({ speak })}
        />
        <Toggle
          label="Wait for her name"
          detail="After 20 quiet seconds she acts only on what starts with “Nova”."
          value={lab.wakeWord}
          disabled={setVoice.isPending}
          onChange={(wakeWord) => setVoice.mutate({ wakeWord })}
        />

        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="caption" color="dim">
            Speak with
          </Text>
          {SPEECH_ENGINES.map((option) => {
            const on = state.speech === option.id;
            const result = state.measured[option.id];
            const verdict = result
              ? result.rtf <= KEEPS_UP_RTF
                ? `Keeps up here · first words ${(result.firstMs / 1000).toFixed(1)} s`
                : `${result.rtf.toFixed(1)}× too slow on this phone`
              : null;
            return (
              <Pressable
                key={option.id}
                accessibilityRole="radio"
                accessibilityState={{ selected: on }}
                accessibilityLabel={`${option.label}, ${option.tag}`}
                onPress={() => state.set({ speech: option.id })}
                style={[styles.engine, { padding: theme.spacing.md, borderRadius: theme.radius.md, borderColor: on ? theme.colors.signal : theme.colors.line }]}
              >
                <View style={{ gap: 4 }}>
                  <View style={[styles.line, { gap: theme.spacing.sm }]}>
                    <Icon name={on ? 'radio-button-on' : 'radio-button-off'} size={18} color={on ? theme.colors.signal : theme.colors.textFaint} />
                    <Text variant="bodyStrong" color={on ? 'signal' : 'text'}>
                      {option.label}
                    </Text>
                    <Text variant="micro" color="dim">
                      {option.tag.toUpperCase()}
                    </Text>
                  </View>
                  <Text variant="caption" color="faint">
                    {option.detail}
                  </Text>
                  {verdict ? (
                    <Text variant="caption" color={result && result.rtf > KEEPS_UP_RTF ? 'failed' : 'completed'}>
                      {verdict}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
          {engine === 'kokoro' ? (
            <View style={{ gap: theme.spacing.xs, marginTop: theme.spacing.xs }}>
              <Text variant="caption" color="dim">
                Kokoro file
              </Text>
              <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
                <Chip label={`Compact · ${bytes(KOKORO_MODEL.bytes)}`} selected={build === 'compact'} onPress={() => state.set({ kokoroBuild: 'compact' })} />
                <Chip label={`Faster · ${bytes(KOKORO_FAST_MODEL.bytes)}`} selected={build === 'fast'} onPress={() => state.set({ kokoroBuild: 'fast' })} />
              </View>
              <Text variant="caption" color="faint">
                The same voices. The bigger file runs about twice as fast on a phone.
              </Text>
            </View>
          ) : null}
        </View>

        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="caption" color="dim">
            Pause before she answers
          </Text>
          <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
            {PAUSE_CHOICES.map((seconds) => (
              <Chip
                key={seconds}
                label={`${seconds} s`}
                selected={state.pauseSeconds === seconds}
                onPress={() => {
                  state.set({ pauseSeconds: seconds });
                  if (isVoiceOn()) void retuneVoice();
                }}
              />
            ))}
          </View>
          <Text variant="caption" color="faint">
            How long you can stop mid-sentence before she takes it as finished. Longer if she answers half a thought;
            shorter for quicker replies.
          </Text>
        </View>

        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="caption" color="dim">
            Speaking speed
          </Text>
          <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
            {RATE_CHOICES.map((rate) => (
              <Chip
                key={rate}
                label={`${rate}×`}
                selected={state.speechRate === rate}
                onPress={() => {
                  state.set({ speechRate: rate });
                  if (isVoiceOn()) void retuneVoice();
                }}
              />
            ))}
          </View>
        </View>

        <>
          {needed.length > 0 ? (
            <Button
              label={
                busy
                  ? `Downloading… ${Math.round((progress[busy] ?? 0) * 100)}%`
                  : `Download ${bytes(neededBytes)}`
              }
              leftIcon={
                <Icon name="cloud-download-outline" size={18} color={theme.colors.onSignal} />
              }
              loading={false}
              disabled={busy !== null}
              onPress={() => void download(needed)}
            />
          ) : null}

          {(['en', 'hi'] as const).map((language) => (
            <View key={language} style={{ gap: theme.spacing.xs }}>
              <Text variant="caption" color="dim">
                {language === 'en' ? 'English voice' : 'Hindi voice'}
              </Text>
              {voicesOf(engine, language).map(
                (entry) => {
                  const on = voices[language] === entry.id;
                  return (
                    <View
                      key={entry.id}
                      style={[
                        styles.row,
                        {
                          borderColor: on ? theme.colors.signal : theme.colors.line,
                          borderRadius: theme.radius.md,
                        },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="radio"
                        accessibilityState={{ selected: on }}
                        accessibilityLabel={`${entry.label}, ${entry.detail}`}
                        onPress={() => state.setVoice(engine, language, entry.id)}
                        style={[styles.choice, { paddingHorizontal: theme.spacing.md }]}
                      >
                        <Text variant="bodyStrong" color={on ? 'signal' : 'text'}>
                          {entry.label}
                        </Text>
                        <Text variant="caption" color="faint" numberOfLines={1}>
                          {entry.detail}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Hear ${entry.label}`}
                        onPress={() => void hear(language, entry.id)}
                        style={styles.play}
                      >
                        {busy === `hear:${entry.id}` ? (
                          <ActivityIndicator size="small" color={theme.colors.signal} />
                        ) : (
                          <Icon name="play-outline" size={18} color={theme.colors.textDim} />
                        )}
                      </Pressable>
                    </View>
                  );
                },
              )}
            </View>
          ))}

          {ready ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Button
                label={busy === 'measure' ? 'Measuring…' : 'Test speed'}
                variant="secondary"
                size="sm"
                disabled={busy !== null}
                onPress={() => void measure()}
              />
              {measured ? (
                <Text variant="caption" color={tooSlow ? 'failed' : 'completed'}>
                  First words in {(measured.firstMs / 1000).toFixed(1)} s ·{' '}
                  {(1 / measured.rtf).toFixed(1)}× real time
                  {tooSlow
                    ? ' — too slow on this phone; she would pause mid-reply.'
                    : ' — keeps up.'}
                  {measured.loadMs ? ` (model loaded in ${(measured.loadMs / 1000).toFixed(1)} s)` : ''}
                </Text>
              ) : (
                <Text variant="caption" color="faint">
                  Measures this phone with the chosen voice. Under {KEEPS_UP_RTF}× the time of
                  speech is what keeps up.
                </Text>
              )}
              {tooSlow && engine !== 'piper' ? (
                <Button
                  label={engine === 'kokoro' ? 'Use Supertonic instead' : 'Use Piper instead'}
                  variant="ghost"
                  size="sm"
                  onPress={() => state.set({ speech: engine === 'kokoro' ? 'supertonic' : 'piper' })}
                />
              ) : null}
              <Button
                label="Remove these files"
                variant="ghost"
                size="sm"
                onPress={() => remove(modelsFor(engine, voices, build))}
              />
            </View>
          ) : null}
        </>

        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="caption" color="dim">
            Hearing · English
          </Text>
          <Text variant="caption" color="faint">
            {listenerReady
              ? 'On this phone: words appear as you speak, and nothing is uploaded. Hindi speech is not understood.'
              : 'She hears on this phone, so the listener must be downloaded once before Talk works.'}
          </Text>
          {!listenerReady ? (
            <Button
              label={
                busy === LISTENER_MODEL.id
                  ? `Downloading… ${Math.round((progress[LISTENER_MODEL.id] ?? 0) * 100)}%`
                  : `Download ${bytes(LISTENER_MODEL.bytes)}`
              }
              leftIcon={
                <Icon name="cloud-download-outline" size={18} color={theme.colors.onSignal} />
              }
              disabled={busy !== null}
              onPress={() => void download([LISTENER_MODEL])}
            />
          ) : null}
        </View>

        {listenerReady ? (
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="caption" color="dim">
              Accurate hearing · English
            </Text>
            <Text variant="caption" color="faint">
              {accurateReady
                ? 'On: words still appear as you speak, then each sentence is read again by parakeet (the model Phonon-2 is built on) and that is what Nova gets. Costs a moment after you stop.'
                : 'Optional. Reads each sentence a second time with parakeet — the model Phonon-2 is built on — for fewer misheard words. A large download.'}
            </Text>
            {accurateReady ? (
              <Button label="Remove accurate hearing" variant="ghost" size="sm" onPress={() => remove([ACCURATE_LISTENER_MODEL])} />
            ) : (
              <Button
                label={
                  busy === ACCURATE_LISTENER_MODEL.id
                    ? `Downloading… ${Math.round((progress[ACCURATE_LISTENER_MODEL.id] ?? 0) * 100)}%`
                    : `Download ${bytes(ACCURATE_LISTENER_MODEL.bytes)}`
                }
                variant="secondary"
                disabled={busy !== null}
                onPress={() => void download([ACCURATE_LISTENER_MODEL])}
              />
            )}
          </View>
        ) : null}

        {voiceOn ? (
          <Text variant="caption" color="faint">
            Voice is on: turn it off and on again for a change here to take effect.
          </Text>
        ) : null}
        {error ? (
          <Text variant="caption" color="failed">
            {error}
          </Text>
        ) : null}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  row: { flexDirection: 'row', alignItems: 'center', borderWidth: 1 },
  choice: { flex: 1, paddingVertical: 10, gap: 2 },
  play: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  engine: { borderWidth: 1 },
  line: { flexDirection: 'row', alignItems: 'center' },
});
