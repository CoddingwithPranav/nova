// MIUI (and Android 10+'s "override force-dark") recolours a light view dark
// when the system is in dark mode: a lime bubble came out olive with its dark
// text turned white. The app draws its own theme, so it opts out.
const { withAndroidStyles, AndroidConfig } = require('expo/config-plugins');

module.exports = function withNoForceDark(config) {
  return withAndroidStyles(config, (mod) => {
    mod.modResults = AndroidConfig.Styles.assignStylesValue(mod.modResults, {
      add: true,
      parent: AndroidConfig.Styles.getAppThemeGroup(),
      name: 'android:forceDarkAllowed',
      value: 'false',
    });
    return mod;
  });
};
