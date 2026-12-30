#!/usr/bin/env node
/**
 * Writes sql/kernel-schema.sql from src/schema-sql.ts (the one source of the kernel DDL).
 * Run after changing the DDL: `npm run gen:sql -w @sudoke/infra-postgres`. The test suite fails when
 * the committed file and the generator disagree.
 */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { kernelSchemaSql } from '../src/schema-sql.ts'

const target = fileURLToPath(new URL('../sql/kernel-schema.sql', import.meta.url))
writeFileSync(target, kernelSchemaSql('sudoke'))
console.log(`written: ${target}`)
