export default async function run(raw) {
  return { value: { reasons: [{ code: 'NOT_IMPLEMENTED', detail: 'gate not implemented' }] }, exitCode: 2 };
}
