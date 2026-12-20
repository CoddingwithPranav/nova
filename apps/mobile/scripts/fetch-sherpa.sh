#!/usr/bin/env bash
# sherpa-onnx for the audio-route module: the Kotlin API as a jar and the
# arm64 native library, unpacked from the release AAR. Fetched at build time
# and gitignored — a 39 MB binary does not belong in git. Idempotent.
#
# Unpacked rather than depended on as an .aar: Gradle refuses a local .aar in a
# library module, and unpacking keeps only the one ABI the APK ships.
set -euo pipefail
VERSION="1.13.8"
SHA256="b22c3fc1b6a45666d28892bb2f7694beeb77a8362d7ebd77c1a5431ec9435471"
URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/v${VERSION}/sherpa-onnx-static-link-onnxruntime-${VERSION}.aar"

here="$(cd "$(dirname "$0")/.." && pwd)"
module="$here/modules/audio-route/android"
jar="$module/libs/sherpa-onnx-${VERSION}.jar"
so="$module/src/main/jniLibs/arm64-v8a/libsherpa-onnx-jni.so"
[[ -f "$jar" && -f "$so" ]] && exit 0

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
echo "Fetching sherpa-onnx ${VERSION}…"
curl -fsSL -o "$tmp/sherpa.aar" "$URL"
echo "${SHA256}  $tmp/sherpa.aar" | sha256sum -c --quiet -
unzip -q "$tmp/sherpa.aar" classes.jar 'jni/arm64-v8a/*' -d "$tmp/aar"
mkdir -p "$(dirname "$jar")" "$(dirname "$so")"
rm -f "$module"/libs/sherpa-onnx-*.jar
cp "$tmp/aar/classes.jar" "$jar"
cp "$tmp/aar/jni/arm64-v8a/"*.so "$(dirname "$so")/"
echo "sherpa-onnx ${VERSION} ready."
