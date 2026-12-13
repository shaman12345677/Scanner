import { app, dialog, shell } from 'electron'
import https from 'https'
import http from 'http'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { execFileSync } from 'child_process'
import {
  RELEASES_API,
  RELEASES_URL,
  RELEASES_LATEST_HTML,
  EXPECTED_TEAM_ID,
  EXPECTED_BUNDLE_ID,
  releaseDownloadUrl,
  isRateLimitResponse,
  formatRateLimitMessage,
  resolveRedirectLocation,
  tagFromReleasesUrl,
  assertAllowedUrl,
  assertSafeAssetName,
  parseSHA256Sums,
  stripVersion,
  compareVersions,
  currentArch,
  pickMacAsset,
  pickWinAsset,
  APP_BUNDLE_NAME,
} from './update-allowlist.js'

const USER_AGENT = 'ScanerIP-UpdateCheck/1.0.1'
const CACHE_TTL_MS = 30 * 60 * 1000

let configured = false
let busy = false
let memoryCache = null

function publicHeaders(accept) {
  return {
    'User-Agent': USER_AGENT,
    Accept: accept,
  }
}

function cachePath() {
  try {
    return path.join(app.getPath('userData'), 'update-cache.json')
  } catch {
    return null
  }
}

function loadDiskCache() {
  const p = cachePath()
  if (!p || !fs.existsSync(p)) return null
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'))
    if (!raw || !raw.at) return null
    if (Date.now() - Number(raw.at) > CACHE_TTL_MS) return null
    return raw
  } catch {
    return null
  }
}

function saveDiskCache(payload) {
  const p = cachePath()
  if (!p) return
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, JSON.stringify({ ...payload, at: Date.now() }, null, 2), 'utf8')
  } catch {
    /* ignore */
  }
}

function requestOnce(rawUrl, { accept, method = 'GET' } = {}) {
  const url = assertAllowedUrl(rawUrl, 'request')
  const lib = url.protocol === 'https:' ? https : http
  const headers = publicHeaders(accept || 'application/vnd.github+json')
  delete headers.Authorization
  delete headers.authorization

  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            url: rawUrl,
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function rateLimitError(statusCode, headers) {
  const err = new Error(formatRateLimitMessage(statusCode, headers))
  err.code = 'RATE_LIMIT'
  err.statusCode = statusCode
  err.headers = headers
  return err
}

/**
 * Veřejný GitHub fetch bez ambient tokenu.
 * Redirecty (301/302/…) se následují — nikdy je nehlásíme jako chybu.
 * 403/429 + remaining 0 → RATE_LIMIT (ne „auth“).
 * Jiný 401/403 → jedna anonymní retry, pak chyba.
 */
async function githubData(rawUrl, accept) {
  let current = rawUrl
  for (let hop = 0; hop < 8; hop += 1) {
    assertAllowedUrl(current, 'request')
    let res = await requestOnce(current, { accept })
    const next = resolveRedirectLocation(res.statusCode, res.headers, current)
    if (next) {
      assertAllowedUrl(next, 'redirect')
      current = next
      continue
    }

    const bodyText = res.body.toString('utf8')
    if (isRateLimitResponse(res.statusCode, res.headers, bodyText)) {
      throw rateLimitError(res.statusCode, res.headers)
    }
    if (res.statusCode === 401 || res.statusCode === 403) {
      res = await requestOnce(current, { accept })
      const retryNext = resolveRedirectLocation(res.statusCode, res.headers, current)
      if (retryNext) {
        assertAllowedUrl(retryNext, 'redirect')
        current = retryNext
        continue
      }
      const retryText = res.body.toString('utf8')
      if (isRateLimitResponse(res.statusCode, res.headers, retryText)) {
        throw rateLimitError(res.statusCode, res.headers)
      }
      if (res.statusCode === 401 || res.statusCode === 403) {
        throw new Error(
          `GitHub odpověděl HTTP ${res.statusCode}. Repozitář je veřejný — updater nepoužívá token.`,
        )
      }
    }
    if (res.statusCode !== 200) {
      throw new Error(`GitHub odpověděl ${res.statusCode} při načítání release.`)
    }
    return res.body
  }
  throw new Error('Příliš mnoho redirectů při načítání release.')
}

function downloadToFile(rawUrl, destPath) {
  return new Promise((resolve, reject) => {
    const start = (urlString, redirectsLeft) => {
      let url
      try {
        url = assertAllowedUrl(urlString, 'download')
      } catch (err) {
        reject(err)
        return
      }
      const lib = url.protocol === 'https:' ? https : http
      const headers = publicHeaders('application/octet-stream')
      delete headers.Authorization
      delete headers.authorization
      const req = lib.get(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || undefined,
          path: `${url.pathname}${url.search}`,
          headers,
        },
        (res) => {
          const code = res.statusCode || 0
          if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
            res.resume()
            if (redirectsLeft <= 0) {
              reject(new Error('Příliš mnoho redirectů při stahování.'))
              return
            }
            const next = new URL(res.headers.location, urlString).href
            start(next, redirectsLeft - 1)
            return
          }
          if (isRateLimitResponse(code, res.headers)) {
            res.resume()
            reject(rateLimitError(code, res.headers))
            return
          }
          if (code === 401 || code === 403) {
            res.resume()
            if (redirectsLeft >= 5) {
              start(rawUrl, 4)
              return
            }
            reject(new Error(`Stažení selhalo (HTTP ${code}).`))
            return
          }
          if (code < 200 || code >= 300) {
            res.resume()
            reject(new Error(`Stažení selhalo (HTTP ${code}).`))
            return
          }
          const out = fs.createWriteStream(destPath)
          res.pipe(out)
          out.on('finish', () => resolve(destPath))
          out.on('error', reject)
        },
      )
      req.on('error', reject)
    }
    start(rawUrl, 8)
  })
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

async function fetchSHA256SumsText(url) {
  assertAllowedUrl(url, 'SHA256SUMS')
  const tmp = path.join(
    app.getPath('temp'),
    `scaner-sha256sums-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`,
  )
  try {
    await downloadToFile(url, tmp)
    const text = fs.readFileSync(tmp, 'utf8')
    const parsed = parseSHA256Sums(text)
    if (!Object.keys(parsed).length) {
      throw new Error('SHA256SUMS je prázdný nebo ve špatném formátu.')
    }
    return { text, parsed }
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
}

async function resolveLatestTagViaHtml() {
  let current = RELEASES_LATEST_HTML
  for (let i = 0; i < 8; i += 1) {
    assertAllowedUrl(current, 'releases/latest')

    let res = await requestOnce(current, { method: 'HEAD', accept: 'text/html' })
    let next = resolveRedirectLocation(res.statusCode, res.headers, current)

    if (
      !next
      && (res.statusCode === 405
        || res.statusCode === 403
        || res.statusCode === 302
        || res.statusCode === 301)
    ) {
      res = await requestOnce(current, { method: 'GET', accept: 'text/html' })
      next = resolveRedirectLocation(res.statusCode, res.headers, current)
    }

    if (next) {
      assertAllowedUrl(next, 'redirect')
      try {
        return tagFromReleasesUrl(next)
      } catch {
        current = next
        continue
      }
    }

    if (res.statusCode === 200) {
      return tagFromReleasesUrl(current)
    }
    throw new Error(`Nelze načíst releases/latest (HTTP ${res.statusCode}).`)
  }
  throw new Error('Příliš mnoho redirectů při zjišťování latest tagu.')
}

function pickAssetForPlatform(assets) {
  if (process.platform === 'darwin') return pickMacAsset(assets, currentArch())
  if (process.platform === 'win32') return pickWinAsset(assets)
  return null
}

function offerFromHashes(tag, hashes) {
  const tagVersion = stripVersion(tag)
  const current = app.getVersion()
  if (compareVersions(current, tagVersion) >= 0) return null

  const assets = Object.keys(hashes)
    .filter((name) => name.toUpperCase() !== 'SHA256SUMS')
    .filter((name, i, arr) => arr.indexOf(name) === i)
    .map((name) => ({
      name,
      browser_download_url: releaseDownloadUrl(tag, name),
    }))
  const asset = pickAssetForPlatform(assets)
  if (!asset) {
    throw new Error(
      process.platform === 'darwin'
        ? `Je dostupná verze ${tagVersion}, ale release nemá vhodný macOS asset (notarizovaný .dmg/.zip, ideálně arm64).`
        : `Je dostupná verze ${tagVersion}, ale release nemá vhodný Windows asset (.exe).`,
    )
  }
  assertSafeAssetName(asset.name, { allowExe: process.platform === 'win32' })
  const expected = hashes[asset.name] || hashes[String(asset.name).toLowerCase()]
  if (!expected) {
    throw new Error(`Je dostupná verze ${tagVersion}, ale chybí SHA256SUMS pro ${asset.name}.`)
  }
  assertAllowedUrl(asset.browser_download_url, 'asset')
  return {
    version: tagVersion,
    name: asset.name,
    url: asset.browser_download_url,
    sha256: expected,
    tag: String(tag).startsWith('v') ? String(tag) : `v${tag}`,
  }
}

async function lookupOfferViaApi() {
  const body = await githubData(RELEASES_API, 'application/vnd.github+json')
  const release = JSON.parse(body.toString('utf8'))
  const tag = release.tag_name
  const tagVersion = stripVersion(tag)
  const current = app.getVersion()
  if (compareVersions(current, tagVersion) >= 0) return null

  const sumsAsset = (release.assets || []).find(
    (a) => String(a.name || '').toUpperCase() === 'SHA256SUMS',
  )
  if (!sumsAsset?.browser_download_url) {
    throw new Error('Release postrádá soubor SHA256SUMS. Bez něj update odmítám.')
  }
  const sumsUrl = releaseDownloadUrl(tag, 'SHA256SUMS')
  let hashes
  try {
    hashes = (await fetchSHA256SumsText(sumsUrl)).parsed
  } catch {
    hashes = (await fetchSHA256SumsText(sumsAsset.browser_download_url)).parsed
  }

  const asset = pickAssetForPlatform(release.assets || [])
  if (!asset) {
    throw new Error(
      process.platform === 'darwin'
        ? `Je dostupná verze ${tagVersion}, ale release nemá vhodný macOS asset (notarizovaný .dmg/.zip).`
        : `Je dostupná verze ${tagVersion}, ale release nemá vhodný Windows asset (.exe).`,
    )
  }
  assertSafeAssetName(asset.name, { allowExe: process.platform === 'win32' })
  const expected = hashes[asset.name] || hashes[String(asset.name).toLowerCase()]
  if (!expected) {
    throw new Error(`Je dostupná verze ${tagVersion}, ale chybí SHA256SUMS pro ${asset.name}.`)
  }
  const url = releaseDownloadUrl(tag, asset.name)
  assertAllowedUrl(url, 'asset')
  return {
    version: tagVersion,
    name: asset.name,
    url,
    sha256: expected,
    tag: String(tag).startsWith('v') ? String(tag) : `v${tag}`,
  }
}

async function lookupOfferViaHtmlFallback() {
  const tag = await resolveLatestTagViaHtml()
  const sumsUrl = releaseDownloadUrl(tag, 'SHA256SUMS')
  const { parsed } = await fetchSHA256SumsText(sumsUrl)
  return offerFromHashes(tag, parsed)
}

export async function lookupOffer({ bypassCache = false } = {}) {
  if (!bypassCache) {
    if (memoryCache && Date.now() - memoryCache.at < CACHE_TTL_MS) {
      return memoryCache.offer
    }
    const disk = loadDiskCache()
    if (disk && Object.prototype.hasOwnProperty.call(disk, 'offer')) {
      memoryCache = { at: disk.at, offer: disk.offer }
      return disk.offer
    }
  }

  let htmlError = null
  try {
    const offer = await lookupOfferViaHtmlFallback()
    memoryCache = { at: Date.now(), offer }
    saveDiskCache({ offer })
    return offer
  } catch (err) {
    htmlError = err
    console.warn('[updater] HTML/download selhalo, zkouším API:', err.message || err)
  }

  try {
    const offer = await lookupOfferViaApi()
    memoryCache = { at: Date.now(), offer }
    saveDiskCache({ offer })
    return offer
  } catch (apiErr) {
    throw new Error(
      `Kontrola aktualizace selhala.\nBez API: ${htmlError?.message || htmlError}\nAPI: ${apiErr.message || apiErr}`,
    )
  }
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true })
}

function findApp(dir, expectedName = APP_BUNDLE_NAME) {
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    let entries = []
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) {
        if (ent.name === expectedName) return full
        stack.push(full)
      }
    }
  }
  return null
}

function assertPathInside(target, workspace) {
  const resolvedTarget = fs.realpathSync(target)
  const resolvedWorkspace = fs.realpathSync(workspace)
  if (
    resolvedTarget !== resolvedWorkspace
    && !resolvedTarget.startsWith(resolvedWorkspace + path.sep)
  ) {
    throw new Error('Cesta aktualizace opouští pracovní adresář.')
  }
}

/** Safe unzip: zip-slip blokovaný; symlinky s targetem uvnitř dest povoleny. */
function safeExtractZip(zipPath, destDir) {
  execFileSync(
    'python3',
    [
      '-c',
      `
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
            if link.startswith('/') or link.startswith('\\\\') or any(
                p == '..' for p in link.replace('\\\\', '/').split('/')
            ):
                raise SystemExit('symlink escape: ' + name + ' -> ' + link)
            parent_parts = [p for p in name.split('/') if p not in ('', '.')][:-1]
            parent = os.path.join(dest, *parent_parts) if parent_parts else dest
            resolved = os.path.realpath(os.path.join(parent, link))
            if not (resolved == root or resolved.startswith(root + os.sep)):
                raise SystemExit('symlink escape: ' + name + ' -> ' + link)

    files = []
    links = []
    for info in zf.infolist():
        mode = (info.external_attr >> 16) & 0o170000
        if mode == 0o120000:
            links.append(info)
        else:
            files.append(info)

    for info in files:
        name = info.filename.replace('\\\\', '/')
        target, parts = safe_join(dest, name)
        if info.is_dir() or name.endswith('/'):
            os.makedirs(target, exist_ok=True)
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with zf.open(info, 'r') as src_f, open(target, 'wb') as out_f:
            out_f.write(src_f.read())
        mode = (info.external_attr >> 16) & 0o777
        if mode:
            try:
                os.chmod(target, mode)
            except OSError:
                pass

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
`,
      zipPath,
      destDir,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
}

function verifyCodeSignature(appPath) {
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'pipe' })
  let details = ''
  try {
    details = execFileSync('codesign', ['-dv', '--verbose=2', appPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    details = `${err.stderr || ''}${err.stdout || ''}`
  }
  if (!details.includes(`TeamIdentifier=${EXPECTED_TEAM_ID}`)) {
    throw new Error('Aktualizace nemá očekávaný Team ID.')
  }
  const infoPlist = path.join(appPath, 'Contents', 'Info.plist')
  if (fs.existsSync(infoPlist)) {
    const plist = fs.readFileSync(infoPlist, 'utf8')
    if (!plist.includes(`<string>${EXPECTED_BUNDLE_ID}</string>`)) {
      throw new Error('Aktualizace má neočekávané bundle ID.')
    }
  }
  try {
    execFileSync('spctl', ['--assess', '--type', 'execute', '--verbose', appPath], {
      stdio: 'pipe',
    })
  } catch {
    throw new Error(
      'Gatekeeper odmítl aktualizaci (chybí notarizace nebo důvěryhodný podpis).',
    )
  }
}

function unpackedApp(packagePath, workDir) {
  const lower = packagePath.toLowerCase()
  if (lower.endsWith('.zip')) {
    const dest = path.join(workDir, 'unzipped')
    fs.mkdirSync(dest, { recursive: true })
    safeExtractZip(packagePath, dest)
    const appPath = findApp(dest)
    if (!appPath) throw new Error(`V zipu není ${APP_BUNDLE_NAME}.`)
    assertPathInside(appPath, dest)
    return appPath
  }
  if (lower.endsWith('.dmg')) {
    const mount = path.join(workDir, 'mnt')
    fs.mkdirSync(mount, { recursive: true })
    execFileSync(
      'hdiutil',
      ['attach', packagePath, '-nobrowse', '-readonly', '-mountpoint', mount],
      { stdio: 'pipe' },
    )
    try {
      const appPath = findApp(mount)
      if (!appPath) throw new Error(`V balíčku není ${APP_BUNDLE_NAME}.`)
      assertPathInside(appPath, mount)
      const copy = path.join(workDir, APP_BUNDLE_NAME)
      execFileSync('ditto', [appPath, copy], { stdio: 'pipe' })
      return copy
    } finally {
      try {
        execFileSync('hdiutil', ['detach', mount, '-force'], { stdio: 'pipe' })
      } catch {
        /* ignore */
      }
    }
  }
  throw new Error('Nepodporovaný typ balíčku.')
}

async function installMacOffer(offer) {
  assertAllowedUrl(offer.url, 'asset')
  assertSafeAssetName(offer.name)

  const work = path.join(
    app.getPath('temp'),
    `scaner-update-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  fs.mkdirSync(work, { recursive: true })
  try {
    const packagePath = path.join(work, offer.name)
    await downloadToFile(offer.url, packagePath)
    const actual = sha256File(packagePath)
    if (actual.toLowerCase() !== offer.sha256.toLowerCase()) {
      throw new Error(`SHA-256 nesedí.\nOčekáváno: ${offer.sha256}\nSpočteno: ${actual}`)
    }
    const source = unpackedApp(packagePath, work)
    verifyCodeSignature(source)

    const downloads = app.getPath('downloads')
    const dest = path.join(downloads, `Scaner IP-${offer.version}.app`)
    rmrf(dest)
    execFileSync('ditto', [source, dest], { stdio: 'pipe' })
    verifyCodeSignature(dest)
    return dest
  } finally {
    rmrf(work)
  }
}

/** Windows: stáhni installer, ověř SHA-256, ulož do Downloads (bez Authenticode zatím). */
async function downloadWinOffer(offer) {
  assertAllowedUrl(offer.url, 'asset')
  assertSafeAssetName(offer.name, { allowExe: true })
  const downloads = app.getPath('downloads')
  const dest = path.join(downloads, offer.name)
  await downloadToFile(offer.url, dest)
  const actual = sha256File(dest)
  if (actual.toLowerCase() !== offer.sha256.toLowerCase()) {
    try { fs.unlinkSync(dest) } catch { /* ignore */ }
    throw new Error(`SHA-256 nesedí.\nOčekáváno: ${offer.sha256}\nSpočteno: ${actual}`)
  }
  return dest
}

async function runCheck({ interactive }) {
  if (busy) {
    return { ok: false, message: 'Kontrola aktualizací už běží.' }
  }
  busy = true
  try {
    if (!app.isPackaged) {
      const message = 'Kontrola aktualizací funguje jen v nainstalované (buildnuté) aplikaci.'
      if (interactive) {
        dialog.showMessageBox({
          type: 'info',
          title: 'Aktualizace',
          message,
          buttons: ['OK'],
        })
      }
      return { ok: false, message }
    }

    let offer
    try {
      offer = await lookupOffer({ bypassCache: interactive })
    } catch (err) {
      const message = err.message || String(err)
      if (interactive) dialog.showErrorBox('Chyba aktualizace', message)
      return { ok: false, message }
    }

    if (!offer) {
      if (interactive) {
        dialog.showMessageBox({
          type: 'info',
          title: 'Aktualizace',
          message: 'Máš nejnovější verzi.',
          detail: `Aktuální verze: ${app.getVersion()}`,
          buttons: ['OK'],
        })
      }
      return { ok: true, upToDate: true, version: app.getVersion() }
    }

    if (process.platform === 'darwin') {
      const result = await dialog.showMessageBox({
        type: 'info',
        title: 'Dostupná aktualizace',
        message: `Je dostupná verze ${offer.version} (${offer.name}).`,
        detail:
          'Stáhnu balíček (preferuji DMG), ověřím SHA-256 + podpis/Gatekeeper a uložím .app do Downloads.',
        buttons: ['Stáhnout', 'Později'],
        defaultId: 0,
        cancelId: 1,
      })
      if (result.response !== 0) {
        return { ok: true, version: offer.version, deferred: true }
      }
      try {
        const delivered = await installMacOffer(offer)
        shell.showItemInFolder(delivered)
        dialog.showMessageBox({
          type: 'info',
          title: 'Aktualizace připravena',
          message: `Verze ${offer.version} ověřena (SHA-256 + codesign/Gatekeeper).`,
          detail: `Přetáhněte ${path.basename(delivered)} do Applications.`,
          buttons: ['OK'],
        })
        return { ok: true, version: offer.version, installedPath: delivered }
      } catch (err) {
        const message = err.message || String(err)
        dialog.showErrorBox('Chyba aktualizace', message)
        return { ok: false, message }
      }
    }

    // Windows / ostatní: SHA ověřený download do Downloads, nebo jen odkaz
    const result = await dialog.showMessageBox({
      type: 'info',
      title: 'Dostupná aktualizace',
      message: `Je dostupná nová verze ${offer.version}.`,
      detail:
        'Automatická instalace na Windows zatím není (chybí Authenticode).\n\nMůžu stáhnout instalátor, ověřit SHA-256 a uložit do Downloads.',
      buttons: ['Stáhnout', 'Otevřít Releases', 'Později'],
      defaultId: 0,
      cancelId: 2,
    })
    if (result.response === 1) {
      await openReleasesPage()
      return { ok: true, version: offer.version }
    }
    if (result.response !== 0) {
      return { ok: true, version: offer.version, deferred: true }
    }
    try {
      const delivered = await downloadWinOffer(offer)
      shell.showItemInFolder(delivered)
      dialog.showMessageBox({
        type: 'info',
        title: 'Stažení hotovo',
        message: `Verze ${offer.version} ověřena (SHA-256).`,
        detail: `Soubor: ${delivered}\nSpusť instalátor ručně.`,
        buttons: ['OK'],
      })
      return { ok: true, version: offer.version, installedPath: delivered }
    } catch (err) {
      const message = err.message || String(err)
      dialog.showErrorBox('Chyba aktualizace', message)
      return { ok: false, message }
    }
  } finally {
    busy = false
  }
}

export function setupAutoUpdater() {
  if (configured) return
  configured = true
}

export function scheduleUpdateCheck(delayMs = 5000) {
  if (!app.isPackaged) return
  setTimeout(() => {
    runCheck({ interactive: false }).catch((err) => console.error('[updater]', err))
  }, delayMs)
}

export async function checkForUpdatesManual() {
  return runCheck({ interactive: true })
}

export function openReleasesPage() {
  const url = RELEASES_URL
  assertAllowedUrl(url, 'releases')
  return shell.openExternal(url)
}

export function getUpdateMeta() {
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    platform: process.platform,
    updateCheckEnabled: app.isPackaged,
    autoInstallEnabled: app.isPackaged && process.platform === 'darwin',
    autoUpdateEnabled: app.isPackaged && process.platform === 'darwin',
    releasesUrl: RELEASES_URL,
  }
}
