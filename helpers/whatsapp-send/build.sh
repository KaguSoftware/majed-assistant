#!/bin/sh
# Builds the WhatsApp send helper, checks it, signs it and wraps it in
# .build/WhatsAppSendHelper.app. That app is what gets the Accessibility
# permission, and it is started with `open`, so the permission is its own and
# not the caller's (node, Terminal or launchd).
#
# Signing is ad hoc with a fixed identifier, like the other helpers, unless
# SIGN_IDENTITY names a code-signing identity from the keychain. An ad-hoc
# signature changes on every rebuild, so macOS forgets the permission and it
# has to be allowed again; a real identity keeps it across rebuilds.
set -e
cd "$(dirname "$0")"
swift build -c release || {
  # A build folder left by an older Swift toolchain fails with odd errors (on 11 Dec: "FileManager has no
  # member default"). Clean it and try once more.
  echo "swift build failed; removing .build and trying once more"
  rm -rf .build
  swift build -c release
}
BIN=.build/release/whatsapp-send-helper
"$BIN" self-test
APP=.build/WhatsAppSendHelper.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$BIN" "$APP/Contents/MacOS/whatsapp-send-helper"
cp Sources/whatsapp-send-helper/Info.plist "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleExecutable string whatsapp-send-helper" -c "Add :CFBundlePackageType string APPL" -c "Add :LSUIElement bool true" "$APP/Contents/Info.plist"
../sign.sh "$APP" com.majed.assistant.whatsapp-send-helper Accessibility
echo "built $(pwd)/$APP"
