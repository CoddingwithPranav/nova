// Expo configures Metro for a pnpm monorepo on its own (watch folders, the
// isolated `node_modules` layout, symlinks). Kept as a file so there is one
// obvious place to add to it, not because it adds anything today.
const { getDefaultConfig } = require('expo/metro-config');

module.exports = getDefaultConfig(__dirname);
