import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import { format } from 'jsr:@std/datetime';
Deno.serve(async (req) => {
  const base44 = createClientFromRequest(req);
  const users = await base44.asServiceRole.entities.User.list();
  await base44.integrations.Core.SendEmail({ to: users[0].email, subject: format(new Date(), 'yyyy') });
  return Response.json({ ok: true });
});
