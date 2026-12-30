import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { forgetHostPageStorage } from '../../src/mobile-web-shell/page-storage/removed-host-page-storage'
import { formatHostKeyFingerprint } from '../../src/pairing/pairing-peer-identity'
import { paletteForScheme, radii, type as typography } from '../../src/theme/mobile-theme'
import { PAIRING_INPUT_MAX_CHARACTERS } from '../../../src/shared/remote-runtime/pairing/mobile-pairing-protocol-limits'
import { BridgeSafeAreaInsetsSchema } from '../../src/mobile-web-shell/bridge/page-geometry/bridge-safe-area-insets'
import { native, onInsets, type Insets } from './native'
import {
  pair,
  parseCode,
  readSavedComputer,
  type Computer,
  type ConnectionFailure
} from './pairing'
import { openComputer, type StartupStage } from './session'

const chinese = navigator.language.startsWith('zh')
const t = (zh: string, en: string) => (chinese ? zh : en)
const errors = {
  invalid: t(
    '请使用 Orca 桌面端「移动端」中的有效配对码。',
    'Use a current pairing code from Mobile in Orca settings.'
  ),
  unreachable: t(
    '无法连接电脑。请检查手机和电脑的网络，确认电脑上的 Orca 正在运行后重试。',
    'Check that your phone and computer are online and Orca is running on your computer, then retry.'
  ),
  incompatible: t(
    '协议版本不兼容，请更新电脑和手机上的 Orca。',
    'Update Orca on your computer and phone to compatible versions.'
  ),
  refused: t(
    '电脑拒绝了连接，请使用新的配对码。',
    'Your computer refused the connection. Pair again with a fresh code.'
  ),
  storage: t(
    '无法访问系统凭据，请解锁设备后重试。',
    'Could not access saved credentials. Unlock your device and try again.'
  ),
  page: t('工作区加载失败，请重新连接。', 'Could not load the workspace. Reconnect to try again.'),
  scan: t('扫码失败，请重试或粘贴配对码。', 'Could not scan. Try again or paste a pairing code.')
}

const startupLabels = {
  relay: t('正在连接中继…', 'Connecting to Relay…'),
  waiting: t('正在等待电脑接入中继…', 'Waiting for your computer to join Relay…'),
  handshaking: t('正在建立安全连接…', 'Establishing a secure connection…'),
  retrying: t('正在重试连接…', 'Retrying connection…'),
  checking: t('正在检查电脑状态…', 'Checking your computer’s status…'),
  loading: t('正在加载工作区…', 'Loading workspaces…')
}

function Workspace({
  computer,
  leave
}: {
  computer: Computer
  leave: (failure?: ConnectionFailure) => void
}) {
  const [stage, setStage] = useState<StartupStage | null>('direct')
  const [notice, setNotice] = useState(false)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const session = openComputer(computer, {
      progress: setStage,
      painted: () => setStage(null),
      leave,
      unsupported: () => {
        clearTimeout(timer)
        setNotice(true)
        timer = setTimeout(() => setNotice(false), 3000)
      }
    })
    const back = () => {
      if (!session.back()) {
        leave()
      }
    }
    window.addEventListener('orca-back', back)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('orca-back', back)
      session.close()
    }
  }, [computer, leave])
  if (stage) {
    return (
      <main>
        <p role="status">
          {stage === 'direct'
            ? t('正在连接', 'Connecting to') + ' ' + new URL(computer.endpoint).host + '…'
            : startupLabels[stage]}
        </p>
        <button className="quiet" onClick={() => leave()}>
          {t('取消', 'Cancel')}
        </button>
      </main>
    )
  }
  return notice ? (
    <p role="status" className="toast">
      {t('鸿蒙端暂不支持此操作', 'This action is unavailable on HarmonyOS')}
    </p>
  ) : null
}

type Screen = 'home' | 'paste' | 'confirm' | 'forget' | 'workspace'

function App() {
  const [screen, setScreen] = useState<Screen>('home')
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState<keyof typeof errors>()
  const [saved, setSaved] = useState<Computer>()
  const [candidate, setCandidate] = useState<Computer>()
  const [code, setCode] = useState('')

  const home = useCallback((error?: ConnectionFailure): void => {
    setCode('')
    setCandidate(undefined)
    setFailure(error)
    setScreen('home')
  }, [])
  const autoResumed = useRef(false)

  useEffect(() => {
    void readSavedComputer()
      .then(setSaved)
      .catch(() => setFailure('storage'))
      .finally(() => setBusy(false))
  }, [])

  // Saved pairing connects on launch, one attempt per mount so a failure leaves the user in control.
  useEffect(() => {
    if (busy || autoResumed.current || !saved) {
      return
    }
    autoResumed.current = true
    setScreen('workspace')
  }, [busy, saved])

  useEffect(() => {
    void native('back', screen === 'home' ? 'disabled' : 'enabled').catch(() =>
      setFailure('storage')
    )
    if (screen === 'workspace' || busy) {
      return
    }
    const back = () => home()
    window.addEventListener('orca-back', back)
    return () => window.removeEventListener('orca-back', back)
  }, [screen, busy, home])

  function confirm(value: string): void {
    const next = parseCode(value)
    setCode('')
    if (!next) {
      setFailure('invalid')
      return
    }
    setFailure(undefined)
    setCandidate(next)
    setScreen('confirm')
  }

  async function scan(): Promise<void> {
    setBusy(true)
    setFailure(undefined)
    try {
      const result = await native('scan')
      if (result) {
        confirm(result)
      }
    } catch {
      setFailure('scan')
    } finally {
      setBusy(false)
    }
  }

  async function accept(computer: Computer): Promise<void> {
    setBusy(true)
    setFailure(undefined)
    try {
      const result = await pair(computer)
      if (typeof result === 'string') {
        setFailure(result)
      } else {
        if (saved && saved.id !== result.id) {
          void forgetHostPageStorage(saved.id).catch(() => {})
        }
        setCandidate(undefined)
        setSaved(result)
        setScreen('workspace')
      }
    } catch {
      setFailure('unreachable')
    } finally {
      setBusy(false)
    }
  }

  async function forget(): Promise<void> {
    setBusy(true)
    try {
      await native('forget')
      setSaved(undefined)
      home()
      if (saved) {
        await forgetHostPageStorage(saved.id)
      }
    } catch {
      setFailure('storage')
    } finally {
      setBusy(false)
    }
  }

  if (screen === 'workspace' && saved) {
    return <Workspace computer={saved} leave={home} />
  }
  const cancel = (
    <button className="quiet" onClick={() => home()}>
      {t('取消', 'Cancel')}
    </button>
  )
  return (
    <main>
      <img src="/orca.png" alt="" width="64" height="64" style={{ borderRadius: radii.surface }} />
      <h1 style={{ ...typography.pageTitle, lineHeight: typography.pageTitle.lineHeight + 'px' }}>
        {screen === 'confirm'
          ? t('确认配对', 'Confirm pairing')
          : screen === 'forget'
            ? t('移除电脑？', 'Forget computer?')
            : 'Orca'}
      </h1>
      <fieldset disabled={busy}>
        {screen === 'home' && (
          <>
            {saved ? (
              <>
                <p>{new URL(saved.endpoint).host}</p>
                <button className="primary" onClick={() => setScreen('workspace')}>
                  {t('连接电脑', 'Connect')}
                </button>
              </>
            ) : (
              <p>
                {t(
                  '在同一局域网内，打开电脑上的 Orca，前往「设置 → 移动端」获取配对码。',
                  'On the same network, open Settings → Mobile in Orca on your computer.'
                )}
              </p>
            )}
            <button className={saved ? '' : 'primary'} onClick={scan}>
              {t('扫描二维码', 'Scan QR code')}
            </button>
            <button
              onClick={() => {
                setFailure(undefined)
                setScreen('paste')
              }}
            >
              {t('粘贴配对码', 'Paste pairing code')}
            </button>
            {saved && (
              <button
                className="quiet"
                onClick={() => {
                  setFailure(undefined)
                  setScreen('forget')
                }}
              >
                {t('移除电脑', 'Forget computer')}
              </button>
            )}
          </>
        )}
        {screen === 'paste' && (
          <>
            <label htmlFor="code">{t('配对码或配对链接', 'Pairing code or link')}</label>
            <input
              id="code"
              type="password"
              autoComplete="off"
              maxLength={PAIRING_INPUT_MAX_CHARACTERS}
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
            <button className="primary" disabled={!code.trim()} onClick={() => confirm(code)}>
              {t('继续', 'Continue')}
            </button>
            {cancel}
          </>
        )}
        {screen === 'confirm' && candidate && (
          <>
            <p>{new URL(candidate.endpoint).host}</p>
            <code>{formatHostKeyFingerprint(candidate.publicKeyB64)}</code>
            {saved && (
              <p>
                {t('配对成功后将替换已保存的电脑。', 'Pairing will replace the saved computer.')}
              </p>
            )}
            <button className="primary" onClick={() => accept(candidate)}>
              {busy ? t('正在配对…', 'Pairing…') : t('配对并连接', 'Pair and connect')}
            </button>
            {cancel}
          </>
        )}
        {screen === 'forget' && saved && (
          <>
            <p>{new URL(saved.endpoint).host}</p>
            <p>{t('移除后需要重新配对。', 'You will need a new pairing code to reconnect.')}</p>
            <button onClick={forget}>{t('移除', 'Forget')}</button>
            {cancel}
          </>
        )}
      </fieldset>
      {failure && <p role="alert">{errors[failure]}</p>}
    </main>
  )
}

const dark = matchMedia('(prefers-color-scheme: dark)')
function applyTheme(): void {
  const scheme = dark.matches ? 'dark' : 'light'
  const palette = paletteForScheme(scheme)
  const style = document.body.style
  style.colorScheme = scheme
  style.backgroundColor = palette.bgBase
  style.color = palette.textPrimary
  style.fontSize = typography.body.fontSize + 'px'
  style.lineHeight = typography.body.lineHeight + 'px'
  style.setProperty('--bg', palette.bgBase)
  style.setProperty('--panel', palette.bgPanel)
  style.setProperty('--primary', palette.surfaceBright)
  style.setProperty('--muted', palette.textSecondary)
  style.setProperty('--border', palette.borderSubtle)
  style.setProperty('--error', palette.statusRed)
  style.setProperty('--radius', radii.control + 'px')
}
function applyInsets(insets: Insets): void {
  const style = document.documentElement.style
  style.setProperty('--safe-top', insets.top + 'px')
  style.setProperty('--safe-right', insets.right + 'px')
  style.setProperty('--safe-bottom', insets.bottom + 'px')
  style.setProperty('--safe-left', insets.left + 'px')
}
document.documentElement.lang = chinese ? 'zh-Hans' : 'en'
applyTheme()
dark.addEventListener('change', applyTheme)
void native('insets')
  .then((value) => {
    const parsed = BridgeSafeAreaInsetsSchema.safeParse(JSON.parse(value))
    if (parsed.success) {
      applyInsets(parsed.data)
    }
  })
  .catch(() => {})
onInsets(applyInsets)
createRoot(document.getElementById('root')!).render(<App />)
