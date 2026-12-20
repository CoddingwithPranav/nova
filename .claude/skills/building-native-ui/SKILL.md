---
name: building-native-ui
description: Complete guide for building beautiful apps with Expo Router. Covers fundamentals, styling, components, navigation, animations, patterns, and native tabs.
version: 1.0.1
license: MIT
---

# Expo UI Guidelines

## Running the App

**CRITICAL: Always try Expo Go first before creating custom builds.**

Most Expo apps work in Expo Go without any custom native code. Before running `npx expo run:ios` or `npx expo run:android`:

1. **Start with Expo Go**: Run `npx expo start` and scan the QR code
2. **Test thoroughly** in Expo Go before assuming you need a dev build
3. **Custom builds required only for**: local Expo modules, Apple targets/widgets, third-party native modules not in Expo Go, custom native config

## Code Style

- Use kebab-case for file names: `comment-card.tsx`
- Always use import statements at the top of the file
- Never use special characters in file names
- Remove old route files when restructuring navigation
- Configure `tsconfig.json` path aliases; prefer `@/` over relative imports

## Routes

- Routes belong in the `app/` directory
- Never co-locate components, types, or utilities in `app/` — anti-pattern
- Ensure `app/` always has a route matching `"/"` (may be inside a group)

## Library Preferences

- `expo-image` not React Native `Image` or `<img>`
- `expo-audio` not `expo-av`
- `expo-video` not `expo-av`
- `expo-image` with `source="sf:name"` for SF Symbols
- `react-native-safe-area-context` not React Native `SafeAreaView`
- `process.env.EXPO_OS` not `Platform.OS`
- `React.use` not `React.useContext`
- `expo-glass-effect` for liquid glass backdrops
- Never use removed modules: Picker, WebView, SafeAreaView, AsyncStorage (from react-native core)

## Responsiveness

- Wrap root component in ScrollView for responsiveness
- Use `<ScrollView contentInsetAdjustmentBehavior="automatic" />` instead of `<SafeAreaView>`
- Apply `contentInsetAdjustmentBehavior="automatic"` to FlatList and SectionList too
- Use flexbox instead of Dimensions API
- Prefer `useWindowDimensions` over `Dimensions.get()`

## Behavior

- Use expo-haptics conditionally on iOS: `if (process.env.EXPO_OS === 'ios') Haptics.impactAsync()`
- Use views with built-in haptics like `<Switch />` from React Native
- First child of a Stack route should almost always be a ScrollView with `contentInsetAdjustmentBehavior`
- Prefer `headerSearchBarOptions` in Stack.Screen options over custom search UI
- Use `<Text selectable />` on text containing data the user might copy
- Format large numbers: `1.4M`, `38k`

# Styling

Follow Apple Human Interface Guidelines.

## General Rules

- Prefer `flex gap` over margin and padding styles
- Prefer padding over margin where possible
- Always account for safe area (stack headers, tabs, or `contentInsetAdjustmentBehavior`)
- Inline styles for dynamic values; `StyleSheet.create` for static reused styles
- Add entering/exiting animations for state changes
- Use `{ borderCurve: 'continuous' }` for rounded corners (not capsule shapes)
- Use `contentContainerStyle` padding on ScrollView (reduces clipping)
- CSS and Tailwind are not supported — use inline styles or StyleSheet

## Shadows

Use CSS `boxShadow` style prop. **Never** use legacy React Native shadow/elevation:

```tsx
<View style={{ boxShadow: "0 1px 2px rgba(0, 0, 0, 0.05)" }} />
```

# Navigation

## Link

```tsx
import { Link } from 'expo-router';
<Link href="/path" />
<Link href="/path" asChild><Pressable>...</Pressable></Link>
```

Include `<Link.Preview>` to follow iOS conventions where possible.

## Stack

- Always use `_layout.tsx` to define stacks
- Set page title via `Stack.Screen options={{ title: "..." }}` — not a custom Text element

## Context Menus

```tsx
<Link href="/settings" asChild>
  <Link.Trigger><Pressable><Card /></Pressable></Link.Trigger>
  <Link.Menu>
    <Link.MenuAction title="Share" icon="square.and.arrow.up" onPress={handleShare} />
    <Link.MenuAction title="Delete" icon="trash" destructive onPress={handleDelete} />
  </Link.Menu>
</Link>
```

## Modal

```tsx
<Stack.Screen name="modal" options={{ presentation: "modal" }} />
```

## Form Sheet

```tsx
<Stack.Screen
  name="sheet"
  options={{
    presentation: "formSheet",
    sheetGrabberVisible: true,
    sheetAllowedDetents: [0.5, 1.0],
    contentStyle: { backgroundColor: "transparent" },
  }}
/>
```

## Common Route Structure (Tabs + Stacks)

```
app/
  _layout.tsx — <NativeTabs />
  (index,search)/
    _layout.tsx — <Stack />
    index.tsx
    search.tsx
```

```tsx
// app/_layout.tsx
import { NativeTabs, Icon, Label } from "expo-router/unstable-native-tabs";
export default function Layout() {
  return (
    <NativeTabs>
      <NativeTabs.Trigger name="(index)">
        <Icon sf="list.dash" />
        <Label>Items</Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(search)" role="search" />
    </NativeTabs>
  );
}
```

## Stack Options (transparent large title)

```tsx
<Stack screenOptions={{
  headerTransparent: true,
  headerShadowVisible: false,
  headerLargeTitleShadowVisible: false,
  headerLargeStyle: { backgroundColor: "transparent" },
  headerLargeTitle: true,
  headerBlurEffect: "none",
  headerBackButtonDisplayMode: "minimal",
}} />
```
