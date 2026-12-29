import { UIAbility } from '@kit.AbilityKit'
import { window } from '@kit.ArkUI'

export default class EntryAbility extends UIAbility {
  async onWindowStageCreate(stage: window.WindowStage): Promise<void> {
    const main = stage.getMainWindowSync()
    await main.setWindowLayoutFullScreen(false)
    await stage.loadContent('pages/Index')
  }
}
