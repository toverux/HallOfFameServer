---
date: 2026-12-05
area: prisma
tags: [prisma, mongodb, db-push, indexes, deploy]
retire_when: 'Prisma builds a replacement index before dropping the old one; check by profiling a push that swaps an index'
---

# Prisma's `db push` drops an index before building its replacement

## Problem

Replacing an index leaves its key unindexed while the new one builds, and the deploy image runs `db push` against production (`Dockerfile`, `run` stage).

## Root cause

Prisma 6.19.3 sends `dropIndexes`, then `createIndexes` (profiler trace on a scratch database).

## Fix

Untested: create the new index on production before the deploy, under Prisma's name (`<collection>_<fields…>_idx`), and check on a scratch database that the push then only drops the old one.
