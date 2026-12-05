#!/bin/sh
# Builds the helper and signs it ad hoc. The binary lands in .build/release/eventkit-helper.
set -e
cd "$(dirname "$0")"
swift build -c release
codesign --force --sign - --identifier com.majed.assistant.eventkit-helper .build/release/eventkit-helper
echo "built $(pwd)/.build/release/eventkit-helper"
