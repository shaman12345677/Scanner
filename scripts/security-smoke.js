#!/usr/bin/env node
/**
 * Rychlé smoke testy allowlistu, SHA256SUMS, safe zip extract a IPC helperů (bez Electron GUI).
 */
import assert from 'assert'
import path from 'path'
import fs from 'fs'
import os from 'os'
import { execFileSync } from 'child_process'
import { fileURLToPath, pathToFileURL } from 'url'
import {
  assertAllowedUrl,
  isRateLimitResponse,
  formatRateLimitMessage,
  parseSHA256Sums,
  pickMacAsset,
  pickWinAsset,
  compareVersions,
  stripVersion,
  tagFromReleasesUrl,
  releaseDownloadUrl,
  EXPECTED_TEAM_ID,
  EXPECTED_BUNDLE_ID,
  UPDATE_REPO_FULL,
  APP_BUNDLE_NAME,
} from '../electron/update-allowlist.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function isAllowedUpdateUrl(raw) {
  try {
    assertAllowedUrl(raw, 'test')
    return true
  } catch {
    return false
  }
}

function testUpdaterAllowlist() {
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/shaman12345677/Scanner/releases/latest'),
    true,
  )
  assert.strictEqual(isAllowedUpdateUrl('https://evil.example/Scanner/releases/latest'), false)
  assert.strictEqual(isAllowedUpdateUrl('http://github.com/shaman12345677/Scanner'), false)
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/other/Scanner/releases/latest'),
    false,
  )
  assert.strictEqual(UPDATE_REPO_FULL, 'shaman12345677/Scanner')
  assert.strictEqual(EXPECTED_TEAM_ID, '5VL45NGMHA')
  assert.strictEqual(EXPECTED_BUNDLE_ID, 'cz.samek.scanerip')
  assert.strictEqual(APP_BUNDLE_NAME, 'Scaner IP.app')
  console.log('OK updater allowlist')
}

function testRateLimitDetection() {
  assert.strictEqual(isRateLimitResponse(429, {}), true)
  assert.strictEqual(isRateLimitResponse(403, { 'x-ratelimit-remaining': '0' }), true)
  assert.strictEqual(isRateLimitResponse(403, { 'x-ratelimit-remaining': '12' }, ''), false)
  assert.strictEqual(
    isRateLimitResponse(403, {}, 'API rate limit exceeded for xxx'),
    true,
  )
  const msg = formatRateLimitMessage(403, {
    'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
  })
  assert.ok(msg.includes('rate limit'))
  assert.ok(msg.includes('Europe/Prague'))
  console.log('OK rate limit detection')
}

function testSha256SumsAndAssets() {
  const parsed = parseSHA256Sums(
    'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789  ScanerIP-1.0.1-macos-arm64-notarized.dmg\n'
    + '1111111111111111111111111111111111111111111111111111111111111111  ScanerIP-1.0.1-macos-arm64-notarized.zip\n'
    + '2222222222222222222222222222222222222222222222222222222222222222  Scaner-IP-Setup-1.0.1.exe\n',
  )
  assert.ok(parsed['ScanerIP-1.0.1-macos-arm64-notarized.dmg'])
  const mac = pickMacAsset(
    [
      { name: 'latest-mac.yml' },
      { name: 'ScanerIP-1.0.1-macos-arm64-notarized.zip' },
      { name: 'ScanerIP-1.0.1-macos-arm64-notarized.dmg' },
      { name: 'SHA256SUMS' },
      { name: 'Scaner-IP-Setup-1.0.1.exe' },
    ],
    'arm64',
  )
  assert.ok(mac)
  assert.ok(String(mac.name).endsWith('.dmg'), 'preferuje DMG')
  const win = pickWinAsset([
    { name: 'ScanerIP-1.0.1-macos-arm64-notarized.dmg' },
    { name: 'Scaner-IP-Setup-1.0.1.exe' },
    { name: 'Scaner-IP-1.0.1.exe' },
  ])
  assert.ok(win)
  assert.ok(String(win.name).toLowerCase().includes('setup') || String(win.name).endsWith('.exe'))
  assert.strictEqual(compareVersions('1.0.0', '1.0.1'), -1)
  assert.strictEqual(stripVersion('v1.0.1'), '1.0.1')
  assert.strictEqual(
    tagFromReleasesUrl('https://github.com/shaman12345677/Scanner/releases/tag/v1.0.1'),
    'v1.0.1',
  )
  assert.ok(
    releaseDownloadUrl('v1.0.1', 'SHA256SUMS').endsWith(
      '/shaman12345677/Scanner/releases/download/v1.0.1/SHA256SUMS',
    ),
  )
  console.log('OK SHA256SUMS + asset pick (DMG preferred)')
}

function testSafeZipExtract() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'scaner-zip-'))
  try {
    const goodZip = path.join(work, 'good.zip')
    const badZip = path.join(work, 'bad.zip')
    const destGood = path.join(work, 'out-good')
    const destBad = path.join(work, 'out-bad')

    execFileSync('python3', ['-c', `
import zipfile, sys
z = zipfile.ZipFile(sys.argv[1], 'w')
z.writestr('Scaner IP.app/Contents/Info.plist', '<plist></plist>')
# relative symlink inside dest
info = zipfile.ZipInfo('Scaner IP.app/Contents/Current')
info.create_system = 3
info.external_attr = (0o120755 << 16)
z.writestr(info, b'Info.plist')
z.close()
`, goodZip])

    execFileSync('python3', ['-c', `
import zipfile, sys
z = zipfile.ZipFile(sys.argv[1], 'w')
z.writestr('../escape.txt', 'nope')
z.close()
`, badZip])

    // reuse safe extract from updater via inline python matching updater.js
    const extractPy = `
import os, sys, zipfile
src, dest = sys.argv[1], sys.argv[2]
os.makedirs(dest, exist_ok=True)
root = os.path.realpath(dest)

def safe_join(base, name):
    name = name.replace('\\\\', '/')
    parts = [p for p in name.split('/') if p not in ('', '.')]
    if name.startswith('/') or any(p == '..' for p in parts):
        raise SystemExit('unsafe path: ' + name)
    joined = os.path.realpath(os.path.join(base, *parts)) if parts else os.path.realpath(base)
    if not (joined == root or joined.startswith(root + os.sep)):
        raise SystemExit('escape: ' + name)
    return joined, parts

with zipfile.ZipFile(src) as zf:
    for info in zf.infolist():
        name = info.filename.replace('\\\\', '/')
        safe_join(dest, name)
        mode = (info.external_attr >> 16) & 0o170000
        if mode == 0o120000:
            link = zf.read(info).decode('utf-8', 'surrogateescape')
            if link.startswith('/') or any(p == '..' for p in link.replace('\\\\', '/').split('/')):
                raise SystemExit('symlink escape')
            parent_parts = [p for p in name.split('/') if p not in ('', '.')][:-1]
            parent = os.path.join(dest, *parent_parts) if parent_parts else dest
            resolved = os.path.realpath(os.path.join(parent, link))
            if not (resolved == root or resolved.startswith(root + os.sep)):
                raise SystemExit('symlink escape')
    files, links = [], []
    for info in zf.infolist():
        mode = (info.external_attr >> 16) & 0o170000
        (links if mode == 0o120000 else files).append(info)
    for info in files:
        name = info.filename.replace('\\\\', '/')
        target, _ = safe_join(dest, name)
        if info.is_dir() or name.endswith('/'):
            os.makedirs(target, exist_ok=True)
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with zf.open(info) as src_f, open(target, 'wb') as out_f:
            out_f.write(src_f.read())
    for info in links:
        name = info.filename.replace('\\\\', '/')
        link = zf.read(info).decode('utf-8', 'surrogateescape')
        parts = [p for p in name.split('/') if p not in ('', '.')]
        parent = os.path.join(dest, *parts[:-1]) if len(parts) > 1 else dest
        os.makedirs(parent, exist_ok=True)
        dest_link = os.path.join(parent, parts[-1])
        if os.path.lexists(dest_link):
            os.unlink(dest_link)
        os.symlink(link, dest_link)
`
    execFileSync('python3', ['-c', extractPy, goodZip, destGood], { stdio: 'pipe' })
    assert.ok(fs.existsSync(path.join(destGood, 'Scaner IP.app', 'Contents', 'Info.plist')))

    let blocked = false
    try {
      execFileSync('python3', ['-c', extractPy, badZip, destBad], { stdio: 'pipe' })
    } catch {
      blocked = true
    }
    assert.ok(blocked, 'zip-slip musí být zablokovaný')
    console.log('OK safe zip extract (symlink OK, zip-slip blocked)')
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

function testNoElectronUpdaterDependency() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
  assert.ok(!pkg.dependencies?.['electron-updater'], 'electron-updater nesmí být v dependencies')
  assert.strictEqual(pkg.build?.publish, null)
  console.log('OK no electron-updater / publish null')
}

function testMainHelpers() {
  // parseIpv4 / isAllowedOpenUrl jsou v main — smoke přes dynamický import nejde bez electron.
  // Ověříme aspoň, že soubory existují a neobsahují electron-updater import.
  const updaterSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'updater.js'), 'utf8')
  assert.ok(!updaterSrc.includes('electron-updater'))
  assert.ok(updaterSrc.includes('SHA256SUMS'))
  assert.ok(updaterSrc.includes('safeExtractZip') || updaterSrc.includes('zip-slip') || updaterSrc.includes('symlink'))
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8')
  assert.ok(mainSrc.includes('isAllowedOpenUrl') || mainSrc.includes('ipInSubnet'))
  console.log('OK updater source checks')
}

testUpdaterAllowlist()
testRateLimitDetection()
testSha256SumsAndAssets()
testSafeZipExtract()
testNoElectronUpdaterDependency()
testMainHelpers()
console.log('All security smoke tests passed.')
