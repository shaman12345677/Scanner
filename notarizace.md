# Notarizace — Scaner IP

Agent skill (kanonické místo): lokální skill `notarizace` (mimo tento repozitář).  
Původní poznámky: lokální soubor mimo git.

## Rychlý build

```bash
npm run electron:build:mac
```

Výstup: `/tmp/ScanerIP-dist/`  
- `Scaner IP.app` (notarizovaná)  
- `Scaner IP-1.0.0-arm64.dmg`  
- `Scaner IP-1.0.0-arm64-mac.zip`

## Soubory v tomto projektu

| Soubor | Účel |
|--------|------|
| `.env.build` | API credentials (gitignored — **necommitovat**) |
| `build/AuthKey_*.p8` | App Store Connect API klíč (gitignored — **necommitovat**) |
| `build/entitlements.mac.plist` | Hardened Runtime entitlements |
| `notarize.cjs` | afterSign → notarytool |
| `scripts/after-pack-clean.cjs` | strip xattr před podpisem |

## package.json (důležité)

- `afterSign`: `notarize.cjs`
- `mac.notarize`: `false` (notarizace jen přes afterSign)
- `directories.output`: `/tmp/ScanerIP-dist` (ne Documents — `com.apple.provenance`)
- build skript: `electron-builder --mac -p never`
- `appId`: `cz.samek.scanerip`

## Credentials (jen lokálně / CI)

Nastav v **gitignored** `.env.build` nebo v CI secrets (hodnoty sem nepatří):

```
APPLE_API_KEY=<cesta-k-p8>
APPLE_API_KEY_ID=<key-id>
APPLE_API_ISSUER_ID=<issuer-uuid>
APPLE_TEAM_ID=<team-id>
```

## Ověření

```bash
xcrun stapler validate "/tmp/ScanerIP-dist/mac-arm64/Scaner IP.app"
spctl --assess --verbose=4 --type execute "/tmp/ScanerIP-dist/mac-arm64/Scaner IP.app"
```

Očekávaný výsledek: `accepted` / `source=Notarized Developer ID`.
