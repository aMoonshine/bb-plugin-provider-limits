import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { readAntigravityUsage } from "./antigravity-usage.js";
import { hostUsageStateSchema, usageHostContract } from "./contract.js";

export default experimental_defineHostEntry({
  contract: usageHostContract,
  handlers: {
    async "usage.readAntigravity"() {
      const state = await readAntigravityUsage({ agyCli: "agy" });
      return hostUsageStateSchema.parse(state);
    },
  },
});
