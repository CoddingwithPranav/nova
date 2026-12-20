import { ActivityIndicator, ScrollView, View } from 'react-native';

import { Chip, Sheet, Text } from '@/components/primitives';
import { useNeuron } from '@/hooks/api/nova';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

const KIND_LABEL = { fact: 'Memory', tool: 'Capability', doc: 'Knowledge' } as const;

/**
 * What a tapped neuron holds — the phone's `NeuronCard`. Its neighbours are
 * the synapses: tapping one travels there, and the orb or brain follows.
 */
export function NeuronSheet({ id, onSelect, onClose }: { id: string | null; onSelect: (id: string) => void; onClose: () => void }) {
  const theme = useTheme();
  const neuron = useNeuron(id);
  const data = neuron.data;

  return (
    <Sheet visible={Boolean(id)} title={data ? KIND_LABEL[data.kind] : 'Neuron'} onClose={onClose}>
      {neuron.isLoading ? <ActivityIndicator color={theme.colors.signal} /> : null}
      {neuron.isError ? (
        <Text variant="caption" color="failed">
          {getErrorMessage(neuron.error)}
        </Text>
      ) : null}
      {data ? (
        <View style={{ gap: theme.spacing.sm }}>
          <Text variant="bodyStrong">{data.title}</Text>
          <Text variant="caption" color="faint">
            {[data.group, data.source, data.parts > 1 ? `${data.parts} parts` : null].filter(Boolean).join(' · ')}
          </Text>
          <ScrollView style={{ maxHeight: 260 }}>
            <Text variant="body" color="dim" selectable>
              {data.content}
            </Text>
          </ScrollView>
          {data.neighbours.length ? (
            <>
              <Text variant="caption" color="dim">
                Connected to
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.sm }}>
                {data.neighbours.slice(0, 12).map((neighbour) => (
                  <Chip key={neighbour.id} label={neighbour.title} onPress={() => onSelect(neighbour.id)} />
                ))}
              </View>
            </>
          ) : null}
        </View>
      ) : null}
      <View style={{ height: theme.spacing.sm }} />
    </Sheet>
  );
}
