---
date: 2026-12-05
area: zod
symptoms:
  - 'a 400 carries a cross-field error beside the format error of a field it compares'
  - "a cross-field error is missing from a 400 that reports another parameter's error"
tags: [zod, validation, refine, query-parameters, error-messages]
---

# A Zod object refine runs on malformed fields and skips beside an invalid enum

## Problem

A cross-field `.refine` on an object schema reports wrongly in both directions: `from=5/12/2026&to=2026-12-01` got "Expected a from on or before the to." beside the date's own format error, while `bucket=hour&from=2026-12-02&to=2026-12-01` got only the bucket error.

## Root cause

In Zod 4 (4.6), a failed format check such as `z.iso.date()` records a non-aborting issue, so the object's refines still run and see the raw malformed string.
An invalid `z.enum` value records an aborting issue, and a refine with no `when` runs only when no aborting issue exists, so it is skipped.

## Fix

Give the refine a `when` that runs it unless a field it reads carries an issue (`projects/server/stats/series.controller.ts:118`):

```ts
.refine(query => query.from == null || query.to == null || query.from <= query.to, {
  error: `Expected a from on or before the to.`,
  path: ['from'],
  when: ({ issues }) =>
    !issues.some(issue => issue.path?.[0] == 'from' || issue.path?.[0] == 'to')
});
```

A refine that reads only whether fields are present, like the scope check above it, takes `when: () => true`.

## Prevention

The 400 table of a schema with a cross-field refine holds a row with each field it reads malformed beside a valid other one, expecting the format error alone.
