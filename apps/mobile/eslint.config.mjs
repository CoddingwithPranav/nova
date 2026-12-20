import base from '@homelab/config/eslint';

export default [
  ...base,
  { ignores: ['.expo/**', 'android/**', 'ios/**', 'expo-env.d.ts', '*.config.js', 'plugins/**', 'metro.config.js', 'src/theme/splashColors.js'] },
  {
    rules: {
      // RN 0.85's stock Pressable crashes under React 19 + Fabric ("Cannot read
      // property 'forEach' of null"), and the crash surfaces at an innocent
      // Button elsewhere on the screen. Every pressable surface uses the
      // gesture-handler one. See CLAUDE.md "Pressable Teardown Rule".
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'react-native',
              importNames: ['Pressable', 'TouchableOpacity', 'TouchableHighlight', 'SafeAreaView'],
              message:
                "Use Pressable from 'react-native-gesture-handler' and SafeAreaView from 'react-native-safe-area-context'.",
            },
          ],
        },
      ],
    },
  },
];
