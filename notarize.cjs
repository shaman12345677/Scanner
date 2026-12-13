const path = require('path')
const fs = require('fs')
const { notarize } = require('@electron/notarize')

try {
  require('dotenv').config({ path: path.join(__dirname, '.env.build') })
} catch {
  // dotenv je volitelný, pokud jsou proměnné už v prostředí
}

module.exports = async function notarizing(context) {
  const { electronPlatformName, appOutDir } = context
  if (electronPlatformName !== 'darwin') return

  const keyRel = process.env.APPLE_API_KEY
  const appleApiKeyId = process.env.APPLE_API_KEY_ID
  const appleApiIssuer = process.env.APPLE_API_ISSUER_ID || process.env.APPLE_API_ISSUER

  if (!keyRel || !appleApiKeyId || !appleApiIssuer) {
    console.warn(
      'Přeskakuji notarizaci — nastav APPLE_API_KEY, APPLE_API_KEY_ID a APPLE_API_ISSUER_ID (např. v .env.build).',
    )
    return
  }

  const appleApiKey = path.isAbsolute(keyRel)
    ? keyRel
    : path.join(__dirname, keyRel)

  if (!fs.existsSync(appleApiKey)) {
    console.warn('Přeskakuji notarizaci — .p8 soubor neexistuje:', appleApiKey)
    return
  }

  const appName = context.packager.appInfo.productFilename
  const appPath = path.join(appOutDir, `${appName}.app`)

  console.log('Notarizing Scaner IP…')
  console.log('App:', appPath)
  console.log('API Key ID:', appleApiKeyId)

  await notarize({
    appPath,
    appleApiKey,
    appleApiKeyId,
    appleApiIssuer,
  })

  console.log('Notarizace hotova.')
}
