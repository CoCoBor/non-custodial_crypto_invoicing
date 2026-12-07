import { createHash, randomBytes } from "node:crypto";

import { LoginChallenge } from "../database/login-challenge.model.js";
import { verifyRecoverySignature } from "../security/recovery-credential.js";

const CHALLENGE_LIFETIME_MS = 5 * 60 * 1000;

function hashChallenge(challenge: string): string {
  return createHash("sha256").update(challenge).digest("base64url");
}

export type RecoveryAction = "login" | "reset-totp" | "new-account-number";

export function loginChallengeMessage(challenge: string, action: RecoveryAction): Buffer {
  return Buffer.from(`merchant-v3 ${action}:${challenge}`, "utf8");
}

export async function issueLoginChallenge(
  userId: string | undefined,
  now = Date.now(),
): Promise<string> {
  const challenge = randomBytes(32).toString("base64url");
  if (userId) {
    await LoginChallenge.create({
      challengeHash: hashChallenge(challenge),
      userId,
      expiresAt: new Date(now + CHALLENGE_LIFETIME_MS),
    });
  }
  return challenge;
}

export async function consumeLoginChallenge(
  userId: string,
  challenge: string,
  now = Date.now(),
): Promise<boolean> {
  const used = await LoginChallenge.findOneAndDelete({
    challengeHash: hashChallenge(challenge),
    userId,
    expiresAt: { $gt: new Date(now) },
  }).exec();
  return used !== null;
}

export async function provesRecoveryKey(
  user: { user_id: string; recovery_public_key?: string | null },
  challenge: string,
  signature: string,
  action: RecoveryAction,
): Promise<boolean> {
  if (!user.recovery_public_key) return false;
  const fresh = await consumeLoginChallenge(user.user_id, challenge);
  return (
    fresh &&
    verifyRecoverySignature(
      user.recovery_public_key,
      loginChallengeMessage(challenge, action),
      Buffer.from(signature, "base64url"),
    )
  );
}
