/**
 * Expo app config — JS form so the splash background can be `require`d from
 * the theme layer (`splashColors.js`), keeping splash, adaptive icon and the
 * default theme's ink one colour.
 *
 * @type {import('expo/config').ExpoConfig}
 */
const { BG_BASE } = require('./src/theme/splashColors');

module.exports = {
  expo: {
    name: 'Nova',
    slug: 'homelab-nova',
    version: '1.0.0',
    orientation: 'portrait',
    icon: './assets/images/icon.png',
    // `homelab://` — also listed in the API's Better Auth `trustedOrigins`.
    scheme: 'homelab',
    userInterfaceStyle: 'automatic',
    platforms: ['android', 'ios'],
    // Expo's push service needs the EAS project id — @pranavninja/homelab-nova,
    // made by `eas init` on 2026-09-28. Not a secret; EAS_PROJECT_ID overrides it.
    owner: 'pranavninja',
    extra: { eas: { projectId: process.env.EAS_PROJECT_ID || '35927bb1-5903-4c95-b4b7-93cee53937fa' } },
    ios: {
      bundleIdentifier: 'xyz.zivochat.nova',
      supportsTablet: true,
      infoPlist: {
        NSMicrophoneUsageDescription: 'Nova listens through the microphone while voice is on.',
        UIBackgroundModes: ['audio'],
      },
    },
    android: {
      package: 'xyz.zivochat.nova',
      // Firebase, for push on Android: the file is the operator's own
      // (docs/mobile.md, Push). Absent, the app builds and simply polls.
      ...(require('node:fs').existsSync(require('node:path').join(__dirname, 'google-services.json')) ? { googleServicesFile: './google-services.json' } : {}),
      adaptiveIcon: {
        backgroundColor: BG_BASE,
        backgroundImage: './assets/images/android-icon-background.png',
        foregroundImage: './assets/images/android-icon-foreground.png',
        monochromeImage: './assets/images/android-icon-monochrome.png',
      },
      predictiveBackGestureEnabled: false,
      // The lab on a laptop is plain http on the LAN; production is https.
      usesCleartextTraffic: true,
      // The voice service and its permissions are declared by the audio-route
      // module's own AndroidManifest.xml and merged by Gradle.
      permissions: ['android.permission.RECORD_AUDIO', 'android.permission.MODIFY_AUDIO_SETTINGS'],
    },
    plugins: [
      'expo-router',
      ['expo-audio', { microphonePermission: false, recordAudioAndroid: false }],
      [
        'expo-splash-screen',
        {
          backgroundColor: BG_BASE,
          image: './assets/images/splash-icon.png',
          imageWidth: 120,
        },
      ],
      'expo-secure-store',
      // Push (docs/mobile.md, Push): the account alerts and ready reviews.
      ['expo-notifications', { color: BG_BASE }],
      'expo-video',
      [
        'expo-image-picker',
        { photosPermission: 'Pick a picture or video to upload to the lab.', cameraPermission: false },
      ],
      // enforceContrast:false lets the in-app theme drive the Android nav-bar
      // icon style; otherwise Android forces a scrim and follows the OS.
      ['expo-navigation-bar', { enforceContrast: false }],
      './plugins/with-no-force-dark',
      // "Make something inspired by this Reel" from the OS share sheet
      // (Android only — iOS is kept in config but not built, and its share
      // extension needs a patch-package step this repo has no use for).
      // Text/URL sharing is the plugin's default; nothing else to enable.
      ['expo-share-intent', { disableIOS: true }],
      // The Performance widget (src/widgets). The orb and the brain are native
      // animated widgets in modules/nova-widgets, declared by its manifest.
      // 30 minutes is Android's shortest periodic update; the app redraws them
      // sooner whenever it knows something changed.
      [
        'react-native-android-widget',
        {
          widgets: [
            {
              name: 'NovaPerformance',
              label: 'Performance',
              description: 'Views this week across every channel.',
              minWidth: '250dp',
              minHeight: '110dp',
              targetCellWidth: 4,
              targetCellHeight: 2,
              previewImage: './assets/widgets/performance.png',
              resizeMode: 'horizontal|vertical',
              updatePeriodMillis: 1800000,
            },
          ],
        },
      ],
    ],
    experiments: {
      typedRoutes: true,
      // Off, as in zivochat: RN 0.85 + React 19 + Fabric Pressables crash with
      // "Cannot read property 'forEach' of null" under the compiler.
      reactCompiler: false,
    },
  },
};
