#!/bin/sh
# Builds the helper and signs it (SIGN_IDENTITY, else ad hoc; see ../sign.sh). Binary: .build/release/eventkit-helper.
# Also wraps it in .build/EventKitHelper.app, which is what macOS can show the
# calendar permission prompt for (a bare command-line binary often gets none).
set -e
cd "$(dirname "$0")"
swift build -c release || {
  # A build folder left by an older Swift toolchain fails with odd errors (on 11 Dec: "FileManager has no
  # member default"). Clean it and try once more.
  echo "swift build failed; removing .build and trying once more"
  rm -rf .build
  swift build -c release
}
codesign --force --sign "${SIGN_IDENTITY:--}" --identifier com.majed.assistant.eventkit-helper .build/release/eventkit-helper
APP=.build/EventKitHelper.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp .build/release/eventkit-helper "$APP/Contents/MacOS/eventkit-helper"
cp Sources/eventkit-helper/Info.plist "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleExecutable string eventkit-helper" -c "Add :CFBundlePackageType string APPL" -c "Add :LSUIElement bool true" "$APP/Contents/Info.plist"
../sign.sh "$APP" com.majed.assistant.eventkit-helper Calendar Reminders
echo "built $(pwd)/.build/release/eventkit-helper and $(pwd)/$APP"
