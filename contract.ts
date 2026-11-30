import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const hostQuotaWindowSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["five-hour", "daily", "weekly", "custom"]),
  label: z.string().min(1),
  model: z.string().nullable(),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
});

export type HostQuotaWindow = z.infer<typeof hostQuotaWindowSchema>;

export const hostUsageStateSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    accountEmail: z.string().nullable(),
    planLabel: z.string().nullable(),
    windows: z.array(hostQuotaWindowSchema),
  }),
  z.object({
    status: z.literal("not_installed"),
    accountEmail: z.null(),
    planLabel: z.null(),
  }),
  z.object({
    status: z.literal("unauthenticated"),
    accountEmail: z.null(),
    planLabel: z.null(),
  }),
  z.object({
    status: z.literal("expired"),
    accountEmail: z.null(),
    planLabel: z.null(),
  }),
  z.object({
    status: z.literal("error"),
    accountEmail: z.null(),
    planLabel: z.null(),
    message: z.string(),
  }),
]);

export type HostUsageState = z.infer<typeof hostUsageStateSchema>;

export const usageHostContract = defineRpcContract({
  "usage.readAntigravity": {
    input: z.object({}).strict(),
    output: hostUsageStateSchema,
    experimental_retryable: true,
    experimental_description:
      "Read Antigravity 5-hour and weekly quota windows from the target host.",
  },
});
