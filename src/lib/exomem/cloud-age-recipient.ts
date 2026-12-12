import { Encrypter } from "age-encryption";
import { z } from "zod";

/** A native X25519 public key has the age HRP and 32 encoded key bytes. */
export const cloudX25519Recipient = z
  .string()
  .length(62)
  .startsWith("age1")
  .refine((value) => {
    if (value !== value.toLowerCase()) return false;
    try {
      new Encrypter().addRecipient(value);
      return true;
    } catch {
      return false;
    }
  });
