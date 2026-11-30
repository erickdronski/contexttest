import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from './json-schema.mjs';

export const reportSchema = JSON.parse(readFileSync(new URL('../../schema/report.schema.json', import.meta.url), 'utf8'));

const definitions = { experiment: 'experimentReport', ablation: 'ablationReport', aggregate: 'aggregateReport' };

// Fail unless `report` matches the published report schema, and every field
// it carries is declared there: a field the code writes but the schema does
// not describe is an undocumented part of the report format.
export function assertMatchesReportSchema(report, label = 'report') {
  const open = validate(reportSchema, report);
  const kind = report?.kind ?? 'experiment';
  const closed = definitions[kind] ? validate(reportSchema.$defs[definitions[kind]], report, { root: reportSchema, closed: true }) : [`unknown kind ${kind}`];
  assert.deepEqual([...new Set([...open, ...closed])], [], `${label} does not match schema/report.schema.json`);
}
