#!/bin/sh
# Builds the push-to-talk helper, signs it ad hoc and wraps it in
# .build/PushToTalk.app, which is what macOS shows the microphone prompt for.
# Rebuilding changes the signature, so macOS asks for the microphone again.
set -e
cd "$(dirname "$0")"
swift build -c release
BIN=.build/release/push-to-talk
"$BIN" --self-test
APP=.build/PushToTalk.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$BIN" "$APP/Contents/MacOS/push-to-talk"
cp Sources/push-to-talk/Info.plist "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleExecutable string push-to-talk" -c "Add :CFBundlePackageType string APPL" -c "Add :LSUIElement bool true" "$APP/Contents/Info.plist"
../../../helpers/sign.sh "$APP" com.majed.assistant.push-to-talk Microphone SpeechRecognition
echo "built $(pwd)/$APP"
