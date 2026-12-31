import { Configuration, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit'
import { window } from '@kit.ArkUI'

export default class EntryAbility extends UIAbility {
  onCreate(want: Want): void {
    this.rememberNotification(want)
  }

  onNewWant(want: Want): void {
    this.rememberNotification(want)
  }

  private rememberNotification(want: Want): void {
    const data = want.parameters?.['orcaPush']
    if (typeof data === 'string' && data.length <= 4096) {
      AppStorage.setOrCreate('orcaPushTap', data)
    }
  }

  async onWindowStageCreate(stage: window.WindowStage): Promise<void> {
    const main = stage.getMainWindowSync()
    await main.setWindowLayoutFullScreen(true)
    await this.applySystemBarColors(main)
    await stage.loadContent('pages/Index')
  }

  onForeground(): void {
    AppStorage.setOrCreate('appForeground', true)
  }

  onBackground(): void {
    AppStorage.setOrCreate('appForeground', false)
  }

  onConfigurationUpdate(newConfig: Configuration): void {
    void window.getLastWindow(this.context)
      .then((main) => this.applySystemBarColors(main, newConfig.colorMode))
      .catch(() => {})
  }

  private async applySystemBarColors(
    main: window.Window,
    mode?: ConfigurationConstant.ColorMode
  ): Promise<void> {
    const dark =
      (mode ?? this.context.config.colorMode) === ConfigurationConstant.ColorMode.COLOR_MODE_DARK
    const content = dark ? '#FFFFFF' : '#000000'
    await main.setWindowSystemBarProperties({
      statusBarContentColor: content,
      navigationBarContentColor: content
    })
  }
}
