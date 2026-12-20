// The app's entry: Expo Router, plus the home-screen widgets' headless task,
// which Android runs without the app open (src/widgets/task.tsx).
import 'expo-router/entry';
import { registerWidgetTaskHandler } from 'react-native-android-widget';

import { widgetTaskHandler } from './src/widgets/task';

registerWidgetTaskHandler(widgetTaskHandler);
