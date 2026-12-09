// Text an API route sends to the browser for an unexpected failure. The raw
// error (Supabase/PostgREST messages name tables, columns and constraints)
// goes to the server log only; the user sees the neutral fallback.
export function hiddenErrorMessage(
  context: string,
  error: unknown,
  fallback: string
) {
  console.error(context, error);
  return fallback;
}
