import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { phoneSharedAgents } from '../../src/bots/shared-agents/phone-shared-agents'
import { forgetHostPageStorage } from '../../src/mobile-web-shell/page-storage/removed-host-page-storage'
import { formatHostKeyFingerprint } from '../../src/pairing/pairing-peer-identity'
import { paletteForScheme, radii, type as typography } from '../../src/theme/mobile-theme'
import { PAIRING_INPUT_MAX_CHARACTERS } from '../../../src/shared/remote-runtime/pairing/mobile-pairing-protocol-limits'
import { BridgeSafeAreaInsetsSchema } from '../../src/mobile-web-shell/bridge/page-geometry/bridge-safe-area-insets'
import { native, onInsets, onPushTap, type Insets } from './native'
import { wipeDeviceRows } from './device-state'
import {
  forgetComputer,
  pair,
  parseCode,
  readSavedComputer,
  readSavedComputers,
  type Computer,
  type ConnectionFailure
} from './pairing'
import { openComputer, type StartupStage } from './session'
import { changePush, forgetPush, harmonyPushEnabled, pushOptedIn, readPushTarget } from './push'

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
  leave,
  target
}: {
  computer: Computer
  leave: (failure?: ConnectionFailure) => void
  target?: { href?: string }
}) {
  const [stage, setStage] = useState<StartupStage | null>('direct')
  const [notice, setNotice] = useState(false)
  const current = useRef<ReturnType<typeof openComputer> | null>(null)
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
    current.current = session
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
      current.current = null
    }
  }, [computer, leave])
  useEffect(() => {
    if (target?.href) {
      current.current?.open(target.href)
    }
  }, [computer, target])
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

type Screen = 'home' | 'paste' | 'confirm' | 'forget' | 'workspace' | 'notifications'
const LAST_COMPUTER = 'orca:harmony-last-computer'

function App() {
  const [screen, setScreen] = useState<Screen>('home')
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState<keyof typeof errors>()
  const [computers, setComputers] = useState<Computer[]>([])
  const [selected, setSelected] = useState<Computer>()
  const [candidate, setCandidate] = useState<Computer>()
  const [code, setCode] = useState('')
  const [target, setTarget] = useState<{ href?: string }>()
  const [pushResult, setPushResult] = useState<string>()

  const home = useCallback((error?: ConnectionFailure): void => {
    setCode('')
    setCandidate(undefined)
    setSelected(undefined)
    setTarget(undefined)
    setFailure(error)
    setScreen('home')
  }, [])
  useEffect(() => {
    if (!harmonyPushEnabled || busy) {
      return
    }
    let active = true
    const read = () => {
      void native('push.tap')
        .then(async (raw) => {
          const next = readPushTarget(raw, computers)
          if (!next || !active) {
            return
          }
          const computer = await readSavedComputer(next.computer.id)
          if (!computer || !active) {
            return
          }
          localStorage.setItem(LAST_COMPUTER, computer.id)
          setSelected((current) => (current?.id === computer.id ? current : computer))
          setTarget({ href: next.href })
          setFailure(undefined)
          setScreen('workspace')
        })
        .catch(() => {})
    }
    const stop = onPushTap(read)
    read()
    return () => {
      active = false
      stop()
    }
  }, [busy, computers])
  useEffect(() => {
    let active = true
    void readSavedComputers()
      .then((saved) => {
        if (!active) {
          return
        }
        setComputers(saved)
        const lastId = localStorage.getItem(LAST_COMPUTER)
        const last =
          saved.find(({ id }) => id === lastId) ?? (saved.length === 1 ? saved[0] : undefined)
        if (last) {
          setSelected(last)
          setScreen('workspace')
        }
      })
      .catch(() => setFailure('storage'))
      .finally(() => setBusy(false))
    return () => {
      active = false
    }
  }, [])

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
        setCandidate(undefined)
        setComputers((current) => [...current.filter(({ id }) => id !== result.id), result])
        connectTo(result)
      }
    } catch {
      setFailure('unreachable')
    } finally {
      setBusy(false)
    }
  }

  function connectTo(computer: Computer): void {
    localStorage.setItem(LAST_COMPUTER, computer.id)
    setTarget(undefined)
    setSelected(computer)
    setScreen('workspace')
  }

  async function reconnect(id: string): Promise<void> {
    setBusy(true)
    setFailure(undefined)
    try {
      const current = await readSavedComputer(id)
      if (!current) {
        setComputers((saved) => saved.filter((computer) => computer.id !== id))
        setFailure('storage')
        return
      }
      connectTo(current)
    } catch {
      setFailure('storage')
    } finally {
      setBusy(false)
    }
  }

  async function forget(): Promise<void> {
    if (!selected) {
      return
    }
    const { id } = selected
    setBusy(true)
    try {
      await forgetPush(selected)
      await phoneSharedAgents().forgetComputer(id)
      await wipeDeviceRows(id)
      await forgetComputer(id)
      setComputers((current) => current.filter((computer) => computer.id !== id))
      if (localStorage.getItem(LAST_COMPUTER) === id) {
        localStorage.removeItem(LAST_COMPUTER)
      }
      home()
      await forgetHostPageStorage(id)
    } catch {
      setFailure('storage')
    } finally {
      setBusy(false)
    }
  }

  async function updatePush(enabled: boolean): Promise<void> {
    if (!selected) {
      return
    }
    setBusy(true)
    setPushResult(t('正在更新通知设置…', 'Updating notifications…'))
    try {
      const computer = await readSavedComputer(selected.id)
      if (!computer) {
        throw new Error('Pairing no longer exists')
      }
      const outcome = await changePush(computer, enabled)
      setPushResult(
        outcome === 'done'
          ? enabled
            ? t('电脑已登记推送。', 'The computer registered for push.')
            : t('电脑已关闭推送。', 'The computer stopped push delivery.')
          : outcome === 'pending'
            ? t(
                '电脑未确认，下次连接时重试。',
                'Not confirmed by the computer. Orca will retry when you reconnect.'
              )
            : t(
                '无法获取推送凭据。请检查系统通知权限。',
                'Push is unavailable. Check system notification permissions.'
              )
      )
    } catch {
      setFailure('storage')
    } finally {
      setBusy(false)
    }
  }

  function showComputerSetting(computer: Computer, setting: 'notifications' | 'forget'): void {
    setPushResult(undefined)
    setFailure(undefined)
    setSelected(computer)
    setScreen(setting)
  }

  if (screen === 'workspace' && selected) {
    return <Workspace key={selected.id} computer={selected} leave={home} target={target} />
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
            : harmonyPushEnabled && screen === 'notifications'
              ? t('通知', 'Notifications')
              : 'Orca'}
      </h1>
      <fieldset disabled={busy}>
        {screen === 'home' && (
          <>
            {computers.length ? (
              <ul className="computers" aria-label={t('已配对电脑', 'Paired computers')}>
                {computers.map((computer) => {
                  const address = new URL(computer.endpoint).host
                  return (
                    <li key={computer.id}>
                      <button onClick={() => void reconnect(computer.id)}>{address}</button>
                      {harmonyPushEnabled && (
                        <button
                          className="quiet"
                          aria-label={t('通知设置 ', 'Notifications for ') + address}
                          onClick={() => showComputerSetting(computer, 'notifications')}
                        >
                          {t('通知', 'Notifications')}
                        </button>
                      )}
                      <button
                        className="quiet"
                        aria-label={t('移除电脑 ', 'Forget computer ') + address}
                        onClick={() => showComputerSetting(computer, 'forget')}
                      >
                        {t('移除', 'Forget')}
                      </button>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <p>
                {t(
                  '在同一局域网内，打开电脑上的 Orca，前往「设置 → 移动端」获取配对码。',
                  'On the same network, open Settings → Mobile in Orca on your computer.'
                )}
              </p>
            )}
            <button className={computers.length ? '' : 'primary'} onClick={scan}>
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
            {computers.some(({ id }) => id === candidate.id) && (
              <p>{t('这将更新这台电脑的配对。', 'This updates the pairing for this computer.')}</p>
            )}
            <button className="primary" onClick={() => accept(candidate)}>
              {busy ? t('正在配对…', 'Pairing…') : t('配对并连接', 'Pair and connect')}
            </button>
            {cancel}
          </>
        )}
        {screen === 'forget' && selected && (
          <>
            <p>{new URL(selected.endpoint).host}</p>
            <p>{t('移除后需要重新配对。', 'You will need a new pairing code to reconnect.')}</p>
            <button onClick={forget}>{t('移除', 'Forget')}</button>
            {cancel}
          </>
        )}
        {harmonyPushEnabled && screen === 'notifications' && selected && (
          <>
            <p>{new URL(selected.endpoint).host}</p>
            <p>
              {t(
                '开启后，电脑可通过华为推送发送任务提醒。',
                'Allow this computer to send task alerts through Huawei Push Kit.'
              )}
            </p>
            <button onClick={() => void updatePush(!pushOptedIn(selected.id))}>
              {pushOptedIn(selected.id)
                ? t('关闭推送', 'Disable push')
                : t('开启推送', 'Enable push')}
            </button>
            {pushResult && <p role="status">{pushResult}</p>}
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
