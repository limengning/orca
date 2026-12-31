import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { buildMobileWebAppBundle } from '../../config/scripts/build/mobile-web-app/build-mobile-web-app-bundle.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const project = join(here, 'project')
const mobile = join(here, '..')
const web = join(here, 'web')
const output = join(project, 'entry/src/main/resources/rawfile')
const staged = join(project, 'build/harmony-resources')
const page = join(staged, 'page')
const shell = join(staged, 'shell')
const media = join(project, 'AppScope/resources/base/media')

await rm(staged, { recursive: true, force: true })
const { manifest } = await buildMobileWebAppBundle({ outDir: join(project, 'build/mobile-web') })
await mkdir(join(page, 'assets'), { recursive: true })
await mkdir(shell, { recursive: true })
await mkdir(media, { recursive: true })
await copyFile(join(mobile, 'assets/icon.png'), join(media, 'orca.png'))
await copyFile(join(mobile, 'assets/icon.png'), join(shell, 'orca.png'))
await copyFile(join(web, 'index.html'), join(shell, 'index.html'))
await copyFile(join(web, 'page.js'), join(page, 'bridge.js'))

const types = {
  'shell/index.html': 'text/html',
  'shell/orca.png': 'image/png',
  'shell/app.js': 'text/javascript',
  'page/bridge.js': 'text/javascript'
}
for (const asset of manifest.assets) {
  const source = join(project, 'build/mobile-web', asset.path)
  const target = join(page, asset.path)
  types['page/' + asset.path] = asset.contentType.split(';')[0]
  if (asset.path === manifest.entrypoint) {
    const html = await readFile(source, 'utf8')
    await writeFile(target, html.replace('</head>', '<script src="/bridge.js"></script></head>'))
  } else {
    await copyFile(source, target)
  }
}
await writeFile(join(staged, 'resources.json'), JSON.stringify(types))

const { buildId, pageVersion, routes } = manifest
await build({
  absWorkingDir: mobile,
  entryPoints: [join(web, 'app.tsx')],
  outfile: join(shell, 'app.js'),
  bundle: true,
  minify: true,
  platform: 'browser',
  target: 'chrome110',
  jsx: 'automatic',
  inject: [join(web, 'socket.ts')],
  plugins: [
    {
      name: 'harmony-native-adapters',
      setup(context) {
        context.onResolve(
          { filter: /\/(pairing-keychain|phone-shared-agent-http)$/ },
          ({ path }) => ({
            path: join(web, path.split('/').at(-1) + '.ts')
          })
        )
      }
    }
  ],
  banner: { js: 'globalThis.__zod_globalConfig = { jitless: true };' },
  alias: {
    'expo-crypto': join(web, 'crypto.ts'),
    '@react-native-async-storage/async-storage': join(web, 'storage.ts'),
    zod: join(mobile, 'node_modules/zod')
  },
  nodePaths: [join(mobile, 'node_modules')],
  define: {
    'process.env.NODE_ENV': '"production"',
    __DEV__: 'false',
    ORCA_HARMONY_PUSH: JSON.stringify(process.env.ORCA_HARMONY_PUSH === '1'),
    ORCA_MOBILE_PAGE: JSON.stringify({ buildId, pageVersion, routes })
  }
})
await rm(output, { recursive: true, force: true })
await rename(staged, output)
console.log('HarmonyOS resources ready in', project)
