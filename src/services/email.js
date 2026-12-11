import { Resend } from "resend";

let resend;
function getResend() {
  if (!resend) resend = new Resend(process.env.RESEND_API_KEY);
  return resend;
}

export async function sendOtpEmail(to, code) {
  const from = process.env.FORUM_EMAIL_FROM || "AuditProRx Forum <noreply@auditprorx.com>";
  await getResend().emails.send({
    from,
    to,
    subject: "Your AuditProRx Forum admin sign-in code",
    html: `<p>Your one-time code is:</p>
           <h1 style="letter-spacing:4px;font-family:monospace">${code}</h1>
           <p>This code expires in 10 minutes. If you did not request it, ignore this email.</p>`,
  });
}
