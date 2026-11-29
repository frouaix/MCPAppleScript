#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PACKAGE="$ROOT/packages/mcp-server"
DIST="$ROOT/dist"
APP="$DIST/MCPAppleScript.app"
MACOS="$APP/Contents/MacOS"
SIGNING_IDENTITY="${MCP_APP_SIGNING_IDENTITY:--}"

mkdir -p "$MACOS"
cd "$PACKAGE"
pnpm build
cp "$PACKAGE/native/LocalApp/Info.plist" "$APP/Contents/Info.plist"
swiftc -parse-as-library "$PACKAGE/native/LocalApp/main.swift" -o "$MACOS/MCPAppleScript"
ditto "$PACKAGE/dist/MCPBridge.app" "$MACOS/MCPBridge.app"

pnpm exec esbuild src/app-service.ts --bundle --platform=node --target=node20 --format=cjs \
  --outfile="$DIST/local-app-service.cjs" --packages=bundle --external:node:sea \
  --external:node:module

cat > "$DIST/local-app-sea.json" <<EOF
{
  "main": "$DIST/local-app-service.cjs",
  "output": "$DIST/local-app-sea.blob",
  "disableExperimentalSEAWarning": true,
  "useSnapshot": false,
  "useCodeCache": true
}
EOF
node --experimental-sea-config "$DIST/local-app-sea.json"
cp "$(command -v node)" "$MACOS/mcp-app-service"
codesign --remove-signature "$MACOS/mcp-app-service"
pnpm exec postject "$MACOS/mcp-app-service" NODE_SEA_BLOB "$DIST/local-app-sea.blob" \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 \
  --macho-segment-name NODE_SEA
codesign --force --sign "$SIGNING_IDENTITY" "$MACOS/MCPBridge.app"
codesign --force --sign "$SIGNING_IDENTITY" \
  --identifier com.mcp-applescript.local-app.service "$MACOS/mcp-app-service"
codesign --force --sign "$SIGNING_IDENTITY" "$APP"
codesign --verify --deep --strict "$APP"
if [[ "$SIGNING_IDENTITY" == "-" ]]; then
  echo "Built $APP (ad-hoc signed; identity across updates is not verified)."
else
  echo "Built $APP (signed; macOS attribution and identity across updates must be verified)."
fi
