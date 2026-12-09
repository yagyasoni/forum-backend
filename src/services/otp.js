import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { sendOtpEmail } from "./email.js";

function hashCode(code) {
  return crypto.createHash("sha256").update(code).digest("hex");
}

// Generate a 6-digit code, store its hash, and email it to the admin.
export async function createAndSendOtp(client, memberId, email) {
  const code = String(Math.floor(100000 + Math.random() * 900000));

  // Void any unused codes for this member.
  await client.query(
    `UPDATE forum_admin_otps SET used_at = now()
     WHERE member_id = $1 AND used_at IS NULL`,
    [memberId]
  );

  await client.query(
    `INSERT INTO forum_admin_otps (member_id, code_hash)
     VALUES ($1, $2)`,
    [memberId, hashCode(code)]
  );

  await sendOtpEmail(email, code);
}

// Verify a code. Returns { valid: true } or { error, status }.
export async function verifyOtp(client, memberId, code) {
  const { rows } = await client.query(
    `SELECT id, code_hash, attempts, expires_at, used_at
     FROM forum_admin_otps
     WHERE member_id = $1
     ORDER BY created_at DESC LIMIT 1`,
    [memberId]
  );

  if (rows.length === 0) return { error: "No code found. Request a new one.", status: 400 };

  const otp = rows[0];

  if (otp.used_at) return { error: "Code already used. Request a new one.", status: 400 };
  if (otp.expires_at < new Date()) return { error: "Code expired. Request a new one.", status: 400 };
  if (otp.attempts >= 5) return { error: "Too many wrong tries. Request a new one.", status: 400 };

  if (hashCode(code) !== otp.code_hash) {
    await client.query(
      `UPDATE forum_admin_otps SET attempts = attempts + 1 WHERE id = $1`,
      [otp.id]
    );
    return { error: "Wrong code.", status: 401 };
  }

  await client.query(
    `UPDATE forum_admin_otps SET used_at = now() WHERE id = $1`,
    [otp.id]
  );

  return { valid: true };
}

// A short-lived token that proves "this member passed step 1". Not a session.
export function issueOtpToken(memberId) {
  return jwt.sign({ memberId, purpose: "otp" }, process.env.FORUM_JWT_SECRET, { expiresIn: "10m" });
}

export function verifyOtpToken(token) {
  try {
    const payload = jwt.verify(token, process.env.FORUM_JWT_SECRET);
    if (payload.purpose !== "otp") return null;
    return payload.memberId;
  } catch {
    return null;
  }
}

// Returns the timestamp of the most recent OTP for this member, for the 60s cooldown.
export async function lastOtpTime(memberId) {
  const { rows } = await (await import("../config/db.js")).pool.query(
    `SELECT created_at FROM forum_admin_otps
     WHERE member_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [memberId]
  );
  return rows[0]?.created_at ?? null;
}
