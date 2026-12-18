#!/bin/bash
# Mac worker: Electron build + notarizace + upload GitHub Release s SHA256SUMS.
# Spouštět na MacBooku s Xcode CLT + Developer ID + přihlášeným `gh`
# (uživatelský účet, NE ambient GITHUB_TOKEN z Cursoru).
#
# Použití:
#   cd /path/to/Scanner
#   git checkout cursor/security-hardening-5c85 && git pull
#   ./scripts/mac-release-upload.sh 1.0.1
#
# Volitelné env:
#   SKIP_NOTARIZE=1          — jen codesign; asset BEZ „-notarized“
#   CSC_NAME / CODESIGN_IDENTITY — Developer ID Application
#   APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER_ID — notarytool (.p8)
#   nebo keychain profil „scanerip“ / „notarytool-profile“
#   TEAM_ID                  — default 5VL45NGMHA

set -euo pipefail

VERSION="${1:-}"
if [[ -z "${VERSION}" ]]; then
  echo "Usage: $0 <version>   např. $0 1.0.1" >&2
  exit 1
fi
VERSION="${VERSION#v}"
TAG="v${VERSION}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${REPO_ROOT}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Tento skript musí běžet na macOS (Darwin)." >&2
  exit 1
fi

TEAM_ID="${TEAM_ID:-5VL45NGMHA}"
DIST_DIR="${REPO_ROOT}/dist/release-${VERSION}"
export CSC_IDENTITY_AUTO_DISCOVERY="${CSC_IDENTITY_AUTO_DISCOVERY:-true}"

NOTARIZED=1
if [[ "${SKIP_NOTARIZE:-0}" == "1" ]]; then
  NOTARIZED=0
fi
if [[ "${NOTARIZED}" -eq 1 ]]; then
  SUFFIX="macos-arm64-notarized"
else
  SUFFIX="macos-arm64"
fi
ZIP_NAME="ScanerIP-${VERSION}-${SUFFIX}.zip"
DMG_NAME="ScanerIP-${VERSION}-${SUFFIX}.dmg"

echo "==> Repo: ${REPO_ROOT}"
echo "==> Verze: ${VERSION} (tag ${TAG})"
echo "==> Asset suffix: ${SUFFIX}"
echo "==> Arch: $(uname -m) (očekává se arm64)"
echo "==> Team ID: ${TEAM_ID}"

PKG_VERSION="$(node -p "require('./package.json').version")"
if [[ "${PKG_VERSION}" != "${VERSION}" ]]; then
  echo "package.json version (${PKG_VERSION}) != ${VERSION}. Uprav package.json a commitni před release." >&2
  exit 1
fi

# credentials z .env.build (gitignored), pokud existuje
if [[ -f "${REPO_ROOT}/.env.build" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${REPO_ROOT}/.env.build"
  set +a
fi

mkdir -p "${DIST_DIR}"
rm -rf /tmp/ScanerIP-dist
mkdir -p /tmp/ScanerIP-dist

echo "==> npm ci / install"
if [[ -f package-lock.json ]]; then
  npm ci
else
  npm install
fi

echo "==> SSID helper + vite + electron-builder (mac arm64 dmg+zip)"
node scripts/build-ssid-helper.mjs || echo "Varování: build-ssid-helper selhal (pokračuji, pokud dylib už existuje)." >&2
npx vite build
npx electron-builder --mac --arm64 -p never

BUILT_ZIP="$(ls -1 /tmp/ScanerIP-dist/ScanerIP-${VERSION}-macos-arm64.zip 2>/dev/null | head -1 || true)"
BUILT_DMG="$(ls -1 /tmp/ScanerIP-dist/ScanerIP-${VERSION}-macos-arm64.dmg 2>/dev/null | head -1 || true)"
# fallback starší / electron-builder default pojmenování
if [[ -z "${BUILT_ZIP}" ]]; then
  BUILT_ZIP="$(ls -1 /tmp/ScanerIP-dist/*${VERSION}*arm64*.zip 2>/dev/null | head -1 || true)"
fi
if [[ -z "${BUILT_DMG}" ]]; then
  BUILT_DMG="$(ls -1 /tmp/ScanerIP-dist/*${VERSION}*arm64*.dmg 2>/dev/null | head -1 || true)"
fi

if [[ -z "${BUILT_ZIP}" && -z "${BUILT_DMG}" ]]; then
  echo "Chybí build artefakty v /tmp/ScanerIP-dist:" >&2
  ls -la /tmp/ScanerIP-dist >&2 || true
  exit 1
fi

APP_PATH="$(find /tmp/ScanerIP-dist -name '*.app' -type d | head -1 || true)"
if [[ -n "${APP_PATH}" ]]; then
  echo "==> codesign verify ${APP_PATH}"
  codesign --verify --deep --strict "${APP_PATH}" || true
  spctl --assess --verbose=4 --type execute "${APP_PATH}" || true
fi

ZIP_PATH="${DIST_DIR}/${ZIP_NAME}"
DMG_PATH="${DIST_DIR}/${DMG_NAME}"
mkdir -p "${DIST_DIR}"

if [[ -n "${BUILT_ZIP}" ]]; then
  cp -f "${BUILT_ZIP}" "${ZIP_PATH}"
fi
if [[ -n "${BUILT_DMG}" ]]; then
  cp -f "${BUILT_DMG}" "${DMG_PATH}"
fi

if [[ "${NOTARIZED}" -eq 1 ]]; then
  echo "==> Notarizace (afterSign už mohla proběhnout přes notarize.cjs)"
  TARGET_FOR_NOTARY="${DMG_PATH}"
  [[ -f "${TARGET_FOR_NOTARY}" ]] || TARGET_FOR_NOTARY="${ZIP_PATH}"
  if [[ -f "${TARGET_FOR_NOTARY}" ]]; then
    if xcrun notarytool history --keychain-profile "scanerip" >/dev/null 2>&1; then
      xcrun notarytool submit "${TARGET_FOR_NOTARY}" --keychain-profile "scanerip" --wait
      if [[ "${TARGET_FOR_NOTARY}" == *.dmg ]]; then
        xcrun stapler staple "${TARGET_FOR_NOTARY}" || true
      fi
    elif xcrun notarytool history --keychain-profile "notarytool-profile" >/dev/null 2>&1; then
      xcrun notarytool submit "${TARGET_FOR_NOTARY}" --keychain-profile "notarytool-profile" --wait
      if [[ "${TARGET_FOR_NOTARY}" == *.dmg ]]; then
        xcrun stapler staple "${TARGET_FOR_NOTARY}" || true
      fi
    elif [[ -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER_ID:-${APPLE_API_ISSUER:-}}" ]]; then
      ISSUER="${APPLE_API_ISSUER_ID:-${APPLE_API_ISSUER}}"
      xcrun notarytool submit "${TARGET_FOR_NOTARY}" \
        --key "${APPLE_API_KEY}" \
        --key-id "${APPLE_API_KEY_ID}" \
        --issuer "${ISSUER}" \
        --wait
      if [[ "${TARGET_FOR_NOTARY}" == *.dmg ]]; then
        xcrun stapler staple "${TARGET_FOR_NOTARY}" || true
      fi
    else
      echo "Varování: chybí notarytool credentials. Pokud afterSign už notarizoval, OK." >&2
      echo "Jinak nastav keychain profil „scanerip“ / APPLE_API_KEY* nebo SKIP_NOTARIZE=1." >&2
    fi
  fi
fi

echo "==> SHA256SUMS (merge s existujícím na release, pokud je)"
(
  cd "${DIST_DIR}"
  : > SHA256SUMS.new
  if [[ -f "${ZIP_NAME}" ]]; then
    shasum -a 256 "${ZIP_NAME}" >> SHA256SUMS.new
  fi
  if [[ -f "${DMG_NAME}" ]]; then
    shasum -a 256 "${DMG_NAME}" >> SHA256SUMS.new
  fi
  if [[ ! -s SHA256SUMS.new ]]; then
    echo "SHA256SUMS je prázdný — chybí zip/dmg." >&2
    exit 1
  fi

  if command -v gh >/dev/null && gh release view "${TAG}" --repo shaman12345677/Scanner >/dev/null 2>&1; then
    if ! ASSETS_JSON="$(gh release view "${TAG}" --repo shaman12345677/Scanner --json assets 2>/dev/null)"; then
      echo "Nelze vypsat assety release ${TAG} — abort (nechci omylem smazat SHA256SUMS)." >&2
      exit 1
    fi
    if echo "${ASSETS_JSON}" | grep -q '"name": "SHA256SUMS"'; then
      if ! curl -fsSL "https://github.com/shaman12345677/Scanner/releases/download/${TAG}/SHA256SUMS" -o SHA256SUMS.remote; then
        echo "Remote má SHA256SUMS, ale stažení selhalo — abort." >&2
        exit 1
      fi
      awk '
        NF>=2 {
          h=$1; n=$2; sub(/^[?*]/,"",n); n=n; gsub(/.*\//,"",n);
          key=tolower(n); line[key]=h "  " n; order[key]=n
        }
        END { for (k in order) print line[k] }
      ' SHA256SUMS.remote SHA256SUMS.new > SHA256SUMS
      rm -f SHA256SUMS.remote SHA256SUMS.new
    else
      mv SHA256SUMS.new SHA256SUMS
    fi
  else
    mv SHA256SUMS.new SHA256SUMS
  fi
  cat SHA256SUMS
)

# latest-mac.yml — zpětná kompatibilita electron-updater klientů 1.0.0
echo "==> latest-mac.yml (electron-updater compat)"
(
  cd "${DIST_DIR}"
  RELEASE_DATE="$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")"
  YML_TMP="$(mktemp)"
  {
    echo "version: ${VERSION}"
    echo "files:"
    for f in "${ZIP_NAME}" "${DMG_NAME}"; do
      if [[ -f "${f}" ]]; then
        SIZE="$(wc -c < "${f}" | tr -d ' ')"
        SHA512_B64="$(openssl dgst -sha512 -binary "${f}" | openssl base64 -A)"
        echo "  - url: ${f}"
        echo "    sha512: ${SHA512_B64}"
        echo "    size: ${SIZE}"
      fi
    done
    if [[ -f "${ZIP_NAME}" ]]; then
      PRIMARY="${ZIP_NAME}"
    else
      PRIMARY="${DMG_NAME}"
    fi
    SHA512_B64="$(openssl dgst -sha512 -binary "${PRIMARY}" | openssl base64 -A)"
    echo "path: ${PRIMARY}"
    echo "sha512: ${SHA512_B64}"
    echo "releaseDate: '${RELEASE_DATE}'"
  } > "${YML_TMP}"
  mv "${YML_TMP}" latest-mac.yml
  cat latest-mac.yml
)

echo "==> GitHub release ${TAG}"
if ! command -v gh >/dev/null; then
  echo "gh CLI chybí — nainstaluj GitHub CLI a přihlas se: gh auth login" >&2
  exit 1
fi

if [[ -n "${GITHUB_TOKEN:-}" ]]; then
  echo "Varování: GITHUB_TOKEN je v env — pro upload použij: gh auth login && unset GITHUB_TOKEN" >&2
  unset GITHUB_TOKEN
fi
unset GH_TOKEN || true

# Tag už musí existovat na finálním commitu.
# DŮLEŽITÉ: tag po Mac buildu NIKDY nepřesouvej — jen `gh release upload --clobber`.
if ! git rev-parse "${TAG}" >/dev/null 2>&1; then
  echo "Tag ${TAG} lokálně chybí. Po finálním commitu vytvoř annotated tag a pushni ho PŘED buildem:" >&2
  echo "  git tag -a ${TAG} -m 'Scaner IP ${VERSION}' && git push origin ${TAG}" >&2
  exit 1
fi

if ! gh release view "${TAG}" --repo shaman12345677/Scanner >/dev/null 2>&1; then
  gh release create "${TAG}" \
    --repo shaman12345677/Scanner \
    --title "Scaner IP ${VERSION}" \
    --notes "Scaner IP ${VERSION}: nové app ikony + macOS arm64 notarizovaný DMG/ZIP + SHA256SUMS (+ latest-mac.yml). Preferuj -notarized DMG."
fi

UPLOAD_FILES=("${DIST_DIR}/SHA256SUMS" "${DIST_DIR}/latest-mac.yml")
[[ -f "${ZIP_PATH}" ]] && UPLOAD_FILES+=("${ZIP_PATH}")
[[ -f "${DMG_PATH}" ]] && UPLOAD_FILES+=("${DMG_PATH}")

gh release upload "${TAG}" "${UPLOAD_FILES[@]}" \
  --repo shaman12345677/Scanner \
  --clobber

echo "Hotovo. Release: https://github.com/shaman12345677/Scanner/releases/tag/${TAG}"
echo "Ověř v appce: Nastavení → Zkontrolovat aktualizace (běžící app musí být < ${VERSION})."
