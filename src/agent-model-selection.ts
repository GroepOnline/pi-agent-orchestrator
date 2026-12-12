import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { logger } from "./logger.js";
import { resolveRoleModel, type SubagentsSettings } from "./settings.js";
import type { AgentConfig, SubagentType } from "./types.js";

/** True when a pi-ai Model has zero cost on every dimension (free tier). */
export function isFreeModel(model: Model<Api>): boolean {
  const cost = (model as unknown as { cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } }).cost;
  if (!cost) return false;
  return (cost.input ?? 0) === 0 && (cost.output ?? 0) === 0 && (cost.cacheRead ?? 0) === 0 && (cost.cacheWrite ?? 0) === 0;
}

function getAvailableKeys(
  registry: { getAvailable?(): Model<Api>[] },
): Set<string> | undefined {
  const available = registry.getAvailable?.();
  if (!available) return undefined;
  return new Set(available.map((m) => `${m.provider}/${m.id}`));
}

/**
 * Resolve the effective configured model string for a spawned agent.
 *
 * A `subagentModel` setting overrides the agent's own configured model:
 * - `"inherit"` → `undefined`, so `resolveDefaultModel` falls back to the
 *   session-default (parent) model. This is the escape hatch when a built-in
 *   read-only agent's pinned model is unreachable (e.g. provider 401).
 * - any other non-empty string → used verbatim as a `provider/modelId`.
 * - `undefined` → the agent's own configured model is used (current behavior).
 */
export function resolveConfiguredModel(
  subagentModelSetting: string | undefined,
  agentModel: string | undefined,
): string | undefined {
  if (subagentModelSetting === "inherit") return undefined;
  return subagentModelSetting ?? agentModel;
}

function resolveDefaultModel(
  parentModel: Model<Api> | undefined,
  registry: {
    find(provider: string, modelId: string): Model<Api> | undefined;
    getAvailable?(): Model<Api>[];
  },
  configModel?: string,
): Model<Api> | undefined {
  if (configModel) {
    const slashIdx = configModel.indexOf("/");
    if (slashIdx !== -1) {
      const provider = configModel.slice(0, slashIdx);
      const modelId = configModel.slice(slashIdx + 1);

      const availableKeys = getAvailableKeys(registry);
      const isAvailable = (p: string, id: string) =>
        !availableKeys || availableKeys.has(`${p}/${id}`);

      const found = registry.find(provider, modelId);
      if (found && isAvailable(provider, modelId)) return found;
    }
  }
  return parentModel;
}

interface InitialModelSelection {
  ctx: Pick<ExtensionContext, "model" | "modelRegistry">;
  type: SubagentType;
  profile: AgentConfig | undefined;
  settings: SubagentsSettings;
  override: Model<Api> | undefined;
  freeOnly: boolean;
  logSelection?: { agentId?: string };
}

/** Initial model only; a later transport retry can switch the running session. */
export function selectInitialAgentModel({
  ctx, type, profile, settings, override, freeOnly, logSelection,
}: InitialModelSelection): Model<Api> | undefined {
  const role = profile?.modelRole ?? (type === "general-purpose" ? "worker" : undefined);
  const configured = resolveConfiguredModel(role ? resolveRoleModel(settings, role) : settings.subagentModel, profile?.model);
  let model = override ?? resolveDefaultModel(ctx.model, ctx.modelRegistry, configured);
  if (!model) return undefined;
  // Session-only gate: when free-only is on, swap a paid model for a free one
  // before any prompt is sent. Prefers the parent model when it is free, then
  // the first available free model. This keeps the session within the free tier
  // without needing to rewrite persisted subagentModel settings.
  if (freeOnly && !isFreeModel(model!)) {
    const freeOnlyParent = ctx.model && isFreeModel(ctx.model) ? ctx.model : undefined;
    if (freeOnlyParent && key(freeOnlyParent) !== key(model!)) {
      if (logSelection) logger.warn("Free-only mode: swapping paid model for free parent", {
        agentId: logSelection.agentId ?? "unknown",
        from: key(model!),
        to: key(freeOnlyParent),
      });
      model = freeOnlyParent;
    } else {
      const avail = ctx.modelRegistry.getAvailable?.() ?? ctx.modelRegistry.getAll();
      const freeAlt = avail.find((m) => isFreeModel(m) && key(m) !== key(model!));
      if (freeAlt) {
        if (logSelection) logger.warn("Free-only mode: swapping paid model for free alternative", {
          agentId: logSelection.agentId ?? "unknown",
          from: key(model!),
          to: key(freeAlt),
        });
        model = freeAlt;
      } else if (logSelection) {
        logger.warn("Free-only mode: no free alternative found, using paid model", {
          agentId: logSelection.agentId ?? "unknown",
          model: key(model!),
        });
      }
    }
  }

  return model;
}

function key(model: Model<Api>): string {
  return `${model.provider}/${model.id}`;
}
