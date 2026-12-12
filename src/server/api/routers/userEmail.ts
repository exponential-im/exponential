import { z } from "zod";

import { getPublicBaseUrl } from "~/lib/urls";
import { createTRPCRouter, humanOnlyProcedure, protectedProcedure } from "~/server/api/trpc";
import { sendUserEmailVerificationEmail } from "~/server/services/EmailService";
import {
  addUserEmail,
  listUserEmails,
  removeUserEmail,
  resendUserEmailVerification,
  verifyUserEmail,
  type UserEmailDeps,
} from "~/server/services/userEmails/userEmailService";
import { checkRateLimit } from "~/server/utils/rateLimit";

/**
 * userEmail router: the signed-in user's extra email addresses (Settings →
 * Profile → Emails, ticket loud.shore). Every procedure acts on the caller's
 * own addresses only; the rules live in `userEmailService`. Changes are
 * human-only: an address decides who forwarded mail is filed as, so an agent
 * acting for someone may not add, verify or remove one.
 */
async function deps(): Promise<UserEmailDeps> {
  return {
    sendVerification: sendUserEmailVerificationEmail,
    baseUrl: await getPublicBaseUrl(),
    // Each send emails an address nobody has proven yet, so cap it per user.
    allowSend: async (userId) =>
      (await checkRateLimit({ name: "user-email-verify", key: userId, limit: 5, windowSeconds: 3600 })).success,
  };
}

export const userEmailRouter = createTRPCRouter({
  list: protectedProcedure.query(({ ctx }) => listUserEmails(ctx.db, ctx.session.user.id)),

  add: humanOnlyProcedure
    .input(z.object({ email: z.string().trim().email().max(254) }))
    .mutation(async ({ ctx, input }) => addUserEmail(ctx.db, ctx.session.user.id, input.email, await deps())),

  resend: humanOnlyProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await resendUserEmailVerification(ctx.db, ctx.session.user.id, input.id, await deps());
      return { success: true };
    }),

  remove: humanOnlyProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await removeUserEmail(ctx.db, ctx.session.user.id, input.id);
      return { success: true };
    }),

  verify: humanOnlyProcedure
    .input(z.object({ token: z.string().min(1).max(200) }))
    .mutation(({ ctx, input }) => verifyUserEmail(ctx.db, ctx.session.user.id, input.token)),
});
