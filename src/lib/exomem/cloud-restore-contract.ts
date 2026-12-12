import { z } from "zod";
import { CLOUD_CELL_ID_PATTERN } from "./cloud-cell-id";

const httpsOrigin = z
  .url()
  .transform((value) => new URL(value))
  .refine(
    (url) =>
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
  )
  .transform((url) => url.origin);

const target = {
  cell_id: z.string().regex(CLOUD_CELL_ID_PATTERN),
  source: z.strictObject({
    endpoint: httpsOrigin,
    bucket: z.string().min(1).max(63),
    generation: z.union([z.literal("legacy"), z.int().positive()]),
    // Restic's full snapshot ID is a lowercase SHA-256, never a short prefix.
    snapshot_id: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  destination: z.strictObject({
    namespace_uid: z.uuid(),
    claim_uid: z.uuid(),
    volume_uid: z.uuid(),
    csi_driver: z.string().min(1).max(253),
    csi_volume_handle: z.string().min(1).max(512),
  }),
};

export const cloudRestorePreview = z.strictObject({ action: z.literal("preview"), ...target });

export const cloudRestoreIntent = z.strictObject({
  id: z.uuid(),
  tenant_id: z.uuid(),
  ...target,
  preview_expires_at: z.iso.datetime(),
  confirmed_at: z.iso.datetime().nullable(),
  provenance: z.literal("operator_attested"),
  execution: z.enum(["awaiting_verification", "expired", "cancelled"]),
});

export type CloudRestoreIntent = z.infer<typeof cloudRestoreIntent>;
