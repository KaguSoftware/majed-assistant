#!/bin/sh
# Builds the push-to-talk helper, signs it (helpers/sign.sh) and wraps it in
# .build/PushToTalk.app, which is what macOS shows the microphone prompt for.
# With SIGN_IDENTITY (env or .env.local) the signature, and so the permissions, survive rebuilds.
set -e
cd "$(dirname "$0")"
swift build -c release || {
  # A build folder left by an older Swift toolchain fails with odd errors (on 11 Dec: "FileManager has no
  # member default"). Clean it and try once more.
  echo "swift build failed; removing .build and trying once more"
  rm -rf .build
  swift build -c release
}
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
