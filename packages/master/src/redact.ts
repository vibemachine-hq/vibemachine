// The redactor lives in @vibem/shared so nodes redact session secrets before they reach the spool (task 214).
export { REDACTED, Redactor, redactUrl } from '@vibem/shared';
