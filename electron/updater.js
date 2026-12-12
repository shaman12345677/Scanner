import { app, dialog, shell } from 'electron'
import electronUpdater from 'electron-updater'
import electronLog from 'electron-log'

const { autoUpdater } = electronUpdater

const RELEASES_OWNER = 'shaman12345677'
const RELEASES_REPO = 'Scanner'
const RELEASES_URL = `https://github.com/${RELEASES_OWNER}/${RELEASES_REPO}/releases`
const RELEASES_LATEST_URL = `${RELEASES_URL}/latest`

autoUpdater.autoDownload = false
autoUpdater.autoInstallOnAppQuit = true
autoUpdater.allowDowngrade = false
autoUpdater.allowPrerelease = false
autoUpdater.logger = electronLog
autoUpdater.logger.transports.file.level = 'info'
autoUpdater.logger.transports.console.level = 'info'

let configured = false
let manualCheck = false

function isPackaged() {
  return app.isPackaged
}

/** Kontrola nové verze (mac + win). */
function updateCheckSupported() {
  return isPackaged()
}

/** Automatické stažení a instalace (jen macOS s podpisem). */
function autoInstallSupported() {
  return isPackaged() && process.platform === 'darwin'
}

/** Povol jen odkazy na oficiální GitHub Releases tohoto repa. */
function isAllowedReleasesUrl(url) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    if (parsed.hostname !== 'github.com') return false
    const prefix = `/${RELEASES_OWNER}/${RELEASES_REPO}/releases`
    return parsed.pathname === prefix
      || parsed.pathname.startsWith(`${prefix}/`)
  } catch {
    return false
  }
}

function openDownloadPage(version) {
  const url = version
    ? `https://github.com/${RELEASES_OWNER}/${RELEASES_REPO}/releases/tag/v${encodeURIComponent(String(version))}`
    : RELEASES_LATEST_URL
  if (!isAllowedReleasesUrl(url)) {
    console.error('[updater] Odmítnut neočekávaný release URL:', url)
    return Promise.resolve()
  }
  return shell.openExternal(url)
}

function isPlausibleVersion(version) {
  return typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)
}

export function setupAutoUpdater() {
  if (configured) return
  configured = true

  if (!isPackaged()) {
    console.log('[updater] Přeskočeno — app není zabalená (dev).')
    return
  }

  // electron-updater na podepsaném macOS ověřuje kódový podpis artefaktu před instalací.
  // Windows: bez Developer ID / Authenticode zatím jen odkaz na Releases (bez auto-install).

  autoUpdater.on('update-available', (info) => {
    const version = info?.version || '?'
    if (version !== '?' && !isPlausibleVersion(version)) {
      console.error('[updater] Podezřelé číslo verze:', version)
      manualCheck = false
      return
    }

    if (autoInstallSupported()) {
      dialog
        .showMessageBox({
          type: 'info',
          title: 'Dostupná aktualizace',
          message: `Je dostupná nová verze ${version}.`,
          detail:
            'Chcete ji stáhnout a nainstalovat? Po stažení Electron ověří podpis a aplikace se restartuje.',
          buttons: ['Ano', 'Ne'],
          defaultId: 0,
          cancelId: 1,
        })
        .then((result) => {
          if (result.response === 0) autoUpdater.downloadUpdate()
        })
        .finally(() => {
          manualCheck = false
        })
      return
    }

    // Windows (a jiné): jen info + allowlistovaný odkaz na Releases
    dialog
      .showMessageBox({
        type: 'info',
        title: 'Dostupná aktualizace',
        message: `Je dostupná nová verze ${version}.`,
        detail:
          'Automatická instalace na Windows není k dispozici (chybí podpis).\n\nOtevři stránku se stažením a nainstaluj novou verzi ručně.',
        buttons: ['Otevřít stahování', 'Později'],
        defaultId: 0,
        cancelId: 1,
      })
      .then((result) => {
        if (result.response === 0) openDownloadPage(version)
      })
      .finally(() => {
        manualCheck = false
      })
  })

  autoUpdater.on('update-not-available', () => {
    console.log('[updater] Žádná novější verze.')
    if (manualCheck) {
      manualCheck = false
      dialog.showMessageBox({
        type: 'info',
        title: 'Aktualizace',
        message: 'Máš nejnovější verzi.',
        detail: `Aktuální verze: ${app.getVersion()}`,
        buttons: ['OK'],
      })
    }
  })

  autoUpdater.on('update-downloaded', (info) => {
    if (!autoInstallSupported()) return
    const version = info?.version
    if (version && !isPlausibleVersion(version)) {
      console.error('[updater] Stažená verze má neplatný formát — instalace zrušena:', version)
      return
    }
    dialog
      .showMessageBox({
        type: 'info',
        title: 'Aktualizace připravena',
        message: 'Aktualizace byla stažena.',
        detail: 'Aplikace se teď restartuje a nainstaluje novou verzi (po ověření podpisu).',
        buttons: ['OK'],
      })
      .then(() => {
        autoUpdater.quitAndInstall()
      })
  })

  autoUpdater.on('download-progress', (progress) => {
    console.log('[updater] Stahování:', Math.round(progress.percent), '%')
  })

  autoUpdater.on('error', (err) => {
    console.error('[updater] Chyba:', err)
    manualCheck = false
    dialog.showErrorBox(
      'Chyba aktualizace',
      `Nepodařilo se zkontrolovat aktualizace.\n\n${err.message || err}`,
    )
  })
}

/** Tichá kontrola po startu (packaged mac + win). */
export function scheduleUpdateCheck(delayMs = 5000) {
  if (!updateCheckSupported()) return
  setTimeout(() => {
    manualCheck = false
    autoUpdater.checkForUpdates().catch((err) => {
      console.error('[updater] checkForUpdates:', err)
    })
  }, delayMs)
}

/** Ruční kontrola z Nastavení. */
export async function checkForUpdatesManual() {
  if (!isPackaged()) {
    return {
      ok: false,
      message: 'Kontrola aktualizací funguje jen v nainstalované (buildnuté) aplikaci.',
    }
  }

  manualCheck = true
  try {
    await autoUpdater.checkForUpdates()
    return { ok: true }
  } catch (err) {
    manualCheck = false
    const message = err?.message || String(err)
    return { ok: false, message }
  }
}

export function openReleasesPage() {
  if (!isAllowedReleasesUrl(RELEASES_URL)) return Promise.resolve()
  return shell.openExternal(RELEASES_URL)
}

export function getUpdateMeta() {
  return {
    version: app.getVersion(),
    packaged: isPackaged(),
    platform: process.platform,
    updateCheckEnabled: updateCheckSupported(),
    autoInstallEnabled: autoInstallSupported(),
    autoUpdateEnabled: autoInstallSupported(),
    releasesUrl: RELEASES_URL,
  }
}
