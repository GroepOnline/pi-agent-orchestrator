type DisplayModel = { provider: string; id: string; name?: string };

/** The inherited parent model is intentionally omitted from invocation tags. */
export function invocationModelName(model?: DisplayModel, parent?: DisplayModel): string | undefined {
  if (!model || (model.provider === parent?.provider && model.id === parent?.id)) return undefined;
  return (model.name ?? model.id).replace(/^Claude\s+/i, "").toLowerCase();
}
