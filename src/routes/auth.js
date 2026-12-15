import bcrypt from "bcrypt";
import { Router } from "express";
import { OAuth2Client } from "google-auth-library";
import jwt from "jsonwebtoken";
import { pool } from "../config/db.js";
import { requireMember } from "../middleware/auth.js";
import { loginRateLimit } from "../middleware/rateLimiter.js";
import { memberForGoogle, memberForUser, moveVotes } from "../sql/members.js";
import { createAndSendOtp, issueOtpToken, lastOtpTime, verifyOtp, verifyOtpToken } from "../services/otp.js";
import { logAdmin } from "../sql/adminLog.js";

const router = Router();
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

const COOKIE_SECURE = process.env.COOKIE_SECURE === "true";
const COOKIE_OPTS = () => ({
  httpOnly: true,
  secure: COOKIE_SECURE,
  sameSite: COOKIE_SECURE ? "none" : "lax",
  path: "/",
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
});

function issueToken(userId) {
  return jwt.sign({ userId }, process.env.FORUM_JWT_SECRET, { expiresIn: "30d" });
}

async function checkIsAdmin(userId) {
  const { rows } = await pool.query(
    `SELECT role FROM users WHERE id = $1`,
    [userId]
  );
  return rows[0]?.role === "admin";
}

async function getAdminEmail(userId) {
  const { rows } = await pool.query(`SELECT email FROM users WHERE id = $1`, [userId]);
  return rows[0]?.email;
}

// POST /api/auth/google
router.post("/google", loginRateLimit, async (req, res) => {
  const { idToken, deviceId } = req.body ?? {};
  if (!idToken) return res.status(400).json({ error: "idToken required" });

  let ticket;
  try {
    ticket = await googleClient.verifyIdToken({
      idToken,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
  } catch {
    return res.status(401).json({ error: "Invalid Google token" });
  }

  const { email, name, sub, email_verified } = ticket.getPayload();
  if (!email_verified) return res.status(401).json({ error: "Google email not verified" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const member = await memberForGoogle(client, { email, name, sub });
    if (member.error) {
      await client.query("ROLLBACK");
      return res.status(member.status).json({ error: member.error });
    }

    const scores = await moveVotes(client, member.id, deviceId);
    await client.query("COMMIT");

    // Admin accounts need a one-time code before the session is set.
    if (await checkIsAdmin(member.id)) {
      const adminEmail = await getAdminEmail(member.id);
      const otpClient = await pool.connect();
      try {
        await otpClient.query("BEGIN");
        await createAndSendOtp(otpClient, member.id, adminEmail);
        await otpClient.query("COMMIT");
      } catch (err) {
        await otpClient.query("ROLLBACK");
        throw err;
      } finally {
        otpClient.release();
      }
      return res.json({ otpRequired: true, otpToken: issueOtpToken(member.id) });
    }

    const hasProfile = await checkHasProfile(member.id);
    res.cookie("forum_session", issueToken(member.id), COOKIE_OPTS());
    res.json({ user: { id: member.id, hasProfile }, scores });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Google login error:", err);
    res.status(500).json({ error: "Login failed" });
  } finally {
    client.release();
  }
});

// POST /api/auth/login
router.post("/login", loginRateLimit, async (req, res) => {
  const { email, password, deviceId } = req.body ?? {};
  if (!email || !password) return res.status(400).json({ error: "email and password required" });

  const { rows } = await pool.query(
    `SELECT id, name, email, password, is_verified, status, role FROM users WHERE email = $1`,
    [String(email).toLowerCase()]
  );

  if (rows.length === 0) return res.status(401).json({ error: "Invalid credentials" });

  const user = rows[0];

  if (!user.is_verified) return res.status(401).json({ error: "Email not verified" });
  if (!user.password) return res.status(401).json({ error: "use_google" });

  const match = await bcrypt.compare(password, user.password);
  if (!match) return res.status(401).json({ error: "Invalid credentials" });

  if (user.status !== "active") return res.status(403).json({ error: "Account inactive" });

  let scores = {};
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await memberForUser(client, user);
    scores = await moveVotes(client, user.id, deviceId);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Login member error:", err);
    return res.status(500).json({ error: "Login failed" });
  } finally {
    client.release();
  }

  // Admin accounts need a one-time code before the session is set.
  if (user.role === "admin") {
    const otpClient = await pool.connect();
    try {
      await otpClient.query("BEGIN");
      await createAndSendOtp(otpClient, user.id, user.email);
      await otpClient.query("COMMIT");
    } catch (err) {
      await otpClient.query("ROLLBACK");
      console.error("OTP send error:", err);
      return res.status(500).json({ error: "Login failed" });
    } finally {
      otpClient.release();
    }
    return res.json({ otpRequired: true, otpToken: issueOtpToken(user.id) });
  }

  const hasProfile = await checkHasProfile(user.id);
  res.cookie("forum_session", issueToken(user.id), COOKIE_OPTS());
  res.json({ user: { id: user.id, hasProfile }, scores });
});

// POST /api/auth/otp/verify
router.post("/otp/verify", loginRateLimit, async (req, res) => {
  const { otpToken, code, deviceId } = req.body ?? {};
  if (!otpToken || !code) return res.status(400).json({ error: "otpToken and code required" });

  const memberId = verifyOtpToken(otpToken);
  if (!memberId) return res.status(401).json({ error: "Invalid or expired token. Sign in again." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const result = await verifyOtp(client, memberId, String(code).trim());
    if (!result.valid) {
      await client.query("COMMIT");
      return res.status(result.status).json({ error: result.error });
    }

    // Create a default profile if the admin has none.
    const { rows: existing } = await client.query(
      `SELECT 1 FROM forum_profiles WHERE user_id = $1`,
      [memberId]
    );
    if (existing.length === 0) {
      await createDefaultAdminProfile(client, memberId);
    }

    // Move device votes onto the admin's account.
    const scores = await moveVotes(client, memberId, deviceId);

    // Log the admin sign-in.
    await logAdmin(client, { user: { id: memberId } }, "admin.signin", "member", memberId, {});

    await client.query("COMMIT");

    res.cookie("forum_session", issueToken(memberId), COOKIE_OPTS());
    res.json({ user: { id: memberId, hasProfile: true }, scores });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("OTP verify error:", err);
    res.status(500).json({ error: "Verification failed" });
  } finally {
    client.release();
  }
});

// POST /api/auth/otp/resend
router.post("/otp/resend", loginRateLimit, async (req, res) => {
  const { otpToken } = req.body ?? {};
  if (!otpToken) return res.status(400).json({ error: "otpToken required" });

  const memberId = verifyOtpToken(otpToken);
  if (!memberId) return res.status(401).json({ error: "Invalid or expired token. Sign in again." });

  // 60-second cooldown.
  const last = await lastOtpTime(memberId);
  if (last && Date.now() - new Date(last).getTime() < 60_000) {
    return res.status(429).json({ error: "Wait 60 seconds before requesting a new code." });
  }

  const email = await getAdminEmail(memberId);
  if (!email) return res.status(400).json({ error: "Account not found" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await createAndSendOtp(client, memberId, email);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("OTP resend error:", err);
    return res.status(500).json({ error: "Could not send code" });
  } finally {
    client.release();
  }

  res.json({ ok: true });
});

// POST /api/auth/logout
router.post("/logout", (_req, res) => {
  res.clearCookie("forum_session", { path: "/", secure: COOKIE_SECURE, sameSite: COOKIE_SECURE ? "none" : "lax" });
  res.json({ ok: true });
});


async function checkHasProfile(userId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM forum_profiles WHERE user_id = $1::uuid`,
    [userId]
  );
  return rows.length > 0;
}

// Creates username auditprorx_admin (or auditprorx_admin2, 3, ... if taken).
async function createDefaultAdminProfile(client, memberId) {
  let base = "auditprorx_admin";
  let username = base;
  let suffix = 1;
  for (;;) {
    try {
      await client.query(
        `INSERT INTO forum_profiles (user_id, username, role) VALUES ($1, $2, 'other')`,
        [memberId, username]
      );
      return;
    } catch (err) {
      if (err.code === "23505") {
        suffix += 1;
        username = `${base}${suffix}`;
        if (suffix > 100) throw new Error("Cannot find free admin username");
        continue;
      }
      throw err;
    }
  }
}

export default router;
