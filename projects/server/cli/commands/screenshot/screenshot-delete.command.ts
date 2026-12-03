import { styleText } from 'node:util';
import { Inject, type Provider } from '@nestjs/common';
import { CommandRunner, SubCommand } from 'nest-commander';
import { iconsole } from '../../../../shared/iconsole';
import { ScreenshotService } from '../../../services';

@SubCommand({
  name: 'delete',
  arguments: '<id>',
  description: `Delete a screenshot from the database and blob storage.`
})
export class ScreenshotDeleteCommand extends CommandRunner {
  public static readonly providers: () => Provider[] = () => [ScreenshotDeleteCommand];

  @Inject(ScreenshotService)
  private readonly screenshotService!: ScreenshotService;

  public override async run(args: [string]): Promise<void> {
    const [id] = args;

    await this.screenshotService.deleteScreenshot(id);

    iconsole.info(styleText('bold', `Screenshot ${id} deleted successfully!`));
  }
}
