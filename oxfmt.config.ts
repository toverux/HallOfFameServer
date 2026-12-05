import config from '@toverux/blanc-hopital/oxfmt';
import { defineConfig } from 'oxfmt';

// oxlint-disable-next-line import/no-default-export - oxfmt interface
export default defineConfig({
  ...config,
  // Agent prose keeps its own layout rules.
  ignorePatterns: ['efficientnetv2', '.agents/rules', '.claude']
});
