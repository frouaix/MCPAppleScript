import { z } from "zod";
import { AppNameSchema, PermissionSchema } from "../config/schema.js";

const recordSchema = z
  .object({
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    id: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    clientId: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
    resource: z.string().url().max(2048),
    permissions: z.record(AppNameSchema, PermissionSchema),
    expiresAt: z.number().int().safe().positive(),
  })
  .strict();

const documentSchema = z
  .object({
    version: z.literal(1),
    approvals: z.array(recordSchema).max(16),
  })
  .strict()
  .superRefine(({ approvals }, context) => {
    for (const key of ["digest", "id"] as const) {
      if (new Set(approvals.map((approval) => approval[key])).size !== approvals.length) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate approval ${key}.` });
      }
    }
  });

export type StoredApproval = z.infer<typeof recordSchema>;
export type ApprovalDocument = z.infer<typeof documentSchema>;

export interface ApprovalStorage {
  load(): Promise<unknown>;
  save(document: ApprovalDocument): Promise<void>;
}

export function parseApprovalDocument(value: unknown): ApprovalDocument {
  return documentSchema.parse(value);
}
