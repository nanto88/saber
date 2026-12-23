// Per-site detector rules pushed by the background (Phase 3 settings), used by recorder and pick.
import type { DetectorRules, EngineOptions } from "../selector/types";

let options: EngineOptions = {};

export function setRules(r: { allow?: string[]; deny?: string[]; learned?: string[]; disabledPatterns?: string[] }) {
  const re = (xs: string[] = []) =>
    xs.flatMap((x) => {
      try {
        return [new RegExp(x)];
      } catch {
        return [];
      }
    });
  const rules: DetectorRules = { allow: re(r.allow), deny: re(r.deny), learnedDynamic: r.learned ?? [], disabledPatterns: r.disabledPatterns ?? [] };
  options = { rules };
}

export const engineOptions = () => options;
