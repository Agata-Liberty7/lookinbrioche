#!/usr/bin/env bash
set -euo pipefail

rm -rf dist
mkdir -p dist

cp index.html login.html shop.html admin.html planning-core.js core.js firebase.js i18n.js analytics.js install-prompt.js style.css sw.js manifest.json admin-manifest.json robots.txt sitemap.xml dist/

if [ -d icons ]; then
  cp -R icons dist/icons
fi

if [ -d assets ]; then
  cp -R assets dist/assets
fi
