import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { redact, redactString, sensitiveKey } from './redaction.mjs';

export const PRODUCTION_EVIDENCE_VERSION = 1;
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
const digest = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
// Metrics and thresholds are numeric measurements keyed by metric name, and a
// metric may be named like a credential (secret_leaks, token_refresh_errors).
// Their numbers are kept so the stored report can still be re-evaluated; only
// strings in them are masked as usual.
const NUMERIC = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
function redactMeasurements(value, key = '') {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return NUMERIC.test(value.trim()) ? value : sensitiveKey(key) ? '[REDACTED]' : redactString(value);
  if (Array.isArray(value)) return value.map((item) => redactMeasurements(item, key));
  if (typeof value === 'object') return Object.fromEntries(Object.keys(value).map((name) => [name, redactMeasurements(value[name], sensitiveKey(key) ? key : name)]));
  return redact(value, { key });
}
export function redactEvidence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return redact(value);
  const { metrics, thresholds, evaluation, ...rest } = value;
  const result = redact(rest);
  if (metrics !== undefined) result.metrics = redactMeasurements(metrics);
  if (thresholds !== undefined) result.thresholds = redactMeasurements(thresholds);
  if (evaluation !== undefined) {
    const { trend, ...other } = evaluation && typeof evaluation === 'object' ? evaluation : {};
    result.evaluation = evaluation && typeof evaluation === 'object' && !Array.isArray(evaluation) ? { ...redact(other), ...(trend !== undefined ? { trend: redactMeasurements(trend) } : {}) } : redact(evaluation);
  }
  return result;
}
export const evidenceDigest = (value) => digest(value);

export function evaluateEvidence(report, baseline = null) {
  const thresholds = report.thresholds ?? {};
  const metrics = report.metrics ?? {};
  const checks = Object.entries(thresholds).map(([metric, rule]) => {
    const actual = Number(metrics[metric]);
    const passed = Number.isFinite(actual) && (rule.max === undefined || actual <= rule.max) && (rule.min === undefined || actual >= rule.min);
    return { metric, actual, ...rule, passed, attribution: passed ? null : rule.attribution ?? 'unattributed_threshold_failure' };
  });
  const previous = baseline?.metrics ?? {};
  const trend = Object.fromEntries(Object.keys(metrics).sort().filter((key) => Number.isFinite(Number(metrics[key])) && Number.isFinite(Number(previous[key]))).map((key) => [key, { baseline: Number(previous[key]), current: Number(metrics[key]), delta: Number(metrics[key]) - Number(previous[key]) }]));
  // Scenario and compatibility lists must be lists: any other shape is not
  // evidence of a pass.
  const listPassed = (value) => value === undefined || (Array.isArray(value) && value.every((item) => item?.status === 'passed'));
  return { checks, trend, passed: checks.every((item) => item.passed) && listPassed(report.scenarios) && listPassed(report.compatibility) };
}

// A plain SHA-256 digest detects accidental corruption only: anyone who can
// edit the report can recompute it. With a key (option or
// LOOP_EVIDENCE_HMAC_KEY) the seal is an HMAC that cannot be forged without it.
const sealKey = (options) => options.key ?? process.env.LOOP_EVIDENCE_HMAC_KEY ?? null;
const hmac = (key, value) => createHmac('sha256', key).update(JSON.stringify(canonical(value))).digest('hex');
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const sameHex = (left, right) => typeof left === 'string' && typeof right === 'string'
  && HEX_DIGEST.test(left) && HEX_DIGEST.test(right)
  && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));

export function sealEvidence(input, options = {}) {
  // The verdict is derived from the evidence, never taken on trust: a report
  // whose metrics fail their thresholds, or whose scenario lists have another
  // shape, cannot be sealed as passed. It is evaluated on the evidence as
  // given; redaction applies only to what is stored and published.
  const evaluation = evaluateEvidence(input, options.baseline ?? null);
  const report = redactEvidence({ ...input, schema: 'loop.production_trust_evidence', schema_version: PRODUCTION_EVIDENCE_VERSION, evaluation, passed: input.passed !== false && evaluation.passed });
  const unsigned = { ...report }; delete unsigned.integrity;
  const key = sealKey(options);
  return { ...report, integrity: key ? { algorithm: 'hmac-sha256', digest: hmac(key, unsigned) } : { algorithm: 'sha256', digest: digest(unsigned) } };
}

export function verifyEvidence(report, options = {}) {
  if (report?.schema !== 'loop.production_trust_evidence' || report.schema_version !== PRODUCTION_EVIDENCE_VERSION) return { valid: false, reason: 'unsupported_schema' };
  const unsigned = { ...report }; delete unsigned.integrity;
  const expected = report.integrity?.digest;
  // With a key available, only a keyed seal counts. Otherwise anyone could
  // edit the report, recompute a plain SHA-256 and relabel the algorithm.
  if (report.integrity?.algorithm !== 'hmac-sha256' && sealKey(options)) {
    return { valid: false, reason: 'hmac_required', expected, actual: null, keyed: false };
  }
  if (report.integrity?.algorithm === 'hmac-sha256') {
    const key = sealKey(options);
    if (!key) return { valid: false, reason: 'hmac_key_required', expected, actual: null };
    const actual = hmac(key, unsigned);
    return { valid: sameHex(actual, expected), reason: sameHex(actual, expected) ? null : 'digest_mismatch', expected, actual, keyed: true };
  }
  if (report.integrity?.algorithm !== 'sha256') return { valid: false, reason: 'unsupported_algorithm', expected, actual: null, keyed: false };
  const actual = digest(unsigned);
  return { valid: sameHex(actual, expected), reason: sameHex(actual, expected) ? null : 'digest_mismatch', expected, actual, keyed: false };
}

// options.key verifies a keyed (HMAC) seal; without it such a report cannot be
// verified and its summary says passed: false.
export function publicEvidenceSummary(report, options = {}) {
  const verification = verifyEvidence(report, options);
  const evaluated = evaluateEvidence(report).passed;
  return redactEvidence({ schema: 'loop.production_trust_public_summary', schema_version: 1, evidence_digest: report.integrity?.digest, integrity_algorithm: report.integrity?.algorithm ?? null, generated_at: report.generated_at, passed: Boolean(report.passed && evaluated && verification.valid), fixtures: report.compatibility.map(({ runtime, contract_version, status }) => ({ runtime, contract_version, status })), metrics: report.metrics, thresholds: report.thresholds, failures: report.evaluation.checks.filter((item) => !item.passed).map(({ metric, attribution }) => ({ metric, attribution })), limitations: report.limitations });
}

export async function writeEvidenceBundle(directory, report, options = {}) {
  const sealed = sealEvidence(report, options); const summary = publicEvidenceSummary(sealed, options);
  await mkdir(directory, { recursive: true });
  for (const [name, value] of [['evidence.json', sealed], ['public-summary.json', summary]]) {
    const file = path.join(directory, name); const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); await rename(temporary, file);
  }
  return { report: sealed, summary };
}

export async function readAndVerifyEvidence(file, options = {}) { const report = JSON.parse(await readFile(file, 'utf8')); return { report, verification: verifyEvidence(report, options) }; }
