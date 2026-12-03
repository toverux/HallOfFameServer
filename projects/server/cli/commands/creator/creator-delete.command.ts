import { styleText } from 'node:util';
import { Inject, type Provider } from '@nestjs/common';
import { CommandRunner, SubCommand } from 'nest-commander';
import { iconsole } from '../../../../shared/iconsole';
import { PrismaService } from '../../../services';

@SubCommand({
  name: 'delete',
  arguments: '<id>',
  description: `Delete a creator from the database and all related entities.`
})
export class CreatorDeleteCommand extends CommandRunner {
  public static readonly providers: () => Provider[] = () => [CreatorDeleteCommand];

  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  public override async run(args: [string]): Promise<void> {
    const [id] = args;

    await this.prisma.creator.delete({ where: { id } });

    iconsole.info(styleText('bold', `Creator ${id} deleted successfully!`));
  }
}
