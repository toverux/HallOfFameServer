# Dependency updates

Packages a dependency sweep deliberately left behind, and what would let them move.
An entry stays until its blocking condition is gone; the next sweep re-evaluates it and says so.
A declined adoption stays out until its reason no longer holds, and a docs pass entry records the last release whose notes were read, so the next sweep reads on from it.
A workaround entry records code kept for a dependency's bug, and is lifted the same way.

## bun

- **Workaround**: tests assert `Date` values with `toEqual`, never with `toMatchObject`, which passes on any two Dates in `bun:test`, nested or top-level ([oven-sh/bun#44405](https://github.com/oven-sh/bun/issues/44405)).
- **Reason**: the subset matcher walks only the expected object's enumerable keys, and a `Date` has none, so it compares nothing; `toEqual`, `toStrictEqual`, `objectContaining`, `arrayContaining`, `toHaveProperty` and `toContainEqual` compare Dates correctly.
- **Blocked until**: a Bun release fixes #44405 (fix proposed in [oven-sh/bun#44497](https://github.com/oven-sh/bun/pull/44497)).
  Then remove the `Date` line from the Assertions section of `.agents/skills/hof-server-testing/SKILL.md`, and in these tests restore `toMatchObject` where a Date was split out of it or narrowed by a Prisma `select`, dropping the comments naming the bug:
  - `projects/server/rest/controllers/creator.controller.test.ts`, the activity record tests;
  - `projects/server/rest/controllers/screenshot.controller.test.ts`, `stores a screenshot uploaded as the mod sends it`;
  - `projects/server/services/mod.service.test.ts`, the `syncModDetailsCron()` and `resyncAll()` tests;
  - `projects/server/services/screenshot-merging.service.test.ts`, `keeps one like per $shared, dated from the earliest`;
  - `projects/server/cli/commands/creator/creator-merge.command.test.ts`, `findCreatedAt`.
- **Date**: 2026-10-15

## @golevelup/nestjs-discovery

- **Workaround**: `package.json` `overrides` lifts it to `^7.1.0`.
- **Reason**: `nest-commander` 3.21.0 announces NestJS 12 support but pins `@golevelup/nestjs-discovery` to exactly 7.0.3, whose peers stop at `@nestjs/*` `^11.1.21`; 7.1.0 accepts `^12.0.0`.
- **Blocked until**: a `nest-commander` release depends on `@golevelup/nestjs-discovery` 7.1 or later; then drop the override.
- **Date**: 2026-10-17

## fastify

- **Workaround**: pinned to the exact version `@nestjs/platform-fastify` depends on (5.12.8 for 12.6.3), not a range.
- **Reason**: the adapter pins `fastify` exactly; a newer root copy would install twice, splitting the adapter's types and `LogController` from ours.
- **Blocked until**: permanent; move it with each `@nestjs/platform-fastify` bump, to `bun pm view @nestjs/platform-fastify@<version> dependencies.fastify`.
- **Date**: 2026-10-17

## prisma, @prisma/client

- **Skipped**: 6.19.3 → 7.10.1
- **Reason**: Prisma 7 does not support MongoDB; its 7.0.0 notes and the prisma.io MongoDB page say to stay on 6.19. Prisma 8 (in release candidates) carries its own MongoDB migration guide, a rewrite of the client setup rather than a bump.
- **Blocked until**: a stable Prisma release supports MongoDB; then follow its MongoDB upgrade guide (`prisma.config.ts`, the `prisma-client` generator, `db push` without `--skip-generate`).
- **Date**: 2026-10-17

## typescript

- **Skipped**: 6.0.3 → 7.0.2
- **Reason**: TypeScript 7 ships no JS compiler API, which `@angular/compiler-cli` calls to build the client; Angular 22.3 still peers on `typescript >=6.0 <6.1`. Type-checking the repo with TS 7 alone passes.
- **Blocked until**: an Angular release accepts TypeScript 7 in its `@angular/compiler-cli` and `@angular/build` peers.
- **Date**: 2026-10-17

## @fastify/static

- **Skipped**: 10.1.12 → 11.0.0
- **Reason**: `@nestjs/platform-fastify` 12.6.3 peers on `@fastify/static ^10.1.10`.
- **Blocked until**: a `@nestjs/platform-fastify` release accepts `@fastify/static` 11.
- **Date**: 2026-12-03

## @types/inquirer

- **Skipped**: 9.0.10 → 10.0.0
- **Reason**: the inquirer that runs is 8.2.7, a dependency of `nest-commander` 3.21.0, which peers on `@types/inquirer ^8.1.3`; types for inquirer 10 would describe an API that is not the one running.
- **Blocked until**: a `nest-commander` release depends on inquirer 10 or later.
- **Date**: 2026-12-03

## bun docs pass

- **Read up to**: 1.4.5
- **Date**: 2026-12-03

## bun: `bun fmt`

- **Declined adoption**: `bun fmt` in place of oxfmt for `check:oxfmt`, `fix:oxfmt` and lefthook.
- **Reason**: `bun fmt` prints oxfmt 0.72's output whatever oxfmt is installed, so it reverts what later oxfmt releases format (on 0.81, one hunk in `creator.service.ts`) and disagrees with the editor's oxfmt and the `@toverux/blanc-hopital` preset; it runs no faster here (about 80 ms either way) and removes no dependency, since `oxfmt.config.ts` loads oxfmt and the preset.
- **Date**: 2026-12-03

## bun: `bun test --parallel`

- **Declined adoption**: running the suite across worker processes.
- **Reason**: slower than serial on this suite (55 s isolated, 42 s with `--no-isolate`, against 32 s): isolation re-runs the database preload, and its `prisma db push`, for every file; without it, the preload's `afterAll` drops each worker's database after every file, and a `beforeExit` drop in its place left the databases behind.
- **Date**: 2026-12-03

## @angular/build: `prerender.format`

- **Declined adoption**: writing prerendered routes as `<route>.html` rather than `<route>/index.html`.
- **Reason**: the builder honors it only when the build produces no server, and this one runs in `outputMode: "server"`.
- **Date**: 2026-12-03
