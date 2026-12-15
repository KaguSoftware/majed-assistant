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
# make-signing-identity.sh writes SIGN_IDENTITY to .env.local, which build.sh (by hand or from the updater) never
# loads, so every build was signed ad hoc and lost its permissions (11 Dec). Read it from there when it isn't set.
if [ -z "${SIGN_IDENTITY:-}" ]; then
  ENV_FILE="$(cd "$(dirname "$0")/.." && pwd)/.env.local"
  if [ -f "$ENV_FILE" ]; then
    SIGN_IDENTITY=$(sed -n 's/^SIGN_IDENTITY=//p' "$ENV_FILE" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/")
  fi
fi
# Finder attributes on the copied files make codesign refuse the bundle.
xattr -cr "$APP"
codesign --force --sign "${SIGN_IDENTITY:--}" --identifier "$ID" "$APP"
# Newer macOS prints the line as "# designated => ...".
NOW=$(codesign -d -r- "$APP" 2>&1 | sed -n 's/^#* *designated => //p')
# Unreadable: treat it as changed, so a stale permission is reset rather than silently refusing the app.
if [ -z "$NOW" ]; then echo "could not read the signature requirement of $APP; resetting its permissions" >&2; NOW="unknown-$(date +%s)"; fi
# Kept outside .build, so cleaning the build does not count as a new signature. Run from the helper folder.
STAMP=".signed-requirement"
# Builds before 11 Dec kept it inside .build.
BEFORE=$(cat "$STAMP" 2>/dev/null || cat "$(dirname "$APP")/.signed-requirement" 2>/dev/null || true)
if [ "$NOW" != "$BEFORE" ]; then
  for SERVICE in "$@"; do tccutil reset "$SERVICE" "$ID" >/dev/null 2>&1 || true; done
  echo "signature changed: reset $* for $ID, so macOS asks again on first use"
fi
printf '%s' "$NOW" > "$STAMP"
