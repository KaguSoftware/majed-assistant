#!/bin/sh
# One time only: makes a code-signing identity for the assistant's helpers, so their microphone, speech,
# Accessibility and calendar permissions survive every rebuild. Adds SIGN_IDENTITY to .env.local.
# macOS asks for your login password once, to trust the certificate for code signing.
set -e
NAME="Majed Assistant Local"
cd "$(dirname "$0")/.."
if security find-identity -v -p codesigning | grep -q "\"$NAME\""; then
  echo "\"$NAME\" already exists."
else
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  cat > "$TMP/cert.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $NAME
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
  # /usr/bin/openssl is LibreSSL, whose .p12 files the keychain imports.
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout "$TMP/key.pem" -out "$TMP/cert.pem" -config "$TMP/cert.cnf"
  /usr/bin/openssl pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" -out "$TMP/id.p12" -passout pass:assistant
  KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
  security import "$TMP/id.p12" -k "$KEYCHAIN" -P assistant -T /usr/bin/codesign
  security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$TMP/cert.pem"
  echo "Made \"$NAME\"."
fi
if ! grep -q '^SIGN_IDENTITY=' .env.local 2>/dev/null; then
  printf '\nSIGN_IDENTITY="%s"\n' "$NAME" >> .env.local
  echo "Added SIGN_IDENTITY to .env.local."
fi
echo "Next rebuilds keep their permissions. Each helper asks once more after its first build with this identity."
