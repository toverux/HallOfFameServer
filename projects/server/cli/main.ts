import process from 'node:process';
import { type InspectColor, styleText } from 'node:util';
import { inspect } from 'bun';
import { CommandFactory } from 'nest-commander';
import { iconsole } from '../../shared/iconsole';
import { StandardError } from '../common/standard-error';
import { config, setRuntimeType } from '../config';
import { CliModule } from './cli.module';

setRuntimeType('cli');

void CommandFactory.run(CliModule, {
  logger: {
    ...(config.verbose
      ? {
          debug: log.bind(null, 'dim'),
          verbose: log.bind(null, 'dim')
        }
      : {}),
    log: log.bind(null, undefined),
    warn: log.bind(null, 'yellowBright'),
    error: log.bind(null, 'redBright'),
    fatal: log.bind(null, 'bgRedBright')
  },
  errorHandler: handleError,
  serviceErrorHandler: handleError
});

function log(format: InspectColor | undefined, ...args: unknown[]): void {
  const context = args.pop();

  for (const arg of args) {
    const argStr =
      typeof arg == 'string'
        ? arg
        : inspect(arg, { colors: true, depth: Number.POSITIVE_INFINITY });

    iconsole.log(
      format ? styleText(format, argStr) : argStr,
      styleText('dim', `[${String(context)}]`)
    );
  }
}

function handleError(error: Error): void {
  // If it's a command not found, we just have to return, printing to the console and setting the
  // exit code is already handled by Commander.
  if ((error as { code?: string }).code?.startsWith('commander.')) {
    return;
  }

  if (!config.verbose && error instanceof StandardError) {
    iconsole.error(styleText('red', error.message));
  } else {
    // In verbose mode, we want to see the full stack trace and use the default error formatting.
    iconsole.error(error);
  }

  process.exitCode = 1;
}
