// Avoid name collisions with Codex built-in tools.
const codexBuiltInToolNames = new Set(['exec_command', 'write_stdin', 'apply_patch']);

export function codexManagedToolName(providerName: string): string {
  return codexBuiltInToolNames.has(providerName) ? `sprint_${providerName}` : providerName;
}
