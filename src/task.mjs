import schema from '../schemas/task.schema.json' with { type: 'json' };
import { checkUnique, InputError, parseJSON, readPinned, recordEntries, validateShape } from './policy.mjs';

export function validateTask(task) {
  const errors = validateShape(task, schema, 'task');
  if (task?.version !== 1) checkUnique(recordEntries(task?.criteria, 'criteria'), 'id', errors, 'INVALID_TASK');
  return errors;
}

export function loadTask({ cwd, taskFile, taskSha256 }) {
  const input = readPinned(cwd, taskFile, taskSha256, 'task');
  const task = parseJSON(input.bytes);
  const errors = validateTask(task);
  if (errors.length) throw new InputError(errors);
  return { task, bytes: input.bytes, sha256: input.sha256 };
}
