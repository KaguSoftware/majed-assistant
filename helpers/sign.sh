#!/bin/sh
# Signs one helper app and keeps its macOS permissions working across rebuilds.
#
#   helpers/sign.sh APP IDENTIFIER SERVICE...
#
# Signs with SIGN_IDENTITY (a code-signing identity in the keychain; helpers/make-signing-identity.sh makes one)
# or, without it, ad hoc. macOS ties a granted permission (microphone, speech recognition, Accessibility,
# calendars) to the app's signature. An ad-hoc signature changes on every build, and the old permission entry then
# stays listed as on but no longer matches, so the app is silently refused: push-to-talk stopped hearing anything
# after a rebuild on 11 Dec. So when the signature's requirement differs from the last build, the old entries for
# SERVICE... are reset here, and macOS asks once again the next time the app needs them. With SIGN_IDENTITY the
# requirement stays the same and nothing is reset.
set -e
APP="$1"; ID="$2"; shift 2
# Finder attributes on the copied files make codesign refuse the bundle.
xattr -cr "$APP"
codesign --force --sign "${SIGN_IDENTITY:--}" --identifier "$ID" "$APP"
NOW=$(codesign -d -r- "$APP" 2>&1 | sed -n 's/^designated => //p')
STAMP="$(dirname "$APP")/.signed-requirement"
BEFORE=$(cat "$STAMP" 2>/dev/null || true)
if [ "$NOW" != "$BEFORE" ]; then
  for SERVICE in "$@"; do tccutil reset "$SERVICE" "$ID" >/dev/null 2>&1 || true; done
  printf '%s' "$NOW" > "$STAMP"
  echo "signature changed: reset $* for $ID, so macOS asks again on first use"
fi
