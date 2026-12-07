import type { Db } from "mongodb";

import { generateTotpCode } from "../../src/auth/totp.function.js";

// WHY: each 30-second step is accepted once: forget the last used step instead of waiting 30 s.
export async function freshTotpCode(db: Db, userId: string, secret: string): Promise<string> {
  await db.collection("users").updateOne(
    { user_id: userId },
    { $set: { totp_last_used_step: null } },
  );
  return generateTotpCode(secret);
}
