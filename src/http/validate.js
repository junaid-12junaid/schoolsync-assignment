'use strict';
/**
 * Request validation: the shapes in openapi.yaml as zod schemas, plus small parsers for path and
 * query values. Everything that fails becomes a 422 problem (or 404 for a path that cannot name
 * anything), never a database error.
 */
const { z } = require('zod');
const { MEANINGS, designProblems } = require('../rules/design');
const { COLUMN_TYPES } = require('../rules/casting');
const { Problem, notFound } = require('./problem');

const DATASET_RE = /^[a-z][a-z0-9_]{0,62}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Version numbers and the like: a positive whole number that fits PostgreSQL INTEGER. */
const POSITIVE_INT_RE = /^[1-9][0-9]{0,9}$/;
const INT_MAX = 2147483647;

const meaning = z.enum(MEANINGS);
const columnType = z.enum(COLUMN_TYPES);
const emptyValues = z.array(z.string().max(200)).max(100);

const column = z.object({
  source_name: z.string().min(1).max(200),
  meaning,
  type: columnType,
  format: z.string().max(20).optional(),
  can_be_empty: z.boolean(),
  part_of_id: z.boolean(),
  empty_values: emptyValues.optional().default([]),
  confidence: z.number().min(0).max(1).optional(),
});

const suggestion = z.object({
  tenant_id: z.string().optional(),
  dataset: z.string().regex(DATASET_RE, 'must match ^[a-z][a-z0-9_]{0,62}$'),
  columns: z.array(column).min(1).max(200),
});

const approval = z.object({
  approved_by: z.string().max(200).optional(),
  columns: z.array(z.object({
    source_name: z.string().min(1).max(200),
    meaning: meaning.optional(),
    type: columnType.optional(),
    format: z.string().max(20).optional(),
    can_be_empty: z.boolean().optional(),
    part_of_id: z.boolean().optional(),
    empty_values: emptyValues.optional(),
  })).max(200).optional(),
});

const version = z.number().int().min(1).max(INT_MAX);

const buildRequest = z.object({ version });

const joinSide = z.object({
  dataset: z.string().regex(DATASET_RE, 'must match ^[a-z][a-z0-9_]{0,62}$'),
  column: meaning,
  version: version.optional(),
});
const joinRequest = z.object({ left: joinSide, right: joinSide });

function invalid(code, title, problems) {
  return new Problem(422, code, title, problems.slice(0, 10).join('; '), { errors: problems });
}

function issuesToText(error) {
  return error.issues.map((i) => `${i.path.length ? i.path.join('.') : 'body'}: ${i.message}`);
}

/** Parse a JSON body against a schema, or throw 422 `code`. */
function parseBody(schema, body, code, title) {
  if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid(code, title, ['body: send a JSON object with Content-Type: application/json']);
  }
  const result = schema.safeParse(body);
  if (!result.success) throw invalid(code, title, issuesToText(result.error));
  return result.data;
}

function parseSuggestion(body, tenantId) {
  const title = 'The suggestion is not valid';
  const data = parseBody(suggestion, body, 'invalid_suggestion', title);
  const problems = designProblems(data.columns);
  if (data.tenant_id !== undefined && data.tenant_id !== tenantId) {
    problems.push(`tenant_id "${data.tenant_id}" does not match the school group in the path`);
  }
  if (problems.length) throw invalid('invalid_suggestion', title, problems);
  return data;
}

function parseApproval(body) {
  return parseBody(approval, body ?? {}, 'invalid_approval', 'The approval is not valid');
}

function parseBuildRequest(body) {
  return parseBody(buildRequest, body, 'invalid_build', 'The build request is not valid');
}

function parseJoinRequest(body) {
  return parseBody(joinRequest, body, 'invalid_join', 'The join check is not valid');
}

/** A {dataset} path value: anything else cannot exist, so it is a plain 404. */
function datasetParam(value) {
  if (typeof value !== 'string' || !DATASET_RE.test(value)) throw notFound();
  return value;
}

/** A {version} path value. */
function versionParam(value) {
  if (typeof value !== 'string' || !POSITIVE_INT_RE.test(value) || Number(value) > INT_MAX) throw notFound();
  return Number(value);
}

/** A UUID path value ({suggestion_id}, {job_id}). */
function uuidParam(value) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw notFound();
  return value.toLowerCase();
}

/** An optional positive integer query value, e.g. ?version=2. */
function intQuery(query, name, { required = false, max = INT_MAX, fallback } = {}) {
  const raw = query[name];
  if (raw === undefined || raw === '') {
    if (required) throw invalid('invalid_query', 'The query is not valid', [`${name}: required`]);
    return fallback;
  }
  if (typeof raw !== 'string' || !POSITIVE_INT_RE.test(raw) || Number(raw) > max) {
    throw invalid('invalid_query', 'The query is not valid', [`${name}: must be a whole number from 1 to ${max}`]);
  }
  return Number(raw);
}

module.exports = {
  parseSuggestion,
  parseApproval,
  parseBuildRequest,
  parseJoinRequest,
  datasetParam,
  versionParam,
  uuidParam,
  intQuery,
  invalid,
};
