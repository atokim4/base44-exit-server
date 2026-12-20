// Written like an exported Base44 function (Deno.serve + npm: import), run unmodified by the server.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';

Deno.serve(async (req: Request) => {
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me();
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const { msg } = await req.json();
  const total = await base44.asServiceRole.entities.Task.count({});
  const note = await base44.asServiceRole.entities.Post.create({ body: `from ${user.email}: ${msg}` });
  return Response.json({ email: user.email, total, note_id: note.id, env: Deno.env.get('FN_TEST_VAR') ?? null });
});
