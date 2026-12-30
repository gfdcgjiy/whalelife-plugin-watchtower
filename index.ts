import type { Context } from "whalelife";
import { WatchStore } from "./lib/model.ts";
import { registerTools } from "./lib/tools.ts";
import { registerWeb } from "./lib/web.ts";

export async function apply(ctx: Context): Promise<void> {
  const store = new WatchStore({ load: () => ctx.config.read<unknown>("watches.json").catch(() => ({})), save: (d) => ctx.config.save("watches.json", d) });
  registerTools(ctx, store);
  registerWeb(ctx, store);
  ctx.logger.info("瞭望台已启用", { storage: "data/watches.json" });
}